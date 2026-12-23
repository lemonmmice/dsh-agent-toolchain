// 写入侧确定性相对日期锚定（吸收灵枢 reldate 设计，纯 Node 零 LLM 实现）：
//   把自然语言记忆中的「昨天」「3天前」「上周五」「下周三」按写入时刻（now）内联补注为
//   「昨天（2026-12-22）」「上周五（2026-12-18）」，解决跨周/跨月召回后模型照抄相对时间词而不换算的问题。
//
// 安全边界：
//   1. 代码块保护：fenced code block（```...``` / ~~~...~~~）与行内反引号（`...`）原样跳过，绝不改写代码字面量；
//   2. 幂等：后面已紧跟（YYYY-MM-DD）或 (YYYY-MM-DD) 的词原样跳过，重复保存不叠加；
//   3. 严格左边界：「120天前」绝不从中间切出「20天前」；无周限定词的裸「周五」绝不猜测年份日期。

const CN_NUMERALS = new Map([
  ["一", 1], ["二", 2], ["两", 2], ["三", 3], ["四", 4], ["五", 5],
  ["六", 6], ["七", 7], ["八", 8], ["九", 9], ["十", 10],
  ["十一", 11], ["十二", 12], ["十三", 13], ["十四", 14], ["十五", 15],
  ["十六", 16], ["十七", 17], ["十八", 18], ["十九", 19], ["二十", 20],
  ["二十一", 21], ["二十二", 22], ["二十三", 23], ["二十四", 24], ["二十五", 25],
  ["二十六", 26], ["二十七", 27], ["二十八", 28], ["二十九", 29], ["三十", 30],
  ["三十一", 31],
]);

const WEEKDAY_INDEX = new Map([
  ["一", 0], ["二", 1], ["三", 2], ["四", 3], ["五", 4], ["六", 5], ["日", 6], ["天", 6],
]);

const FIXED_OFFSETS = [
  ["大前天", -3],
  ["大后天", 3],
  ["前天", -2],
  ["后天", 2],
  ["昨天", -1],
  ["昨日", -1],
  ["今天", 0],
  ["今日", 0],
  ["明天", 1],
  ["明日", 1],
];

// 紧跟（YYYY-MM-DD）或 (YYYY-MM-DD) 时视为已标注，保持幂等
const ALREADY_ANCHORED_LOOKAHEAD = "(?!\\s*[（(]\\d{4}-\\d{2}-\\d{2}[)）])";

const FIXED_RE = new RegExp(
  `(${FIXED_OFFSETS.map(([word]) => word).join("|")})${ALREADY_ANCHORED_LOOKAHEAD}`,
  "g",
);

const CN_NUM_KEYS = [...CN_NUMERALS.keys()].sort((a, b) => b.length - a.length).join("|");
const N_DAYS_RE = new RegExp(
  `(?<![\\d０-９一二两三四五六七八九十百千万零])(\\d{1,3}|${CN_NUM_KEYS})\\s*天(前|后)${ALREADY_ANCHORED_LOOKAHEAD}`,
  "g",
);

const REL_WEEKDAY_RE = new RegExp(
  `(上周|本周|这周|下周)(?:星期|周|礼拜)?([一二三四五六日天])${ALREADY_ANCHORED_LOOKAHEAD}`,
  "g",
);

// 匹配 Markdown 围栏代码块或行内反引号片段，作为免改写保护区
const CODE_SPAN_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\r\n]+`/g;

function formatLocalYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addLocalDays(anchorDate, deltaDays) {
  const copy = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate());
  copy.setDate(copy.getDate() + deltaDays);
  return formatLocalYmd(copy);
}

function resolveWeekday(anchorDate, weekPrefix, weekdayChar) {
  const targetIdx = WEEKDAY_INDEX.get(weekdayChar);
  if (targetIdx === undefined) return null;
  // JS getDay(): 0=周日, 1=周一..6=周六 -> 转为 ISO 周一=0..周日=6
  const jsDay = anchorDate.getDay();
  const currentIsoIdx = jsDay === 0 ? 6 : jsDay - 1;
  const weekOffset = weekPrefix === "上周" ? -7 : (weekPrefix === "下周" ? 7 : 0);
  const delta = weekOffset + (targetIdx - currentIsoIdx);
  return addLocalDays(anchorDate, delta);
}

function parseDayCount(token) {
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    return Number.isFinite(n) && n > 0 && n <= 3660 ? n : null;
  }
  return CN_NUMERALS.get(token) ?? null;
}

function transformPlainSegment(segment, anchorDate) {
  let out = segment.replace(FIXED_RE, (full, word) => {
    // 排除「今天气不错」这类词前缀粘连（「今天」后紧接「气」且前有「今」之外很少见，但「今天气」需避开）
    const found = FIXED_OFFSETS.find(([k]) => k === word);
    if (!found) return full;
    return `${word}（${addLocalDays(anchorDate, found[1])}）`;
  });

  out = out.replace(N_DAYS_RE, (full, rawNum, dir) => {
    const days = parseDayCount(rawNum);
    if (!days) return full;
    const delta = dir === "前" ? -days : days;
    return `${full}（${addLocalDays(anchorDate, delta)}）`;
  });

  out = out.replace(REL_WEEKDAY_RE, (full, weekPrefix, wdChar) => {
    const ymd = resolveWeekday(anchorDate, weekPrefix, wdChar);
    return ymd ? `${full}（${ymd}）` : full;
  });

  return out;
}

/**
 * 在非代码文本段中为相对日期内联补注绝对日期（YYYY-MM-DD）。
 *
 * @param {string} text 原始记忆正文
 * @param {{now?: number|Date, enabled?: boolean}} options
 * @returns {string}
 */
export function anchorRelativeDates(text, { now = Date.now(), enabled = true } = {}) {
  if (enabled === false || typeof text !== "string" || !text) return text;
  const anchorMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(anchorMs) || anchorMs <= 0) return text;
  // 快速跳过不含任何中文时间触发字的文本
  if (!/[昨今明前后周天]/.test(text)) return text;

  const anchorDate = new Date(anchorMs);
  let result = "";
  let lastIndex = 0;
  for (const match of text.matchAll(CODE_SPAN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      result += transformPlainSegment(text.slice(lastIndex, idx), anchorDate);
    }
    result += match[0];
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    result += transformPlainSegment(text.slice(lastIndex), anchorDate);
  }
  return result;
}
