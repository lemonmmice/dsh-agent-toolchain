// 结构化切块器：Markdown 按标题树/代码围栏，代码按声明边界，普通文本按段落。
// 输出带 1-based 闭区间行号与符号元数据，供 SQLite FTS5 与向量检索共用。
const MAX_CHARS = 800;
const OVERLAP = 100;
export const CHUNKER_VERSION = "structural/3";

const LANGUAGE_BY_EXT = new Map([
  [".md", "markdown"], [".markdown", "markdown"], [".mdx", "markdown"],
  [".cs", "csharp"],
  [".js", "javascript"], [".jsx", "javascript"], [".mjs", "javascript"], [".cjs", "javascript"],
  [".ts", "typescript"], [".tsx", "typescript"], [".mts", "typescript"], [".cts", "typescript"],
  [".py", "python"], [".pyw", "python"],
  [".rs", "rust"],
  [".sql", "sql"],
  [".xaml", "xml"], [".xml", "xml"], [".csproj", "xml"], [".props", "xml"], [".targets", "xml"], [".svg", "xml"],
  [".json", "config"], [".jsonc", "config"], [".yaml", "config"], [".yml", "config"],
  [".toml", "config"], [".ini", "config"], [".conf", "config"], [".config", "config"], [".env", "config"],
]);

const LANGUAGE_ALIASES = new Map([
  ["md", "markdown"], ["markdown", "markdown"],
  ["cs", "csharp"], ["c#", "csharp"], ["csharp", "csharp"],
  ["js", "javascript"], ["javascript", "javascript"], ["mjs", "javascript"],
  ["ts", "typescript"], ["typescript", "typescript"],
  ["py", "python"], ["python", "python"],
  ["rs", "rust"], ["rust", "rust"],
  ["sql", "sql"],
  ["xml", "xml"], ["xaml", "xml"],
  ["json", "config"], ["yaml", "config"], ["yml", "config"], ["toml", "config"], ["config", "config"],
  ["txt", "text"], ["text", "text"],
]);

/** 从文件扩展名或显式语言名识别切块模式。 */
export function detectLanguage(filePath = "", language = "") {
  const explicit = String(language || "").trim().toLowerCase();
  if (explicit) {
    const mapped = LANGUAGE_ALIASES.get(explicit);
    if (mapped) return mapped;
  }
  const ext = String(filePath || "").toLowerCase().match(/\.[a-z0-9]+$/);
  return (ext && LANGUAGE_BY_EXT.get(ext[0])) || "text";
}

const LINE_METRICS_CACHE = new WeakMap();
const ALNUM_LINE_RE = /[\p{L}\p{N}]/u;

function getLineMetrics(lines) {
  let cached = LINE_METRICS_CACHE.get(lines);
  if (cached) return cached;
  const n = lines.length;
  const prefix = new Int32Array(n + 1);
  const nextNonBlank = new Int32Array(n + 2);
  const nextAlnum = new Int32Array(n + 2);
  for (let i = 0; i < n; i++) {
    const line = lines[i] || "";
    prefix[i + 1] = prefix[i] + line.length;
  }
  let nb = n + 1;
  let na = n + 1;
  nextNonBlank[n + 1] = n + 1;
  nextAlnum[n + 1] = n + 1;
  for (let i = n; i >= 1; i--) {
    const line = lines[i - 1] || "";
    if (/\S/.test(line)) nb = i;
    if (/[A-Za-z0-9]/.test(line) || ALNUM_LINE_RE.test(line)) na = i;
    nextNonBlank[i] = nb;
    nextAlnum[i] = na;
  }
  cached = { prefix, nextNonBlank, nextAlnum };
  LINE_METRICS_CACHE.set(lines, cached);
  return cached;
}

function lineText(lines, start, end) {
  if (start > end) return "";
  return lines.slice(start - 1, end).join("\n");
}

function rangeLength(lines, start, end) {
  if (start > end) return 0;
  const { prefix } = getLineMetrics(lines);
  return (prefix[end] - prefix[start - 1]) + (end - start);
}

function isBlankRange(lines, start, end) {
  if (start > end) return true;
  const { nextNonBlank } = getLineMetrics(lines);
  return nextNonBlank[start] > end;
}

function hasAlnumRange(lines, start, end) {
  if (start > end) return false;
  const { nextAlnum } = getLineMetrics(lines);
  return nextAlnum[start] <= end;
}

/** 从 [start,end] 末尾向前取不超过 overlap 字符的完整行，返回起始行；无重叠时返回 end+1。 */
function overlapStart(lines, start, end, overlap) {
  if (overlap <= 0) return end + 1;
  let chars = 0;
  let chosen = end + 1;
  for (let i = end; i >= start; i--) {
    const separator = chosen <= end ? 1 : 0;
    const size = lines[i - 1].length + separator;
    if (chars + size > overlap) break;
    chars += size;
    chosen = i;
  }
  return chosen;
}

function sameMeta(a, b) {
  return a.symbolName === b.symbolName
    && a.symbolKind === b.symbolKind
    && a.headingPath === b.headingPath;
}

/** 两个相邻块之间是否只隔着空行（Markdown 段落间距不应阻断打包）。 */
function blankGap(lines, start, end) {
  if (start > end) return true;
  return isBlankRange(lines, start, end);
}

/**
 * 单行超过 maxChars 时按窗口硬切（唯一允许行内切分的场景）。
 * 返回的 startLine/endLine 都指向同一行。
 */
function splitLongLine(lines, lineIndex, meta, maxChars, overlap) {
  const text = lines[lineIndex - 1] || "";
  const chunks = [];
  const step = Math.max(1, maxChars - overlap);
  for (let at = 0; at < text.length; at += step) {
    const piece = text.slice(at, at + maxChars);
    if (piece.trim()) chunks.push({ ...meta, startLine: lineIndex, endLine: lineIndex, text: piece.trim() });
  }
  return chunks;
}

/**
 * 把超长区间按行窗口切分，并在相邻窗口之间应用行对齐 overlap。
 * 注意：正常情况不会在行中间切；只有某一行本身超过 maxChars 才走硬切。
 */
function splitOversizeRange(lines, startLine, endLine, meta, maxChars, overlap) {
  const out = [];
  let start = startLine;
  while (start <= endLine) {
    if ((lines[start - 1] || "").length > maxChars) {
      out.push(...splitLongLine(lines, start, meta, maxChars, overlap));
      start++;
      continue;
    }
    let end = start;
    let length = 0;
    while (end <= endLine) {
      const lineSize = lines[end - 1].length + (end > start ? 1 : 0);
      if (length + lineSize > maxChars) break;
      length += lineSize;
      end++;
    }
    end--;
    if (end < start) end = start; // 理论上不会发生（单行超长已在上面处理）
    const text = lineText(lines, start, end).trim();
    if (text) out.push({ ...meta, startLine: start, endLine: end, text });
    if (end >= endLine) break;
    const next = overlapStart(lines, start, end, overlap);
    start = next > start ? next : end + 1;
  }
  return out;
}

/**
 * 打包若干行区间；跨区间时按需追加行对齐 overlap。
 * 同一符号/标题内才允许合并与重叠，避免把上一个函数的尾部粘到下一个函数上。
 */
function packRanges(lines, ranges, { maxChars, overlap, overlapAcrossMeta = false }) {
  const out = [];
  let current = null;
  let previous = null;

  const commit = () => {
    if (!current) return;
    const text = lineText(lines, current.startLine, current.endLine).trim();
    if (text) {
      out.push({ ...current, text });
      previous = current;
    }
    current = null;
  };

  const begin = (range) => {
    let start = range.startLine;
    if (previous && overlap > 0 && (overlapAcrossMeta || sameMeta(previous, range))) {
      const os = overlapStart(lines, previous.startLine, previous.endLine, overlap);
      if (os <= previous.endLine) start = os;
      while (start < range.startLine && rangeLength(lines, start, range.endLine) > maxChars) start++;
      if (start >= range.startLine) start = range.startLine;
    }
    while (start < range.startLine && rangeLength(lines, start, range.endLine) > maxChars) start++;
    if (rangeLength(lines, start, range.endLine) > maxChars) start = range.startLine;
    current = { ...range, startLine: start, endLine: range.endLine };
  };

  for (const range of ranges) {
    if (range.endLine < range.startLine || isBlankRange(lines, range.startLine, range.endLine)) continue;
    if (rangeLength(lines, range.startLine, range.endLine) > maxChars) {
      commit();
      const pieces = splitOversizeRange(lines, range.startLine, range.endLine, range, maxChars, overlap);
      out.push(...pieces);
      if (pieces.length) {
        const last = pieces[pieces.length - 1];
        previous = { ...range, startLine: last.startLine, endLine: last.endLine };
      }
      continue;
    }
    if (!current) {
      begin(range);
      continue;
    }
    if (sameMeta(current, range)
      && (range.startLine <= current.endLine + 1 || blankGap(lines, current.endLine + 1, range.startLine - 1))
      && rangeLength(lines, current.startLine, range.endLine) <= maxChars) {
      current.endLine = range.endLine;
      continue;
    }
    commit();
    begin(range);
  }
  commit();
  return out;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;

/**
 * 解析 Markdown 标题树与围栏代码块。
 * 围栏内的 `#` 一律不是标题；标题栈用于生成 `A > B` 面包屑。
 */
function markdownSections(lines) {
  const headings = [];
  const stack = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(FENCE_RE);
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    const heading = line.match(HEADING_RE);
    if (!heading) continue;
    const level = heading[1].length;
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    // ATX 标题允许 `## Title ##` 这种收尾井号，面包屑里不能带着它们。
    const title = (heading[2] || "").replace(/[ \t]+#+[ \t]*$/, "").trim() || "(untitled)";
    stack.push({ level, title });
    headings.push({ line: i + 1, path: stack.map((entry) => entry.title).join(" > ") });
  }

  const sections = [];
  let start = 1;
  let headingPath = null;
  for (const heading of headings) {
    if (heading.line > start) sections.push({ startLine: start, endLine: heading.line - 1, headingPath });
    start = heading.line;
    headingPath = heading.path;
  }
  if (start <= lines.length) sections.push({ startLine: start, endLine: lines.length, headingPath });
  return sections;
}

/** 把一节 Markdown 拆成段落块与完整围栏块。 */
function markdownBlocks(lines, startLine, endLine) {
  const blocks = [];
  let paragraphStart = null;
  let fence = null;
  let fenceStart = null;

  const flushParagraph = (end) => {
    if (paragraphStart != null && end >= paragraphStart) blocks.push({ startLine: paragraphStart, endLine: end });
    paragraphStart = null;
  };

  for (let i = startLine; i <= endLine; i++) {
    const line = lines[i - 1];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        fence = null;
        blocks.push({ startLine: fenceStart, endLine: i });
        fenceStart = null;
      }
      continue;
    }
    const open = line.match(FENCE_RE);
    if (open) {
      flushParagraph(i - 1);
      fence = { char: open[1][0], length: open[1].length };
      fenceStart = i;
      continue;
    }
    if (!line.trim()) {
      flushParagraph(i - 1);
      continue;
    }
    if (paragraphStart == null) paragraphStart = i;
  }
  if (fence && fenceStart != null) blocks.push({ startLine: fenceStart, endLine });
  else flushParagraph(endLine);
  return blocks;
}

function markdownChunks(lines, maxChars, overlap) {
  const out = [];
  for (const section of markdownSections(lines)) {
    const meta = { symbolName: null, symbolKind: null, headingPath: section.headingPath };
    const ranges = markdownBlocks(lines, section.startLine, section.endLine)
      .map((block) => ({ ...block, ...meta }));
    out.push(...packRanges(lines, ranges, { maxChars, overlap }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 代码结构
// ---------------------------------------------------------------------------

const CONTROL_WORDS = new Set([
  "if", "for", "foreach", "while", "switch", "catch", "using", "lock", "fixed", "checked",
  "unchecked", "return", "throw", "new", "await", "yield", "typeof", "sizeof", "nameof",
  "when", "else", "do", "try", "finally", "case", "default", "delegate", "stackalloc",
  "with", "assert", "raise", "delete", "typeof",
]);

function leadingIndent(line) {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width++;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

/**
 * 逐行扫描代码，去掉注释/字符串内容，只保留可供声明正则与括号计数使用的代码。
 * 跨行块注释、字符串与 Python 三引号会在 state 中延续。
 */
function scanCodeLine(raw, state, language) {
  let code = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (state.blockComment) {
      if (ch === "*" && next === "/") { state.blockComment = false; i++; }
      continue;
    }
    if (state.triple) {
      if (raw.startsWith(state.triple, i)) { state.triple = null; i += 2; }
      continue;
    }
    if (state.quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === state.quote) {
        // C# 逐字字符串用 "" 表示一个引号。
        if (state.quote === '"' && next === '"' && state.verbatim) { i++; continue; }
        state.quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "*") { state.blockComment = true; i++; continue; }
    if (ch === "/" && next === "/") break;
    if (ch === "-" && next === "-" && language === "sql") break;
    if (ch === "#" && language === "python") break;
    if (language === "python" && (raw.startsWith('"""', i) || raw.startsWith("'''", i))) {
      state.triple = raw.slice(i, i + 3);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      state.quote = ch;
      state.verbatim = ch === '"' && raw[i - 1] === "@";
      code += " ";
      continue;
    }
    code += ch;
  }
  return code;
}

/** 预计算每行开始/结束时的花括号深度，用于 O(1) 判断声明体范围。 */
function scanBraceDepths(lines, language) {
  const rows = [];
  const state = { blockComment: false, quote: null, triple: null, verbatim: false };
  let depth = 0;
  for (const raw of lines) {
    const before = depth;
    const code = scanCodeLine(raw, state, language);
    let opens = 0;
    let closes = 0;
    for (const ch of code) {
      if (ch === "{") opens++;
      else if (ch === "}") closes++;
    }
    depth += opens - closes;
    rows.push({ code, before, after: depth, opens, closes });
  }
  return rows;
}

function isDocLine(text, language) {
  const t = text.trimStart();
  if (!t) return false;
  if (t.startsWith("///") || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("*/")) return true;
  if (language === "sql" && t.startsWith("--")) return true;
  if (language === "python" && t.startsWith("#")) return true;
  if (t.startsWith("@")) return true; // Python decorator / Java-style annotation
  if (t.startsWith("[")) return true; // C# attribute / Rust attribute
  if (t.startsWith("#[")) return true;
  return false;
}

/** 把紧邻声明上方的文档注释/属性/装饰器并入声明范围。 */
function docStartFor(lines, declLine, language) {
  let start = declLine;
  for (let i = declLine - 2; i >= 0; i--) {
    const text = lines[i];
    if (!text.trim()) break;
    if (!isDocLine(text, language)) break;
    start = i + 1;
  }
  return start;
}

function findBodyEnd(rows, startLine, baseline) {
  if (rows[startLine - 1].after > baseline) {
    for (let i = startLine; i < rows.length; i++) {
      if (rows[i].after <= baseline) return i + 1;
    }
    return rows.length;
  }
  return startLine;
}

/** 一行声明如果没有花括号，则向后找到分号/表达式体结束位置。 */
function findBraceOrSemicolonEnd(rows, startLine, baseline) {
  if (rows[startLine - 1].after > baseline || rows[startLine - 1].code.includes("{")) {
    return findBodyEnd(rows, startLine, baseline);
  }
  if (rows[startLine - 1].code.includes(";")) return startLine;
  for (let i = startLine; i < rows.length; i++) {
    if (rows[i].code.includes("{")) return findBodyEnd(rows, i + 1, baseline);
    if (rows[i].code.includes(";")) return i + 1;
  }
  return rows.length;
}

function csharpCandidate(code) {
  let match = code.match(/^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|unsafe|new|file|ref)\s+)*(class|interface|struct|enum|record(?:\s+(?:class|struct))?)\s+([A-Za-z_]\w*)/);
  if (match) {
    const kind = match[1].startsWith("record") ? "class" : match[1];
    return { name: match[2], kind };
  }
  match = code.match(/^\s*(?:(?:public|private|protected|internal|static|async|virtual|override|abstract|sealed|extern|unsafe|partial|new|readonly|ref)\s+)*([A-Za-z_][\w<>\[\],.?]*)\s+([A-Za-z_]\w*)\s*(?:<[^<>()]*>)?\s*\(/);
  if (match && !CONTROL_WORDS.has(match[1]) && !CONTROL_WORDS.has(match[2])) {
    return { name: match[2], kind: "function" };
  }
  // 构造函数没有返回类型：public Foo(...)
  match = code.match(/^\s*(?:(?:public|private|protected|internal|static|unsafe|extern)\s+)+([A-Za-z_]\w*)\s*\(/);
  if (match && !CONTROL_WORDS.has(match[1])) return { name: match[1], kind: "function" };
  return null;
}

function javascriptCandidate(code) {
  let match = code.match(/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|enum)\s+([A-Za-z_$][\w$]*)/);
  if (match) return { name: match[2], kind: match[1] };
  match = code.match(/^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/);
  if (match) return { name: match[1], kind: "function" };
  match = code.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/);
  if (match) return { name: match[1], kind: "function" };
  // 类方法/对象方法：必须缩进，避免把顶层调用误判成声明。
  match = code.match(/^\s+(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?::\s*[^{};]+)?\s*\{/);
  if (match && !CONTROL_WORDS.has(match[1])) return { name: match[1], kind: "function" };
  return null;
}

function rustCandidate(code) {
  let match = code.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|union)\s+([A-Za-z_]\w*)/);
  if (match) return { name: match[2], kind: match[1] === "union" ? "struct" : match[1] };
  match = code.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl(?:<[^>{}]*>)?\s+(?:(?:[A-Za-z_][\w:<>]*)\s+for\s+)?([A-Za-z_][\w:<>]*)/);
  if (match) {
    const base = match[1].replace(/<.*$/, "").split("::").pop();
    if (base) return { name: base, kind: "impl" };
  }
  match = code.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:const\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/);
  if (match) return { name: match[1], kind: "function" };
  return null;
}

function sqlCandidate(raw) {
  if (/^\s*--/.test(raw)) return null;
  const match = raw.match(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\[([^\]]+)\]|"([^"]+)"|`([^`]+)`|([A-Za-z_][\w.$#]*))/i);
  if (!match) return null;
  const kind = /^TABLE$/i.test(match[1]) || /^VIEW$/i.test(match[1]) ? "table" : "function";
  return { name: match[2] || match[3] || match[4] || match[5], kind };
}

function detectCandidate(code, raw, language) {
  if (language === "csharp") return csharpCandidate(code);
  if (language === "javascript" || language === "typescript") return javascriptCandidate(code);
  if (language === "rust") return rustCandidate(code);
  if (language === "sql") return sqlCandidate(raw);
  return null;
}

/** Python 用缩进判断声明体结束；比花括号扫描更可靠。 */
function pythonDeclarations(lines) {
  const out = [];
  // 先剥掉注释/字符串（含三引号 docstring），避免 docstring 里的
  // `class Fake:` / `def fake():` 被当成真实声明。
  const rows = scanBraceDepths(lines, "python");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const code = rows[i].code;
    const classMatch = code.match(/^(\s*)class\s+([A-Za-z_]\w*)/);
    const defMatch = code.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/);
    if (!classMatch && !defMatch) continue;
    const match = classMatch || defMatch;
    const indent = leadingIndent(raw);
    let end = i + 1;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) { end = j + 1; continue; }
      if (leadingIndent(lines[j]) <= indent) break;
      end = j + 1;
    }
    out.push({
      start: docStartFor(lines, i + 1, "python"),
      declLine: i + 1,
      end,
      name: match[2],
      kind: classMatch ? "class" : "function",
    });
  }
  return out;
}

function sqlDeclarations(lines) {
  const out = [];
  const rows = scanBraceDepths(lines, "sql");
  for (let i = 0; i < lines.length; i++) {
    if (!rows[i].code.trim()) continue; // 注释/字符串里的 CREATE 不算声明
    const candidate = sqlCandidate(lines[i]);
    if (!candidate) continue;
    const end = sqlStatementEnd(lines, i);
    out.push({ start: docStartFor(lines, i + 1, "sql"), declLine: i + 1, end, name: candidate.name, kind: candidate.kind });
  }
  return out;
}

/**
 * SQL 语句边界：括号/引号内的分号不算结束；`$$ ... $$` / `$tag$ ... $tag$`
 * 是 PostgreSQL 函数体，必须等 dollar-quote 关闭后才认末尾分号。
 */
function sqlStatementEnd(lines, startIndex) {
  let quote = null;
  let dollar = null;
  let blockComment = false;
  for (let lineIndex = startIndex; lineIndex < lines.length; lineIndex++) {
    const raw = lines[lineIndex];
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const next = raw[i + 1];
      if (blockComment) {
        if (ch === "*" && next === "/") { blockComment = false; i++; }
        continue;
      }
      if (dollar) {
        if (raw.startsWith(dollar, i)) { i += dollar.length - 1; dollar = null; }
        continue;
      }
      if (quote) {
        if (ch === quote && next === quote) { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "-" && next === "-") break;
      if (ch === "/" && next === "*") { blockComment = true; i++; continue; }
      if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
      if (ch === "$") {
        const tag = raw.slice(i).match(/^\$[A-Za-z_0-9]*\$/);
        if (tag) { dollar = tag[0]; i += dollar.length - 1; continue; }
      }
      if (ch === ";") return lineIndex + 1;
    }
  }
  return lines.length;
}

function braceDeclarations(lines, language) {
  const rows = scanBraceDepths(lines, language);
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const code = rows[i].code;
    const raw = lines[i];
    if (!code.trim() && !raw.trim()) continue;
    const candidate = detectCandidate(code, raw, language);
    if (!candidate) continue;
    const baseline = rows[i].before;
    const end = findBraceOrSemicolonEnd(rows, i + 1, baseline);
    out.push({ start: docStartFor(lines, i + 1, language), declLine: i + 1, end, name: candidate.name, kind: candidate.kind });
  }
  return out;
}

function findDeclarations(lines, language) {
  if (language === "python") return pythonDeclarations(lines);
  if (language === "sql") return sqlDeclarations(lines);
  return braceDeclarations(lines, language);
}

/** 按行号包含关系构建声明的父子树。 */
function buildDeclarationTree(candidates) {
  const sorted = [...candidates].sort((a, b) =>
    a.start - b.start || b.end - a.end || a.declLine - b.declLine || a.name.localeCompare(b.name));
  const roots = [];
  const stack = [];
  for (const node of sorted) {
    while (stack.length && node.start > stack[stack.length - 1].end) stack.pop();
    node.children = [];
    const parent = stack[stack.length - 1];
    if (parent && node.end <= parent.end && node.start >= parent.start
      && !(node.start === parent.start && node.end === parent.end)) {
      parent.children.push(node);
      stack.push(node);
    } else {
      roots.push(node);
      stack.length = 0;
      stack.push(node);
    }
  }
  return roots;
}

const CONTAINER_KINDS = new Set(["class", "interface", "struct", "enum", "trait", "impl"]);

/** 给声明树分配 `Outer.inner` 形式的符号名，并把类内 function 标为 method。 */
function assignSymbolNames(nodes, prefix = "", inContainer = false) {
  for (const node of nodes) {
    node.symbolName = prefix ? prefix + "." + node.name : node.name;
    node.symbolKind = node.kind === "function" && inContainer ? "method" : node.kind;
    const isContainer = CONTAINER_KINDS.has(node.kind);
    assignSymbolNames(node.children || [], node.symbolName, inContainer || isContainer);
  }
}

/**
 * 把声明树展开成不重叠的行区间。
 * 父节点只产出“声明头/字段/尾部”，子声明单独成段，因此方法能得到自己的 symbolName。
 */
function declarationSegments(node, out) {
  const children = [...(node.children || [])].sort((a, b) => a.start - b.start || b.end - a.end);
  let cursor = node.start;
  const meta = { symbolName: node.symbolName, symbolKind: node.symbolKind, headingPath: null };
  for (const child of children) {
    if (child.start > cursor) out.push({ startLine: cursor, endLine: child.start - 1, ...meta });
    declarationSegments(child, out);
    cursor = Math.max(cursor, child.end + 1);
  }
  if (cursor <= node.end) out.push({ startLine: cursor, endLine: node.end, ...meta });
}

function mergeSameSymbolSegments(segments) {
  const out = [];
  for (const segment of [...segments].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)) {
    const previous = out[out.length - 1];
    if (previous && sameMeta(previous, segment) && segment.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, segment.endLine);
    } else out.push({ ...segment });
  }
  return out;
}

function codeChunks(lines, language, maxChars, overlap) {
  const declarations = findDeclarations(lines, language);
  if (!declarations.length) return null;
  const roots = buildDeclarationTree(declarations);
  assignSymbolNames(roots);
  const segments = [];
  let cursor = 1;
  const moduleMeta = { symbolName: null, symbolKind: null, headingPath: null };
  for (const root of [...roots].sort((a, b) => a.start - b.start || b.end - a.end)) {
    // 保留声明之外的顶层代码（import / 常量 / 模块配置），绝不静默丢行。
    if (root.start > cursor) {
      segments.push({ startLine: cursor, endLine: root.start - 1, ...moduleMeta });
    }
    declarationSegments(root, segments);
    cursor = Math.max(cursor, root.end + 1);
  }
  if (cursor <= lines.length) {
    segments.push({ startLine: cursor, endLine: lines.length, ...moduleMeta });
  }
  // 纯 `}` / `};` 这类父声明尾部没有检索价值，单独成块只会制造噪声。
  const ranges = mergeSameSymbolSegments(segments)
    .filter((segment) => hasAlnumRange(lines, segment.startLine, segment.endLine));
  return packRanges(lines, ranges, { maxChars, overlap, overlapAcrossMeta: false });
}

// ---------------------------------------------------------------------------
// 普通文本 / 配置
// ---------------------------------------------------------------------------

function paragraphRanges(lines) {
  const ranges = [];
  let start = null;
  for (let i = 1; i <= lines.length; i++) {
    if (!lines[i - 1].trim()) {
      if (start != null) ranges.push({ startLine: start, endLine: i - 1 });
      start = null;
    } else if (start == null) start = i;
  }
  if (start != null) ranges.push({ startLine: start, endLine: lines.length });
  return ranges;
}

function textChunks(lines, maxChars, overlap) {
  const meta = { symbolName: null, symbolKind: null, headingPath: null };
  return packRanges(
    lines,
    paragraphRanges(lines).map((range) => ({ ...range, ...meta })),
    { maxChars, overlap, overlapAcrossMeta: true },
  );
}

/**
 * 结构化切块入口（向后兼容：CHUNKER_VERSION / splitIntoChunks 名称与
 * 结果里的 index、text 字段保持不变；新增行号与符号字段）。
 */
export function splitIntoChunks(text, { maxChars = MAX_CHARS, overlap = OVERLAP, filePath = "", language = "" } = {}) {
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0 || !Number.isSafeInteger(overlap) || overlap < 0 || overlap >= maxChars) {
    throw new RangeError("chunk bounds require maxChars > overlap >= 0 as integers");
  }
  const source = String(text ?? "");
  if (!source.trim()) return [];

  const lines = source.split(/\r?\n/).map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const lang = detectLanguage(filePath, language);
  let raw;
  if (lang === "markdown") raw = markdownChunks(lines, maxChars, overlap);
  else if (["csharp", "javascript", "typescript", "python", "rust", "sql"].includes(lang)) {
    raw = codeChunks(lines, lang, maxChars, overlap);
    if (!raw) raw = textChunks(lines, maxChars, overlap);
  } else raw = textChunks(lines, maxChars, overlap);

  const chunks = [];
  for (const chunk of raw) {
    const chunkText = String(chunk.text ?? "").trim();
    if (!chunkText) continue;
    if (chunkText.length > maxChars) {
      // 最后一道防线：正常情况下不会走到这里；真超长时按窗口兜底，仍保证契约。
      for (let at = 0; at < chunkText.length; at += Math.max(1, maxChars - overlap)) {
        const piece = chunkText.slice(at, at + maxChars).trim();
        if (piece) chunks.push({ ...chunk, text: piece });
      }
    } else chunks.push({ ...chunk, text: chunkText });
  }
  return chunks.map((chunk, index) => ({
    index,
    text: chunk.text,
    startLine: Math.max(1, chunk.startLine),
    endLine: Math.max(chunk.startLine, chunk.endLine),
    symbolName: chunk.symbolName ?? null,
    symbolKind: chunk.symbolKind ?? null,
    headingPath: chunk.headingPath ?? null,
    language: lang,
  }));
}
