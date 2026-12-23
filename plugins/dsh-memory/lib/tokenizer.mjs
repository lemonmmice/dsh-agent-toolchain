// 混合分词器：中文/CJK + 代码标识符 + 文件名/错误码。
//
// 这个模块是 FTS5 `unicode61` 的“喂料器”：
// - 索引时把原文拆成空格分隔的 token；除了原始标识符（小写），还追加
//   camelCase / snake_case / kebab-case / 路径分隔符拆出的子词，以及 CJK 的
//   unigram + bigram，让 BM25 既能精确命中 `FILE_TRANSACTION_BUSY`，也能命中
//   “原子写入”这类中文短语。
// - 查询时复用同一套拆词规则，但去重并逐个加双引号，彻底隔离 FTS5 的
//   AND/OR/NOT/NEAR 与 `- : * ( ) ^` 等查询语法字符。
//
// 所有切词都是确定性的，不联网、不依赖第三方库。
// 当原生模块 `memory-store.node` 暴露了 Rust 批处理分词与集合相似度算子时自动走
// 原生快路径（零正则动态编译、零 V8 Set 哈希开销），不可用时无缝退回纯 JS 实现。
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let _nativeChecked = false;
let _nativeText = null;
function nativeText() {
  if (process.env.DSH_MEMORY_DISABLE_NATIVE_TEXT === "1") return null;
  if (_nativeChecked) return _nativeText;
  _nativeChecked = true;
  try {
    const file = process.env.DSH_MEMORY_STORE_NATIVE || fileURLToPath(
      new URL(`../bin/${process.platform}-${process.arch}/memory-store.node`, import.meta.url),
    );
    const mod = require(file);
    if (typeof mod?.tokenizeForIndexNative === "function") {
      _nativeText = mod;
    }
  } catch {
    _nativeText = null;
  }
  return _nativeText;
}

const CJK_SOURCE = "\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff";
const CJK_RE = new RegExp("[" + CJK_SOURCE + "]");
const CJK_RUN_RE = new RegExp("[" + CJK_SOURCE + "]+", "g");
const WORD_RE = /[A-Za-z0-9_$]+(?:[.\/\\:@#-]+[A-Za-z0-9_$]+)*/g;
const COMBINED_TOKEN_RE = new RegExp(CJK_RUN_RE.source + "|" + WORD_RE.source, "g");

// 防御恶意超长输入：BM25 需要词频，但不需要无限内存。超过上限的尾部不参与
// 索引/查询；这是确定性的截断，不会改变正常文档的 token。
const MAX_INPUT_CHARS = 200_000;
const MAX_OUTPUT_TOKENS = 200_000;

/** 判断一个 token 是否仍含有可检索的字母/数字（过滤纯标点）。 */
function meaningful(token) {
  return /[\p{L}\p{N}]/u.test(token);
}

/**
 * 拆分一个代码标识符/文件名/错误码。
 *
 * 例：
 *   indexWorkspaceAsync -> index, workspace, async
 *   FILE_TRANSACTION_BUSY -> file, transaction, busy
 *   F-053 -> f, 053
 *   src/store.rs -> src, store, rs
 */
function splitCodeToken(raw) {
  const words = [];
  for (const part of raw.split(/[._\/\\:@#-]+/)) {
    if (!part) continue;
    // 两种边界：
    //   fooBar / foo2Bar -> foo|Bar / foo2|Bar
    //   HTTPServer       -> HTTP|Server
    const expanded = part
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
    for (const word of expanded.split(/\s+/)) {
      if (word) words.push(word.toLowerCase());
    }
  }
  return words;
}

/**
 * 把文本展开成 token 数组（保留原始词频/重复项）。
 * CJK 连续片段输出 unigram + bigram；ASCII/代码片段输出小写原词 + 子词。
 */
function collectTokens(text) {
  let source = String(text ?? "");
  if (source.length > MAX_INPUT_CHARS) source = source.slice(0, MAX_INPUT_CHARS);

  const out = [];
  let truncated = false;
  const add = (token) => {
    if (!token || !meaningful(token)) return;
    if (out.length >= MAX_OUTPUT_TOKENS) {
      truncated = true;
      return;
    }
    out.push(token.toLowerCase());
  };

  // 用一条预编译正则同时扫描 CJK 段和代码段，保证 token 的先后顺序接近原文。
  const pieces = source.match(COMBINED_TOKEN_RE) || [];
  for (const piece of pieces) {
    if (truncated) break;
    if (CJK_RE.test(piece)) {
      const chars = [...piece];
      // 先 unigram，再 bigram：既保留 TF，也覆盖中文短语边界。
      for (const ch of chars) add(ch);
      for (let i = 0; i + 1 < chars.length; i++) add(chars[i] + chars[i + 1]);
      continue;
    }
    add(piece);
    for (const word of splitCodeToken(piece)) {
      if (word !== piece.toLowerCase()) add(word);
    }
  }
  return out;
}

/**
 * 生成 FTS5 `unicode61` 索引文本（空格分隔）。
 *
 * 注意：返回值不是给人读的，而是写进 `chunks_fts.tokens` /
 * `memories_fts.*_tokens` 的列值。
 */
export function tokenizeForIndex(text) {
  const native = nativeText();
  if (native) return native.tokenizeForIndexNative(String(text ?? ""));
  return collectTokens(text).join(" ");
}

/** 批量索引分词：一次跨 N-API 边界完成整批字段分词，显著降低建库开销。 */
export function tokenizeBatch(texts = []) {
  const list = Array.isArray(texts) ? texts.map((t) => String(t ?? "")) : [];
  if (list.length === 0) return [];
  const native = nativeText();
  if (native && typeof native.tokenizeBatchNative === "function") {
    return native.tokenizeBatchNative(list);
  }
  return list.map((t) => collectTokens(t).join(" "));
}

/**
 * 把查询文本展开成更干净的检索词（不带重复）。
 *
 * 与索引侧 `collectTokens` 的关键区别：
 *   - 索引侧保留 CJK unigram + bigram，确保单字查询（如“锁”）也能命中；
 *   - 查询侧遇到长度 >= 2 的连续中文段时，**优先只输出 bigram**，避免把
 *     “怎/样/被/的/记/写”这类高频单字塞进 FTS5 OR 查询里制造噪声或挤占
 *     maxTerms 截断真正有区分度的双字词；仅当中文段只有 1 个字时才输出 unigram。
 */
function collectQueryTokens(text) {
  let source = String(text ?? "");
  if (source.length > MAX_INPUT_CHARS) source = source.slice(0, MAX_INPUT_CHARS);

  const seen = new Set();
  const out = [];
  const add = (token) => {
    if (!token || !meaningful(token)) return;
    const lowered = token.toLowerCase();
    if (seen.has(lowered)) return;
    seen.add(lowered);
    out.push(lowered);
  };

  const pieces = source.match(COMBINED_TOKEN_RE) || [];
  for (const piece of pieces) {
    if (CJK_RE.test(piece)) {
      const chars = [...piece];
      if (chars.length === 1) {
        add(chars[0]);
      } else {
        for (let i = 0; i + 1 < chars.length; i++) add(chars[i] + chars[i + 1]);
      }
      continue;
    }
    add(piece);
    for (const word of splitCodeToken(piece)) {
      if (word !== piece.toLowerCase()) add(word);
    }
  }
  return out;
}

/**
 * 构造安全的 FTS5 MATCH 查询。
 *
 * @param {string} rawQuery 用户原始查询
 * @param {{mode?: 'or'|'and', maxTerms?: number}} options
 * @returns {string|null} 例如 `"compactstore" OR "compact" OR "store"`；无有效词时 null
 *
 * 安全性：每个词都被双引号包成 FTS5 字符串，并删除内部双引号。FTS5 的
 * `AND`/`OR`/`NOT`/`NEAR` 只有在字符串外才是操作符；`- : * ( ) ^` 同样被
 * 包在字符串里，因此不会改变查询语法，也不会形成注入。
 */
export function buildFtsQuery(rawQuery, { mode = "or", maxTerms = 24 } = {}) {
  const cap = Number.isFinite(Number(maxTerms))
    ? Math.max(1, Math.min(64, Math.trunc(Number(maxTerms))))
    : 24;
  const native = nativeText();
  if (native && typeof native.buildFtsQueryNative === "function") {
    return native.buildFtsQueryNative(String(rawQuery ?? ""), mode === "and", cap) ?? null;
  }
  const terms = collectQueryTokens(rawQuery).slice(0, cap);
  if (terms.length === 0) return null;
  const quoted = [];
  for (const term of terms) {
    // 删除控制字符和内部双引号；只保留可检索词。
    const clean = term.replace(/[\u0000-\u001f\u007f"]/g, "");
    if (!clean || !meaningful(clean)) continue;
    quoted.push('"' + clean + '"');
  }
  if (quoted.length === 0) return null;
  return quoted.join(mode === "and" ? " AND " : " OR ");
}

/**
 * 启发式判断查询是否偏向精确代码符号/错误码。
 *
 * 用于决定检索时是否提高 BM25/精确前缀权重；不做语义判断，只匹配确定形态：
 * camelCase、snake_case、SCREAMING_SNAKE、`F-053`、常见源码后缀、`::`、`->`。
 */
export function looksLikeCodeQuery(rawQuery) {
  const text = String(rawQuery ?? "").trim();
  if (!text) return false;
  return (
    /[a-z][A-Z]/.test(text) ||                       // camelCase / PascalCase
    /\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b/.test(text) ||   // FILE_TRANSACTION_BUSY
    /\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/.test(text) ||   // snake_case
    /\b[A-Z]+-\d+\b/.test(text) ||                   // F-053 / BV-07
    /\.(?:cs|ts|tsx|js|jsx|mjs|cjs|rs|py|xaml|sql|json|md|ya?ml|xml)\b/i.test(text) ||
    /::|->|=>|`[^`]+`/.test(text) ||
    /\b[A-Za-z_$][\w$]*\s*\(/.test(text)             // foo(
  );
}

/**
 * 轻量、确定性的 token 估算，供工作记忆的 Token 预算装配使用。
 * 中文按 1.5 token/字，其余字符按 1/3.8 估算后整体向上取整。
 */
export function estimateTokens(text) {
  const source = String(text ?? "");
  let cjk = 0;
  let other = 0;
  for (const ch of source) {
    if (CJK_RE.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.5 + other / 3.8);
}

class FastTokenSet {
  constructor(source, hashes) {
    this._source = source;
    this._h = hashes;
    this.size = hashes.length;
    this._set = null;
  }
  _ensureSet() {
    if (!this._set) this._set = new Set(collectTokens(this._source));
    return this._set;
  }
  has(value) { return this._ensureSet().has(value); }
  values() { return this._ensureSet().values(); }
  keys() { return this._ensureSet().keys(); }
  entries() { return this._ensureSet().entries(); }
  forEach(cb, thisArg) { this._ensureSet().forEach(cb, thisArg); }
  [Symbol.iterator]() { return this._ensureSet()[Symbol.iterator](); }
}

/** 供轻量 lexical 相似度 / 去重 / 冲突检测复用的 token 集合。 */
export function tokenSet(text) {
  const source = String(text ?? "");
  const native = nativeText();
  if (native && typeof native.tokenHashesF64Native === "function") {
    return new FastTokenSet(source, native.tokenHashesF64Native(source));
  }
  return new Set(collectTokens(source));
}

/**
 * 原生批量 1-vs-N 精确词法 Jaccard 相似度（内部以无碰撞字符串驻留 u32 有序表计算）；
 * 原生模块不可用时返回 null，由上层走 JS 回退。
 */
export function lexicalSimilaritiesNative(queryText, candidateTexts) {
  const native = nativeText();
  if (!native || typeof native.lexicalSimilaritiesNative !== "function") return null;
  return native.lexicalSimilaritiesNative(
    String(queryText ?? ""),
    candidateTexts.map((t) => String(t ?? "")),
  );
}

/**
 * 原生 O(N²) 近似重复对扫描（供 consolidateMemories 单次跨边界完成分组去重）；
 * 原生模块不可用时返回 null，由上层走 JS 回退。
 */
export function consolidateDuplicatesNative(texts, classes, preclaimed, threshold) {
  const native = nativeText();
  if (!native || typeof native.consolidateDuplicatesNative !== "function") return null;
  return native.consolidateDuplicatesNative(texts, classes, preclaimed, threshold);
}
