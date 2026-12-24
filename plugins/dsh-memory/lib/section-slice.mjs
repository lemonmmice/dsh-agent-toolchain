// 章节级索引与按行范围切片 + Token 预算续读游标（提炼自 basic-memory v1.0.0 #1408 / #2095）。
//
// 核心不变量：
//   1. 代码围栏免疫：``` / ~~~ 围栏内的 `# comment` 绝不误判为 Markdown 标题；
//   2. 斜杠字面标题优先：`section="CI/CD"` 优先精确匹配 `## CI/CD`，只有无字面匹配时才按 `Parent/Child` 层级路径解析；
//   3. 同名重复章节消歧：支持 `Decisions[0]` / `Decisions[1]`（0-based 序号）；
//   4. 确定性续读游标：超出 `lines` 或 `maxTokens` 预算时精确返回 `hasMore`、`nextStartLine` 与可直接复制调用的 `continueHint`。
import { estimateTokens } from "./tokenizer.mjs";
import { truncateSafe } from "./prompt-safety.mjs";

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;

function normTitle(title) {
  return String(title ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * 单遍扫描 Markdown 文本的章节树边界（跳过代码围栏）。
 *
 * @param {string} text
 * @returns {Array<{
 *   title: string,
 *   level: number,
 *   startLine: number,
 *   endLine: number,
 *   occurrence: number,
 *   pathOccurrence: number,
 *   ancestors: string[],
 *   headingPath: string,
 * }>}
 */
export function scanMarkdownSections(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const totalLines = lines.length;
  const raw = [];
  const stack = []; // [{ level, title }]
  let activeFence = null; // { char: '`' | '~', len: number }

  for (let idx = 0; idx < totalLines; idx++) {
    const line = lines[idx];
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0];
      const len = marker.length;
      if (!activeFence) {
        activeFence = { char: ch, len };
        continue;
      }
      if (activeFence.char === ch && len >= activeFence.len && /^ {0,3}[`~]+[ \t]*$/.test(line)) {
        activeFence = null;
        continue;
      }
    }
    if (activeFence) continue;

    const h = line.match(HEADING_RE);
    if (!h) continue;
    const level = h[1].length;
    const title = h[2].trim();
    if (!title) continue;

    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }
    const ancestors = [...stack.map((s) => s.title), title];
    stack.push({ level, title });
    raw.push({
      title,
      level,
      startLine: idx + 1,
      endLine: totalLines,
      ancestors,
      headingPath: ancestors.join(" / "),
    });
  }

  // 计算每个章节的子树闭合行：遇到下一个 level <= 当前 level 的标题即闭合。
  const titleCounts = new Map();
  const pathCounts = new Map();
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    for (let j = i + 1; j < raw.length; j++) {
      if (raw[j].level <= cur.level) {
        cur.endLine = raw[j].startLine - 1;
        break;
      }
    }
    const tKey = normTitle(cur.title);
    const pKey = cur.ancestors.map(normTitle).join("/");
    const occ = titleCounts.get(tKey) || 0;
    const pOcc = pathCounts.get(pKey) || 0;
    titleCounts.set(tKey, occ + 1);
    pathCounts.set(pKey, pOcc + 1);
    cur.occurrence = occ;
    cur.pathOccurrence = pOcc;
  }

  return raw;
}

/**
 * 解析章节选择器：
 *   - 支持末尾 `[N]` 指定同名章节第 N 次出现（0-based，如 `"Decisions[1]"`）
 *   - 优先完整字面匹配含 `/` 的标题（如 `"CI/CD"`），未命中时再按 `/` 或 `>` 拆解层级祖先链
 */
export function resolveSectionSelector(sections, selector) {
  const list = Array.isArray(sections) ? sections : [];
  const rawSel = String(selector ?? "").trim().replace(/^#+\s*/, "");
  if (!rawSel || list.length === 0) {
    return { matched: null, occurrenceIndex: 0 };
  }

  let body = rawSel;
  let occurrenceIndex = 0;
  let explicitIndex = false;
  const idxMatch = body.match(/^(.*?)\[(\d+)\]\s*$/);
  if (idxMatch && idxMatch[1].trim()) {
    body = idxMatch[1].trim();
    occurrenceIndex = Number.parseInt(idxMatch[2], 10);
    explicitIndex = true;
  }

  const targetNorm = normTitle(body);

  // 1. 完整未拆分字面标题精确匹配（保护 "CI/CD"、"I/O 模型" 等包含斜杠的标题）
  const exactLiteral = list.filter((s) => normTitle(s.title) === targetNorm);
  if (exactLiteral.length > 0) {
    return {
      matched: exactLiteral[occurrenceIndex] ?? null,
      occurrenceIndex,
      candidateCount: exactLiteral.length,
    };
  }

  // 2. 层级路径匹配（如 "Architecture/Decisions" 或 "Architecture > Decisions"）
  if (body.includes("/") || body.includes(">")) {
    const segments = body.split(/\s*(?:\/|>)\s*/).map(normTitle).filter(Boolean);
    if (segments.length >= 2) {
      const matchesSubseq = (ancestorsNorm, segs, exact) => {
        // 叶节点必须命中最后一个 segment，且前序 segment 按顺序出现在 ancestors 中
        if (ancestorsNorm.length < segs.length) return false;
        const leaf = ancestorsNorm[ancestorsNorm.length - 1];
        const targetLeaf = segs[segs.length - 1];
        if (exact ? leaf !== targetLeaf : !leaf.includes(targetLeaf)) return false;
        let cursor = 0;
        for (let i = 0; i < ancestorsNorm.length - 1 && cursor < segs.length - 1; i++) {
          const ok = exact
            ? ancestorsNorm[i] === segs[cursor]
            : ancestorsNorm[i].includes(segs[cursor]);
          if (ok) cursor++;
        }
        return cursor === segs.length - 1;
      };

      const exactPath = list.filter((s) => matchesSubseq(s.ancestors.map(normTitle), segments, true));
      if (exactPath.length > 0) {
        return {
          matched: exactPath[occurrenceIndex] ?? null,
          occurrenceIndex,
          candidateCount: exactPath.length,
        };
      }
      const fuzzyPath = list.filter((s) => matchesSubseq(s.ancestors.map(normTitle), segments, false));
      if (fuzzyPath.length > 0) {
        return {
          matched: fuzzyPath[occurrenceIndex] ?? null,
          occurrenceIndex,
          candidateCount: fuzzyPath.length,
        };
      }
    }
  }

  // 3. 前缀 / 子串宽松匹配（仅当无精确标题与路径命中时回退）
  const prefixHits = list.filter((s) => normTitle(s.title).startsWith(targetNorm));
  if (prefixHits.length > 0) {
    return {
      matched: prefixHits[occurrenceIndex] ?? null,
      occurrenceIndex,
      candidateCount: prefixHits.length,
    };
  }
  const substrHits = list.filter((s) => normTitle(s.title).includes(targetNorm));
  if (substrHits.length > 0) {
    return {
      matched: substrHits[occurrenceIndex] ?? null,
      occurrenceIndex,
      candidateCount: substrHits.length,
    };
  }

  return { matched: null, occurrenceIndex: explicitIndex ? occurrenceIndex : 0, candidateCount: 0 };
}

/**
 * 解析 1-based 行范围表达式：
 *   "10-50" / "L10-L50" / "10:50" / "50-" / "-30" / "25"
 *
 * @param {string|number} spec
 * @param {number} maxLine
 * @returns {{ start: number, end: number }}
 */
export function parseLineRange(spec, maxLine) {
  const total = Math.max(1, Math.trunc(Number(maxLine) || 1));
  if (typeof spec === "number" && Number.isFinite(spec)) {
    const line = Math.trunc(spec);
    if (line < 1) throw new RangeError("lines must be >= 1");
    const clamped = Math.min(total, line);
    return { start: clamped, end: clamped };
  }
  const text = String(spec ?? "").trim();
  if (!text) throw new RangeError("lines range cannot be empty");

  const single = text.match(/^[Ll]?(\d+)$/);
  if (single) {
    const n = Number.parseInt(single[1], 10);
    if (n < 1) throw new RangeError(`lines start must be >= 1 (got "${text}")`);
    if (n > total) return { start: total + 1, end: total };
    return { start: n, end: n };
  }

  const range = text.match(/^[Ll]?(\d*)\s*[-:]\s*[Ll]?(\d*)$/);
  if (!range || (!range[1] && !range[2])) {
    throw new RangeError(`invalid lines format "${text}" (expected "10-50", "50-", "-30", or "25")`);
  }
  const rawStart = range[1] ? Number.parseInt(range[1], 10) : 1;
  const rawEnd = range[2] ? Number.parseInt(range[2], 10) : total;
  if (rawStart < 1 || rawEnd < 1) {
    throw new RangeError(`lines numbers must be >= 1 (got "${text}")`);
  }
  if (rawStart > rawEnd) {
    throw new RangeError(`lines start (${rawStart}) must be <= end (${rawEnd})`);
  }
  if (rawStart > total) {
    return { start: total + 1, end: total };
  }
  return {
    start: rawStart,
    end: Math.min(total, rawEnd),
  };
}

function formatAvailableSections(sections) {
  return sections.slice(0, 30).map((s) => {
    const suffix = s.occurrence > 0 ? `[${s.occurrence}]` : "";
    return `${s.headingPath}${suffix} (L${s.startLine}-L${s.endLine})`;
  });
}

/**
 * 对完整多行文本执行 `section` 章节定位、`lines` 行区间切片与 `maxTokens` 预算截断，
 * 并生成确定性的续读游标（`hasMore` / `nextStartLine` / `continueHint`）。
 */
export function sliceTextWithCursor(fullText, {
  section = null,
  lines = null,
  maxTokens = null,
  baseStartLine = 1,
  idHint = "",
  keyHint = "",
  scopeHint = "",
} = {}) {
  const source = String(fullText ?? "");
  const allLines = source.split(/\r?\n/);
  const totalLines = allLines.length;
  const base = Number.isFinite(Number(baseStartLine)) && Number(baseStartLine) >= 1
    ? Math.trunc(Number(baseStartLine))
    : 1;
  const absoluteTotalEnd = base + totalLines - 1;

  let windowStartIdx = 1; // 1-based relative to allLines
  let windowEndIdx = totalLines;
  let matchedSection = null;

  const hasSection = typeof section === "string" && section.trim().length > 0;
  if (hasSection) {
    const sections = scanMarkdownSections(source);
    const resolved = resolveSectionSelector(sections, section);
    if (!resolved.matched) {
      return {
        sliced: true,
        sectionNotFound: true,
        requestedSection: section.trim(),
        availableSections: formatAvailableSections(sections),
        text: "",
        startLine: base,
        endLine: base - 1,
        totalLines: absoluteTotalEnd,
        hasMore: false,
        nextStartLine: null,
        matchedSection: null,
        continueHint: null,
      };
    }
    matchedSection = {
      title: resolved.matched.title,
      headingPath: resolved.matched.headingPath,
      level: resolved.matched.level,
      occurrence: resolved.matched.occurrence,
      startLine: base + resolved.matched.startLine - 1,
      endLine: base + resolved.matched.endLine - 1,
    };
    windowStartIdx = resolved.matched.startLine;
    windowEndIdx = resolved.matched.endLine;
  }

  const hasLines = lines !== null && lines !== undefined && String(lines).trim() !== "";
  if (hasLines) {
    // 支持按文件绝对行号切片（即使 base > 1 的孤立分块，也能对齐 startLine..endLine）
    const parsed = parseLineRange(lines, absoluteTotalEnd);
    if (parsed.start > parsed.end) {
      return {
        sliced: true,
        sectionNotFound: false,
        text: "",
        startLine: parsed.start,
        endLine: absoluteTotalEnd,
        totalLines: absoluteTotalEnd,
        hasMore: false,
        nextStartLine: null,
        matchedSection,
        continueHint: null,
      };
    }
    const relStart = Math.max(1, parsed.start - base + 1);
    const relEnd = Math.min(totalLines, parsed.end - base + 1);
    if (hasSection) {
      windowStartIdx = Math.max(windowStartIdx, relStart);
      windowEndIdx = Math.min(windowEndIdx, relEnd);
    } else {
      windowStartIdx = relStart;
      windowEndIdx = relEnd;
    }
    if (windowStartIdx > windowEndIdx) {
      return {
        sliced: true,
        sectionNotFound: false,
        text: "",
        startLine: base + windowStartIdx - 1,
        endLine: base + windowEndIdx - 1,
        totalLines: absoluteTotalEnd,
        hasMore: false,
        nextStartLine: null,
        matchedSection,
        continueHint: null,
      };
    }
  }

  const budget = maxTokens !== null && maxTokens !== undefined && Number(maxTokens) > 0
    ? Math.max(16, Math.min(32000, Math.trunc(Number(maxTokens))))
    : null;

  let actualEndIdx = windowEndIdx;
  let truncatedByBudget = false;
  let singleLineClipped = null;

  if (budget !== null) {
    let used = 0;
    let lastIncluded = windowStartIdx - 1;
    for (let i = windowStartIdx; i <= windowEndIdx; i++) {
      const lineText = allLines[i - 1];
      const cost = Math.max(1, estimateTokens(lineText + "\n"));
      if (i === windowStartIdx && cost > budget) {
        // 单行超预算（例如压缩过的单行大 JSON）：至少返回安全截断后的首行，避免死循环卡在同一行
        singleLineClipped = truncateSafe(lineText, Math.max(64, budget * 3)) + "…";
        lastIncluded = i;
        used = budget;
        truncatedByBudget = windowEndIdx > i || singleLineClipped.length < lineText.length;
        break;
      }
      if (used + cost > budget) {
        truncatedByBudget = true;
        break;
      }
      used += cost;
      lastIncluded = i;
    }
    actualEndIdx = Math.max(windowStartIdx, lastIncluded);
  }

  const selectedLines = singleLineClipped !== null
    ? [singleLineClipped]
    : allLines.slice(windowStartIdx - 1, actualEndIdx);
  const outText = selectedLines.join("\n");
  const absStart = base + windowStartIdx - 1;
  const absEnd = base + actualEndIdx - 1;
  const absWindowEnd = base + windowEndIdx - 1;

  // 何时提示 hasMore：
  //   1. 被 maxTokens 截断在目标窗口中途 -> 续读区间为 (absEnd + 1)..absWindowEnd
  //   2. 显式 lines 切片但尚未读到全文末尾 -> 续读起点为 absEnd + 1
  const hasMoreInWindow = actualEndIdx < windowEndIdx;
  const hasMoreInDoc = !hasSection && hasLines && actualEndIdx < totalLines;
  const hasMore = Boolean(truncatedByBudget || hasMoreInWindow || hasMoreInDoc);
  const nextStartLine = (actualEndIdx < (hasSection ? windowEndIdx : totalLines))
    ? (absEnd + 1)
    : null;

  let continueHint = null;
  if (nextStartLine !== null) {
    const targetEnd = hasSection ? absWindowEnd : (hasLines && !hasMoreInWindow ? Math.min(absoluteTotalEnd, absEnd + (absEnd - absStart + 1)) : absWindowEnd);
    const argsParts = [];
    if (idHint) argsParts.push(`id="${idHint}"`);
    else if (keyHint) {
      argsParts.push(`key="${keyHint}"`);
      if (scopeHint && scopeHint !== "global") argsParts.push(`scope="${scopeHint}"`);
    }
    argsParts.push(`lines="${nextStartLine}-${Math.max(nextStartLine, targetEnd)}"`);
    if (budget !== null) argsParts.push(`maxTokens=${budget}`);
    continueHint = `memory_recall(${argsParts.join(", ")})`;
  }

  return {
    sliced: Boolean(hasSection || hasLines || budget !== null),
    sectionNotFound: false,
    text: outText,
    usedTokens: estimateTokens(outText),
    startLine: absStart,
    endLine: absEnd,
    totalLines: absoluteTotalEnd,
    hasMore,
    nextStartLine,
    matchedSection,
    continueHint,
  };
}
