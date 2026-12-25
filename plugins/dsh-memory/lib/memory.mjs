// dsh-memory 插件核心：工作区索引 / 混合检索 / 认知记忆全生命周期。
//
// Phase 3 起，结构化数据统一落在 MemoryStorageV2（SQLite WAL + FTS5 + Rust
// CompactVectorStore）：
//   · files / chunks / chunks_fts        —— 工作区索引与 BM25
//   · memories / memories_fts / audit    —— 认知记忆、全文与审计
//   · vectors/<project>.dshvec           —— 工作区 dense 向量
//   · vectors/_memories.dshvec           —— 记忆 dense 向量
//
// 旧模块（kv.mjs / sqlite-kv.mjs / atomic-write.mjs / store.mjs 的 VectorStore）
// 仍然保留，供 scripts/ 下的迁移与基准脚本使用；这里只做一次**只读**的旧 KV
// 无损导入（importLegacyKvIfNeeded），绝不改写旧文件。
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { splitIntoChunks, CHUNKER_VERSION, detectLanguage } from "./chunker.mjs";
import { MemoryStorageV2 } from "./storage-v2.mjs";
import { EmbedProvider } from "./embed-provider.mjs";
import { findSensitive, redactSensitive } from "./sensitive.mjs";
import {
  stripLoneSurrogates,
  truncateSafe,
  sanitizeInvisibleUnicode,
  stripInvisibleUnicode,
  assertCleanIdentifier,
} from "./prompt-safety.mjs";
import { anchorRelativeDates } from "./reldate.mjs";
import { sliceTextWithCursor } from "./section-slice.mjs";
import {
  parseTemporalPoint,
  evaluateTemporalValidity,
  guardSoftDeadlineTtl,
} from "./temporal-guard.mjs";
import {
  rrfFuse,
  cognitiveActivation,
  lexicalSimilarity,
  tokenSetSimilarity,
  applyDiversityAndCap,
} from "./ranker.mjs";
import {
  estimateTokens,
  looksLikeCodeQuery,
  tokenSet,
  consolidateDuplicatesNative,
  lexicalSimilaritiesNative,
} from "./tokenizer.mjs";
import { envOr } from "../../../lib/env-fallback.mjs";
import { buildProducer } from "../../../lib/failure-provenance.mjs";
import { createWorkerService } from "../../../lib/worker-service.mjs";
import { createProcessService } from "../../../lib/process-service.mjs";
import { checkTaskCancellation } from "../../../lib/process-cancellation.mjs";
import { resolveVectorBackendConfig } from "./vector-backend.mjs";

const SKIP = new Set([".git", "node_modules", "bin", "obj", ".vs", "dist", ".venv", "packages", ".memory"]);

const CHUNK_MAX_CHARS = 800;
const CHUNK_OVERLAP = 100;

/** 认知记忆的 6 种类型（新增 pitfall：已证伪方案 / 永久避坑负记忆）。 */
export const MEMORY_KINDS = Object.freeze(["fact", "convention", "decision", "debug", "procedural", "pitfall"]);
/** 各类型的 importance 先验：约定/避坑/决策/流程比普通事实更值得长期保留。 */
const DEFAULT_IMPORTANCE = Object.freeze({
  fact: 0.5,
  convention: 0.85,
  pitfall: 0.85,
  decision: 0.8,
  procedural: 0.75,
  debug: 0.4,
});

const DEFAULT_BUDGET_MS = Math.max(5000, Number(process.env.DSH_MEMORY_INDEX_BUDGET_MS) || 60000);
const DEFAULT_CONCURRENCY = Math.max(1, Math.min(16, Number(process.env.DSH_MEMORY_INDEX_CONCURRENCY) || 4));
const DEFAULT_MAX_FILE_BYTES = Math.max(64 * 1024, Number(process.env.DSH_MEMORY_MAX_FILE_BYTES) || 2 * 1024 * 1024);
/** 检索查询的 embedding 上界：远端不可用时必须能在一次工具调用的容忍范围内降级。 */
const SEARCH_EMBED_TIMEOUT_MS = Math.max(1000, Number(process.env.DSH_MEMORY_SEARCH_EMBED_TIMEOUT_MS) || 10000);
function clamp01(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(1, Math.max(0, number));
}

/**
 * SQLite 写锁忙的判定：storage 的事务入口会映射成 FILE_TRANSACTION_BUSY，
 * 但直接 UPDATE（例如 recall 的 touch）拿到的是原始 errcode 5/6。
 * 读路径必须两种都认，否则"写锁忙"会把读也打挂。
 */
export function isBusyError(error) {
  return error?.code === "FILE_TRANSACTION_BUSY"
    || error?.errcode === 5
    || error?.errcode === 6
    || /database is locked|database is busy/i.test(String(error?.message || ""));
}

/** 记忆 value → 可检索/可存储的文本；对象按 JSON，循环引用则退回 String。 */
export function memoryValueText(value) {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

function isoOrNull(ms) {
  return ms == null || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString();
}

/**
 * 统一的记忆出参形状（向后兼容旧 KV）：
 *   · expiresAt 同时给 ISO 字符串（旧版）与 expiresAtMs（新代码不丢精度）
 *   · updatedAt 保持毫秒时间戳（旧版就是 Date.now()）
 *   · expired 由当前时间现算，不落库
 *   · history 递归装饰
 */
export function decorateMemory(memory, now = Date.now()) {
  if (!memory) return null;
  // storage 里的 expiresAt / validFrom / validTo 是毫秒；如果调用方传进来的已经是 ISO 字符串
  // （例如装饰过的对象再次装饰），也要解析而不是 Number(ISO) → NaN。
  const parseTs = (raw) => (
    raw == null || raw === ""
      ? null
      : (typeof raw === "string" ? Date.parse(raw) : Number(raw))
  );
  const expiresAtMs = parseTs(memory.expiresAtMs ?? memory.expiresAt);
  const validFromMs = parseTs(memory.validFromMs ?? memory.validFrom);
  const validToMs = parseTs(memory.validToMs ?? memory.validTo);
  const temporal = evaluateTemporalValidity({
    validFromMs,
    validToMs,
    expiresAtMs,
    nowMs: now,
  });
  const decorated = {
    ...memory,
    expiresAt: isoOrNull(expiresAtMs),
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
    validFrom: isoOrNull(validFromMs),
    validFromMs: Number.isFinite(validFromMs) ? validFromMs : null,
    validTo: isoOrNull(validToMs),
    validToMs: Number.isFinite(validToMs) ? validToMs : null,
    expired: temporal.expired,
    ...(temporal.notYetEffective ? { notYetEffective: true } : {}),
  };
  if (Array.isArray(memory.history)) {
    decorated.history = memory.history.map((row) => decorateMemory(row, now));
  }
  return decorated;
}

function normalizeTags(raw) {
  const parts = typeof raw === "string"
    ? raw.split(/[,，]/)
    : Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const tag = String(part ?? "").trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function normalizeByKind(byKind) {
  const out = { fact: 0, convention: 0, decision: 0, debug: 0, procedural: 0, pitfall: 0 };
  for (const [kind, count] of Object.entries(byKind || {})) {
    out[kind] = Number(count) || 0;
  }
  return out;
}

export function defaultDataDir() {
  // 用户级配置 → 经 env-fallback（DSH 宿主是长活进程，进程环境里没有用户后来设的变量）。
  if (envOr("DSH_MEMORY_DIR")) return envOr("DSH_MEMORY_DIR");
  const home = envOr("DSH_HOME") || path.join(homedir(), ".dsh");
  return path.join(home, "memory");
}

/**
 * 写时冲突检测（同 scope、不同 key、仍在 active 的记忆）。
 *
 * 两个证据源：
 *   1. FTS5 BM25 —— 词法上就高度重合（改个 key 但内容没变，最常见）；
 *   2. dense 向量 —— 换了措辞但说的是同一件事（只在保存时算出了 query/db
 *      向量时可用；bigram 模式或远端失败时自然降级为纯词法）。
 *
 * similarity = max(lexicalSimilarity, denseCosine)，阈值默认 0.65；最多返回 3 条，
 * 只做**警示**不阻断保存 —— 保存者可能确实要记录一个"看似冲突"的新事实。
 */
export function detectMemoryConflicts(storage, {
  scope = "global",
  key,
  value = "",
  reason = "",
  denseVector = null,
  threshold = 0.65,
} = {}) {
  if (!storage || typeof storage.searchMemoriesBm25 !== "function") {
    throw new TypeError("detectMemoryConflicts requires a MemoryStorageV2 instance");
  }
  const currentKey = String(key ?? "");
  // 对象型 value 按 JSON 文本比较；String({}) 会退化成 "[object Object]"。
  const valueText = memoryValueText(value);
  const text = valueText + " " + String(reason ?? "");
  const minimum = Number.isFinite(Number(threshold)) ? clamp01(Number(threshold)) : 0.65;
  const candidates = new Map();

  try {
    for (const hit of storage.searchMemoriesBm25(text, { scope, limit: 20 })) {
      if (!hit?.memory || hit.memory.key === currentKey) continue;
      candidates.set(hit.id, { memory: hit.memory, denseCosine: 0 });
    }
  } catch {
    // FTS 查询异常（空查询 / 损坏索引）不能阻断保存：退回纯向量或纯词法。
  }

  if (denseVector) {
    try {
      const allowedIds = storage.listEligibleMemoryIds({ scope, status: "active" });
      for (const hit of storage.searchMemoryVectors(denseVector, 20, { allowedIds })) {
        const score = Number(hit.score);
        if (!Number.isFinite(score) || score <= 0) continue;
        const existing = candidates.get(hit.id);
        if (existing) existing.denseCosine = Math.max(existing.denseCosine, score);
        else candidates.set(hit.id, { memory: null, denseCosine: score });
      }
    } catch {
      // 维度不一致 / 空库：只靠词法，不阻断保存。
    }
  }

  const ids = [...candidates.keys()];
  const rows = ids.length ? storage.getMemoriesByIds(ids) : new Map();
  const found = [];
  for (const [id, candidate] of candidates) {
    const memory = candidate.memory ?? rows.get(id);
    if (!memory || memory.key === currentKey || memory.status !== "active") continue;
    const lexical = lexicalSimilarity(
      text,
      String(memory.value ?? "") + " " + String(memory.reason ?? ""),
    );
    const similarity = Math.max(lexical, clamp01(candidate.denseCosine));
    if (similarity < minimum) continue;
    found.push({
      id,
      key: memory.key,
      value: truncateSafe(redactSensitive(String(memory.value ?? "")), 500),
      kind: memory.kind,
      similarity: +similarity.toFixed(4),
    });
  }
  found.sort((a, b) => b.similarity - a.similarity || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return found.slice(0, 3);
}

/**
 * 写入侧高重合归并目标探测（吸收灵枢 forgetting.py MERGE 闸）：
 * 仅当启用 dedupe 且当前 (scope, key) 尚无 active 同名记录时，检查同 scope + 同 kind 下是否存在
 * 词法相似度 >= threshold（默认 0.92）的活跃记忆；命中则返回最优既有条目以执行原子强化归并。
 */
export function findDedupeTarget(storage, {
  scope = "global",
  key,
  kind = "fact",
  valueText = "",
  threshold = 0.92,
  now = Date.now(),
} = {}) {
  if (!storage || typeof storage.listMemories !== "function") return null;
  const currentKey = String(key ?? "");
  if (typeof storage.getActiveMemory === "function") {
    const sameKey = storage.getActiveMemory(currentKey, scope, { touch: false, includeHistory: false, now });
    if (sameKey) return null; // 同 key 走正常取代链（supersede），保留版本历史
  }
  const normalizedTarget = String(valueText ?? "").replace(/\s+/g, " ").trim();
  if (!normalizedTarget) return null;
  const minSim = Number.isFinite(Number(threshold)) ? Math.min(1, Math.max(0.5, Number(threshold))) : 0.92;
  const rows = storage.listMemories({
    scope,
    kind,
    status: "active",
    includeExpired: false,
    limit: 200,
    now,
  });
  const eligible = [];
  const candidateNorms = [];
  for (const row of rows) {
    if (!row || row.key === currentKey) continue;
    eligible.push(row);
    candidateNorms.push(String(row.value ?? "").replace(/\s+/g, " ").trim());
  }
  const nativeSims = eligible.length > 1
    ? lexicalSimilaritiesNative(normalizedTarget, candidateNorms)
    : null;
  let best = null;
  let bestSim = -1;
  for (let idx = 0; idx < eligible.length; idx++) {
    const row = eligible[idx];
    const candidateNorm = candidateNorms[idx];
    const sim = candidateNorm === normalizedTarget
      ? 1.0
      : (nativeSims ? nativeSims[idx] : lexicalSimilarity(normalizedTarget, candidateNorm));
    if (sim < minSim) continue;
    if (
      sim > bestSim + 1e-9
      || (Math.abs(sim - bestSim) <= 1e-9 && best && ((row.pinned ? 1 : 0) > (best.pinned ? 1 : 0) || (row.importance || 0) > (best.importance || 0)))
    ) {
      best = row;
      bestSim = sim;
    }
  }
  return best ? { memory: best, similarity: +bestSim.toFixed(4) } : null;
}

/**
 * 工作记忆的 Token 预算装配（三层优先级）：
 *
 *   第 1 层：pinned 活跃记忆 + convention / procedural（当前 scope 优先于 global）
 *   第 2 层：有 query 时，混合检索最相关的活跃记忆（dense+BM25 RRF，再乘认知激活；
 *           同步路径没有 dense 向量时自然降级为 BM25 排名）
 *   第 3 层：其余未过期活跃记忆，按 cognitiveActivation 降序补位
 *
 * 预算用 tokenizer.estimateTokens() 精确控制（tokenBudget 限制在 100..8000）；
 * 超出预算的条目只计入 omittedCount，绝不截断半条内容。
 *
 * @returns {{scope:string, tokenBudget:number, usedTokens:number, omittedCount:number,
 *            items:Array<object>, tiers:Array<object>, text:string}}
 */
export function assembleWorkingMemory(storage, {
  scope = "global",
  query = "",
  tokenBudget = 1200,
  includeGlobal = true,
  now = Date.now(),
  denseVector = null,
} = {}) {
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const budget = Math.max(100, Math.min(8000, Math.trunc(Number(tokenBudget) || 1200)));
  const currentScope = String(scope || "global");
  const scopes = [currentScope];
  if (includeGlobal !== false && currentScope !== "global") scopes.push("global");

  const memories = new Map();
  for (const name of scopes) {
    for (const memory of storage.listMemories({ scope: name, status: "active", includeExpired: false, limit: 1000, now: current })) {
      memories.set(memory.id, memory);
    }
  }
  const activationOf = new Map();
  const supersedeIds = [];
  const RECENT_SUPERSEDE_MS = 7 * 86_400_000;
  for (const memory of memories.values()) {
    activationOf.set(memory.id, cognitiveActivation(memory, current));
    if (memory.supersedesId && Number.isFinite(Number(memory.updatedAt)) && (current - Number(memory.updatedAt)) <= RECENT_SUPERSEDE_MS) {
      supersedeIds.push(memory.supersedesId);
    }
  }
  const supersededMap = supersedeIds.length && typeof storage.getMemoriesByIds === "function"
    ? storage.getMemoriesByIds(supersedeIds)
    : new Map();

  const scopePriority = (memory) => (memory.scope === currentScope ? 0 : 1);
  const tier1 = [...memories.values()]
    .filter((memory) => memory.pinned || memory.kind === "convention" || memory.kind === "procedural" || memory.kind === "pitfall")
    .sort((a, b) => (
      scopePriority(a) - scopePriority(b)
      || (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
      || activationOf.get(b.id).activation - activationOf.get(a.id).activation
      || (b.updatedAt || 0) - (a.updatedAt || 0)
      || String(a.id).localeCompare(String(b.id))
    ));

  const tier2 = [];
  const queryText = String(query ?? "").trim();
  if (queryText) {
    const bm25Hits = [];
    for (const name of scopes) {
      for (const hit of storage.searchMemoriesBm25(queryText, { scope: name, status: "active", includeExpired: false, limit: 50, now: current })) {
        if (!memories.has(hit.id)) continue;
        bm25Hits.push({ id: hit.id, bm25Score: hit.bm25Score });
      }
    }
    const denseHits = [];
    if (denseVector) {
      for (const name of scopes) {
        try {
          const allowedIds = storage.listEligibleMemoryIds({ scope: name, status: "active", includeExpired: false, now: current });
          for (const hit of storage.searchMemoryVectors(denseVector, 50, { allowedIds })) {
            if (!memories.has(hit.id) || !(Number(hit.score) > 0)) continue;
            denseHits.push({ id: hit.id, score: Number(hit.score) });
          }
        } catch {
          // 维度不一致/空向量库：该 scope 降级为 BM25。
        }
      }
    }
    // 跨 scope 合并前先按各路分数降序排齐，避免前一个 scope 的低分项抢占名次。
    bm25Hits.sort((a, b) => b.bm25Score - a.bm25Score);
    denseHits.sort((a, b) => b.score - a.score);
    // 用与 search 相同的 RRF 公式排序，保证"工作记忆里的相关性"与
    // memory_search 的口径一致；没有 dense 时就是纯 BM25 名次。
    const fused = rrfFuse({
      denseHits: denseHits.map((hit) => ({ id: hit.id, score: hit.score })),
      bm25Hits: bm25Hits.map((hit) => ({ id: hit.id, bm25Score: hit.bm25Score })),
      denseWeight: 1.15,
      bm25Weight: 1.0,
    });
    const ordered = fused
      .map((entry) => {
        const memory = memories.get(entry.id);
        if (!memory) return null;
        const activation = activationOf.get(memory.id);
        return {
          memory,
          score: entry.rrfNorm * (0.65 + 0.35 * activation.activation),
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score || String(a.memory.id).localeCompare(String(b.memory.id)));
    for (const entry of ordered) tier2.push(entry.memory);
  }

  const used = new Set();
  const tier3 = [];
  for (const memory of memories.values()) {
    if (tier1.includes(memory) || tier2.includes(memory)) continue;
    tier3.push(memory);
  }
  tier3.sort((a, b) => (
    activationOf.get(b.id).activation - activationOf.get(a.id).activation
    || (b.updatedAt || 0) - (a.updatedAt || 0)
    || String(a.id).localeCompare(String(b.id))
  ));

  const header = `[dsh-memory 工作记忆] scope=${currentScope} budget=${budget}`;
  let text = header;
  let usedTokens = estimateTokens(text);
  const items = [];
  const tierMeta = [
    { tier: 1, label: "pinned / convention / pitfall / procedural", count: 0, tokens: 0 },
    { tier: 2, label: "query relevance", count: 0, tokens: 0 },
    { tier: 3, label: "cognitive activation", count: 0, tokens: 0 },
  ];
  const normalizedQueryForCond = queryText.replace(/\s+/g, " ").trim().toLowerCase();
  let omittedCount = 0;

  const append = (memory, tier) => {
    used.add(memory.id);
    const activation = activationOf.get(memory.id);
    const safeValue = stripLoneSurrogates(redactSensitive(String(memory.value ?? "")));
    const safeEvidence = typeof memory.evidence === "string"
      ? stripLoneSurrogates(redactSensitive(memory.evidence))
      : memory.evidence;
    const safeNotApplicable = typeof memory.notApplicableWhen === "string" && memory.notApplicableWhen.trim()
      ? stripLoneSurrogates(redactSensitive(memory.notApplicableWhen.trim()))
      : null;
    const condNorm = safeNotApplicable ? safeNotApplicable.replace(/\s+/g, " ").trim().toLowerCase() : "";
    const excludedByQuery = Boolean(condNorm.length >= 4 && normalizedQueryForCond && normalizedQueryForCond.includes(condNorm));
    const temporal = evaluateTemporalValidity({
      validFromMs: memory.validFrom,
      validToMs: memory.validTo,
      expiresAtMs: memory.expiresAt,
      nowMs: current,
    });
    const item = {
      id: memory.id,
      scope: memory.scope,
      key: memory.key,
      value: safeValue,
      kind: memory.kind,
      memoryClass: memory.memoryClass,
      evidence: safeEvidence,
      ...(safeNotApplicable ? { notApplicableWhen: safeNotApplicable } : {}),
      ...(excludedByQuery ? { conditionMatchedInQuery: true } : {}),
      ...(temporal.notYetEffective ? { notYetEffective: true } : {}),
      pinned: memory.pinned === true,
      importance: memory.importance,
      confidence: memory.confidence,
      tags: memory.tags,
      expiresAt: isoOrNull(memory.expiresAt),
      validFrom: isoOrNull(memory.validFrom),
      validTo: isoOrNull(memory.validTo),
      activation: +activation.activation.toFixed(4),
      tier,
    };
    // 一条记忆压成一行：换行会破坏 Markdown 列表结构，也浪费预算。
    // 时序演化标注（吸收 billion-context LongMemEval KU 优势）：近期发生覆盖时显式标注旧结论已被取代，防止模型回退老方案。
    const prior = memory.supersedesId ? supersededMap.get(memory.supersedesId) : null;
    if (prior) {
      item.supersededValue = truncateSafe(redactSensitive(String(prior.value ?? "")), 120);
    }
    const compact = safeValue.replace(/\s+/g, " ").trim();
    const evidence = typeof safeEvidence === "string" ? safeEvidence : "";
    const priorSnippet = prior
      ? truncateSafe(redactSensitive(String(prior.value ?? "").replace(/\s+/g, " ").trim()), 60)
      : "";
    const kindBadge = item.kind === "pitfall" ? "⛔ pitfall/避坑" : item.kind;
    const pendingBadge = temporal.notYetEffective && item.validFrom
      ? ` [⏳待生效：${item.validFrom.slice(0, 10)}]`
      : "";
    const validUntilBadge = !temporal.expired && item.validTo
      ? ` [有效期至：${item.validTo.slice(0, 10)}]`
      : "";
    const line = `- [${item.memoryClass || "fact"}] (${kindBadge}) ${item.key}: ${truncateSafe(compact, 300)}`
      + pendingBadge
      + validUntilBadge
      + (safeNotApplicable ? ` [不适用条件：${truncateSafe(safeNotApplicable.replace(/\s+/g, " "), 100)}${excludedByQuery ? " ⚠当前查询命中此排除条件" : ""}]` : "")
      + (evidence ? ` 证据：${truncateSafe(evidence.replace(/\s+/g, " "), 100)}` : "")
      + (priorSnippet && priorSnippet !== truncateSafe(compact, 60) ? ` （已取代旧版：${priorSnippet}${String(prior.value ?? "").length > 60 ? "…" : ""}）` : "");
    const cost = estimateTokens(line);
    if (usedTokens + cost > budget) {
      omittedCount++;
      return false;
    }
    text += "\n" + line;
    usedTokens += cost;
    items.push(item);
    tierMeta[tier - 1].count++;
    tierMeta[tier - 1].tokens += cost;
    return true;
  };

  for (const memory of tier1) if (!used.has(memory.id)) append(memory, 1);
  for (const memory of tier2) if (!used.has(memory.id)) append(memory, 2);
  for (const memory of tier3) if (!used.has(memory.id)) append(memory, 3);

  if (items.length === 0) {
    return {
      scope: currentScope,
      tokenBudget: budget,
      usedTokens: 0,
      omittedCount: memories.size,
      items: [],
      tiers: tierMeta,
      text: "",
    };
  }
  // 逐行估算会各自向上取整，可能比整段略大；用整段重算一次，保证报出的
  // usedTokens 就是真实文本的估算值，且不超过预算。
  usedTokens = estimateTokens(text);
  return {
    scope: currentScope,
    tokenBudget: budget,
    usedTokens,
    omittedCount,
    items,
    tiers: tierMeta,
    text,
  };
}

/**
 * 认知记忆整合（默认只预览）：
 *   1. 已过期且超过 pruneExpiredDays 天 → expiredToArchive
 *   2. 同 scope 内近似重复（lexicalSimilarity >= duplicateThreshold）→
 *      胜出者按 pinned > importance > updatedAt 选，其余进 duplicatesToMerge
 *   3. 未置顶、accessCount=0、activation<0.15 的 debug → staleToArchive
 *
 * dryRun=false 时逐条 archiveMemoryById，审计由 storage 写入 memory_audit。
 */
export function consolidateMemories(storage, {
  scope,
  dryRun = true,
  pruneExpiredDays = 30,
  duplicateThreshold = 0.78,
  now = Date.now(),
} = {}) {
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const pruneDays = Number.isFinite(Number(pruneExpiredDays)) ? Math.max(0, Number(pruneExpiredDays)) : 30;
  const threshold = Number.isFinite(Number(duplicateThreshold)) ? clamp01(Number(duplicateThreshold)) : 0.78;
  const rows = storage.listMemories({
    scope,
    status: "active",
    includeExpired: true,
    limit: 1000,
    now: current,
  });

  const expiredToArchive = [];
  for (const memory of rows) {
    // ⚠ Number(null) === 0，必须先判 null/空串；同时兼容 expiresAt 与双时态 validTo（Graphiti #2012：未来 validTo > current 绝不归档）。
    const candidates = [];
    if (memory.expiresAt != null && memory.expiresAt !== "" && Number.isFinite(Number(memory.expiresAt))) {
      candidates.push(Number(memory.expiresAt));
    }
    if (memory.validTo != null && memory.validTo !== "" && Number.isFinite(Number(memory.validTo))) {
      candidates.push(Number(memory.validTo));
    }
    if (candidates.length === 0) continue;
    const effectiveEnd = Math.min(...candidates);
    if (!Number.isFinite(effectiveEnd) || effectiveEnd > current) continue;
    const expiredDays = (current - effectiveEnd) / 86_400_000;
    if (expiredDays < pruneDays) continue;
    expiredToArchive.push({
      id: memory.id,
      key: memory.key,
      scope: memory.scope,
      expiredDays: +expiredDays.toFixed(1),
    });
  }

  const claimed = new Set(expiredToArchive.map((entry) => entry.id));
  const duplicatesToMerge = [];
  const byScope = new Map();
  for (const memory of rows) {
    if (!byScope.has(memory.scope)) byScope.set(memory.scope, []);
    byScope.get(memory.scope).push(memory);
  }
  const better = (a, b) => (
    (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
    || (Number(b.importance) || 0) - (Number(a.importance) || 0)
    || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
    || String(a.id).localeCompare(String(b.id))
  );
  for (const group of byScope.values()) {
    const ordered = [...group].sort(better);
    const nativePairs = ordered.length >= 2
      ? consolidateDuplicatesNative(
          ordered.map((memory) => String(memory.value ?? "")),
          ordered.map((memory) => String(memory.memoryClass ?? "fact")),
          ordered.map((memory) => claimed.has(memory.id)),
          threshold,
        )
      : null;
    if (nativePairs) {
      for (const pair of nativePairs) {
        const winner = ordered[pair.winnerIndex];
        const loser = ordered[pair.loserIndex];
        duplicatesToMerge.push({
          id: loser.id,
          key: loser.key,
          scope: loser.scope,
          supersededById: winner.id,
          supersededByKey: winner.key,
          similarity: +pair.similarity.toFixed(4),
        });
      }
      continue;
    }
    // 纯 JS 回退路径：预先分词避免 O(n²) 重复 tokenSet。
    const tokens = new Map(group.map((memory) => [memory.id, tokenSet(memory.value)]));
    const assigned = new Set(claimed);
    for (let i = 0; i < ordered.length; i++) {
      const winner = ordered[i];
      if (assigned.has(winner.id)) continue;
      for (let j = i + 1; j < ordered.length; j++) {
        const loser = ordered[j];
        if (winner.memoryClass !== loser.memoryClass || assigned.has(loser.id)) continue;
        const similarity = tokenSetSimilarity(tokens.get(winner.id), tokens.get(loser.id));
        if (similarity < threshold) continue;
        assigned.add(loser.id);
        duplicatesToMerge.push({
          id: loser.id,
          key: loser.key,
          scope: loser.scope,
          supersededById: winner.id,
          supersededByKey: winner.key,
          similarity: +similarity.toFixed(4),
        });
      }
    }
  }
  for (const entry of duplicatesToMerge) claimed.add(entry.id);

  const staleToArchive = [];
  for (const memory of rows) {
    if (claimed.has(memory.id)) continue;
    if (memory.kind !== "debug" || memory.pinned || Number(memory.accessCount) !== 0) continue;
    const activation = cognitiveActivation(memory, current).activation;
    if (activation >= 0.15) continue;
    staleToArchive.push({
      id: memory.id,
      key: memory.key,
      scope: memory.scope,
      activation: +activation.toFixed(4),
    });
  }

  const preview = dryRun !== false;
  const applied = [];
  if (!preview) {
    for (const entry of expiredToArchive) {
      storage.archiveMemoryById(entry.id, { status: "archived", reason: "expired", now: current });
      applied.push({ ...entry, action: "archive_expired" });
    }
    for (const entry of duplicatesToMerge) {
      storage.archiveMemoryById(entry.id, {
        status: "superseded",
        supersededById: entry.supersededById,
        reason: "duplicate",
        now: current,
      });
      applied.push({ ...entry, action: "supersede_duplicate" });
    }
    for (const entry of staleToArchive) {
      storage.archiveMemoryById(entry.id, { status: "archived", reason: "stale", now: current });
      applied.push({ ...entry, action: "archive_stale" });
    }
  }

  return {
    dryRun: preview,
    scope: scope ?? null,
    scanned: rows.length,
    pruneExpiredDays: pruneDays,
    duplicateThreshold: threshold,
    expiredToArchive,
    duplicatesToMerge,
    staleToArchive,
    archived: applied.length,
    applied,
  };
}

/**
 * 当已索引的工作区原文件在磁盘上已被移除时，用 SQLite 分块的 1-based [startLine..endLine] 无重叠重建文件行序列。
 */
function reconstructFileFromChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) return { text: "", baseStartLine: 1 };
  if (chunks.length === 1) {
    return {
      text: String(chunks[0].text ?? ""),
      baseStartLine: Number.isFinite(Number(chunks[0].startLine)) && Number(chunks[0].startLine) >= 1
        ? Math.trunc(Number(chunks[0].startLine))
        : 1,
    };
  }
  let maxEnd = 0;
  let allHaveLines = true;
  for (const c of chunks) {
    const s = Number(c.startLine);
    const e = Number(c.endLine);
    if (!Number.isFinite(s) || s < 1 || !Number.isFinite(e) || e < s) {
      allHaveLines = false;
      break;
    }
    if (e > maxEnd) maxEnd = Math.trunc(e);
  }
  if (!allHaveLines || maxEnd <= 0 || maxEnd > 200_000) {
    return { text: chunks.map((c) => String(c.text ?? "")).join("\n"), baseStartLine: 1 };
  }
  const lines = new Array(maxEnd).fill("");
  for (const c of chunks) {
    const startIdx = Math.trunc(Number(c.startLine)) - 1;
    const chunkLines = String(c.text ?? "").split(/\r?\n/);
    for (let k = 0; k < chunkLines.length && startIdx + k < maxEnd; k++) {
      lines[startIdx + k] = chunkLines[k];
    }
  }
  return { text: lines.join("\n"), baseStartLine: 1 };
}

function loadVerifiedWorkspaceFullText(storage, primaryChunk) {
  const absPath = primaryChunk?.absPath;
  const MAX_RECALL_READ_BYTES = 4 * 1024 * 1024;
  if (absPath && typeof absPath === "string") {
    try {
      const st = fs.statSync(absPath);
      if (st.isFile() && st.size <= MAX_RECALL_READ_BYTES) {
        const raw = fs.readFileSync(absPath, "utf8");
        const safe = findSensitive(raw).length ? redactSensitive(raw) : raw;
        return { text: safe, baseStartLine: 1, fromDisk: true };
      }
    } catch {
      // 文件已移动或不可读：平滑回退到 SQLite 已索引分块重建
    }
  }
  const allChunks = typeof storage.getChunksForIndexedFile === "function" && absPath
    ? storage.getChunksForIndexedFile(absPath, primaryChunk?.project)
    : [];
  if (allChunks.length > 0) {
    return { ...reconstructFileFromChunks(allChunks), fromDisk: false };
  }
  return {
    text: String(primaryChunk?.text ?? ""),
    baseStartLine: Number.isFinite(Number(primaryChunk?.startLine)) && Number(primaryChunk?.startLine) >= 1
      ? Math.trunc(Number(primaryChunk.startLine))
      : 1,
    fromDisk: false,
  };
}

function mergeSliceMetadata(baseRecord, sliced, fieldName) {
  return {
    ...baseRecord,
    [fieldName]: sliced.text,
    ...(fieldName === "text" ? { textLength: sliced.text.length } : {}),
    startLine: sliced.startLine,
    endLine: sliced.endLine,
    totalLines: sliced.totalLines,
    hasMore: sliced.hasMore,
    ...(sliced.nextStartLine != null ? { nextStartLine: sliced.nextStartLine } : {}),
    ...(sliced.matchedSection
      ? {
          matchedSection: sliced.matchedSection,
          ...(fieldName === "text" ? { headingPath: sliced.matchedSection.headingPath } : {}),
        }
      : {}),
    ...(sliced.continueHint ? { continueHint: sliced.continueHint } : {}),
    ...(sliced.sectionNotFound
      ? {
          sectionNotFound: true,
          requestedSection: sliced.requestedSection,
          availableSections: sliced.availableSections,
        }
      : {}),
  };
}

/**
 * 主线程与 read-worker 共用的统一 `recall` 实现（含 basic-memory 章节定位、行区间切片与 Token 预算续读游标）。
 */
export function executeRecallWithSlice(storage, {
  key = null,
  targetId = null,
  scope = "global",
  includeHistory = false,
  touch = true,
  section = null,
  lines = null,
  maxTokens = null,
} = {}) {
  const id = typeof targetId === "string" && targetId.trim() ? targetId.trim() : null;
  const hasSection = typeof section === "string" && section.trim().length > 0;
  const hasLines = lines !== null && lines !== undefined && String(lines).trim() !== "";
  const hasMaxTokens = maxTokens !== null && maxTokens !== undefined && Number(maxTokens) > 0;
  const wantSlice = hasSection || hasLines || hasMaxTokens;

  const recallWorkspace = (rawId) => {
    const exactChunk = storage.getChunkById(rawId);
    const isSpecificChunkId = /#\d+$/.test(rawId);
    let primaryChunk = exactChunk;
    if (!primaryChunk && typeof storage.getChunksForIndexedFile === "function") {
      const fileChunks = storage.getChunksForIndexedFile(rawId);
      if (fileChunks.length > 0) primaryChunk = fileChunks[0];
    }
    if (!primaryChunk) return null;

    if (!wantSlice && exactChunk && isSpecificChunkId) {
      return { sourceType: "workspace", ...exactChunk };
    }
    const { text: fullText, baseStartLine } = loadVerifiedWorkspaceFullText(storage, primaryChunk);
    const baseRecord = {
      sourceType: "workspace",
      ...primaryChunk,
      id: exactChunk ? exactChunk.id : rawId,
    };
    if (!wantSlice) {
      const total = fullText.split(/\r?\n/).length;
      return {
        ...baseRecord,
        text: fullText,
        textLength: fullText.length,
        startLine: baseStartLine,
        endLine: baseStartLine + total - 1,
        totalLines: baseStartLine + total - 1,
      };
    }
    const sliced = sliceTextWithCursor(fullText, {
      section,
      lines,
      maxTokens,
      baseStartLine,
      idHint: rawId,
    });
    return mergeSliceMetadata(baseRecord, sliced, "text");
  };

  if (id) {
    if (id.startsWith("file:")) {
      return recallWorkspace(id);
    }
    let byId = null;
    try {
      byId = storage.getMemoryById(id, { touch, includeHistory });
    } catch (error) {
      if (touch && isBusyError(error)) byId = storage.getMemoryById(id, { touch: false, includeHistory });
      else throw error;
    }
    if (byId) {
      const decorated = { sourceType: "memory", ...decorateMemory(byId) };
      if (!wantSlice) return decorated;
      const sliced = sliceTextWithCursor(String(decorated.value ?? ""), {
        section,
        lines,
        maxTokens,
        baseStartLine: 1,
        idHint: id,
        keyHint: decorated.key || "",
        scopeHint: decorated.scope || scope || "global",
      });
      return mergeSliceMetadata(decorated, sliced, "value");
    }
    return recallWorkspace(id);
  }

  if (!key) return null;
  let memory;
  try {
    memory = storage.getActiveMemory(key, scope, { touch, includeHistory });
  } catch (error) {
    // 写锁忙时不能让"读"失败：放弃 touch，重试一次纯读。
    if (touch && isBusyError(error)) {
      memory = storage.getActiveMemory(key, scope, { touch: false, includeHistory });
    } else {
      throw error;
    }
  }
  const decorated = decorateMemory(memory);
  if (!decorated) return null;
  if (!wantSlice) return decorated;
  const sliced = sliceTextWithCursor(String(decorated.value ?? ""), {
    section,
    lines,
    maxTokens,
    baseStartLine: 1,
    keyHint: decorated.key || key,
    scopeHint: decorated.scope || scope || "global",
  });
  return mergeSliceMetadata(decorated, sliced, "value");
}

/**
 * 上下文增强嵌入文本（Contextual Retrieval 模式，零额外 LLM 成本）：
 * 结构化切块会把文件切成聚焦的函数/小节，单看正文可能丢失所属文件、标题路径与类名；
 * 嵌入前拼上路径/标题/符号前缀，让 dense 向量与 FTS5 拥有同等的上下文视野。
 */
export function chunkEmbeddingText(relPath, chunk) {
  const header = [
    relPath ? "File: " + relPath : "",
    chunk?.headingPath ? "Section: " + chunk.headingPath : "",
    chunk?.symbolName ? "Symbol: " + chunk.symbolName : "",
  ].filter(Boolean).join(" | ");
  return header ? header + "\n" + String(chunk?.text ?? "") : String(chunk?.text ?? "");
}

export class DshMemory {
  constructor({
    dataDir = null,
    project = "default",
    embedProvider = null,
    memoryEmbedProvider = null,
    quantized = undefined,
    vectorBackend,
    qdrantUrl,
    qdrantApiKey,
    qdrantCollectionPrefix,
    qdrantTimeoutMs,
  } = {}) {
    this.dataDir = dataDir || defaultDataDir();
    this.project = project;
    // 量化开关的优先级：显式参数 > 环境变量 > 关闭。
    this.quantized = quantized !== undefined ? Boolean(quantized) : envOr("DSH_MEMORY_QUANTIZED") === "1";
    // 工作区与语义记忆各自读取独立前缀的环境变量，避免语义配置影响代码索引。
    this.embed = embedProvider || new EmbedProvider({ cacheDir: path.join(this.dataDir, ".cache"), envPrefix: "DSH_MEMORY_EMBED" });
    this.memoryEmbed = memoryEmbedProvider || embedProvider || new EmbedProvider({
      cacheDir: path.join(this.dataDir, ".cache"),
      envPrefix: "DSH_MEMORY_SEMANTIC_EMBED",
    });
    // 解析并固定向量后端配置，后续 storage / read / write / index 子进程共用同一份。
    this.vectorConfig = resolveVectorBackendConfig({
      vectorBackend,
      qdrantUrl,
      qdrantApiKey,
      qdrantCollectionPrefix,
      qdrantTimeoutMs,
    });
    this.storage = new MemoryStorageV2({
      dataDir: this.dataDir,
      project: this.project,
      quantized: this.quantized,
      vectorBackend: this.vectorConfig.backend,
      qdrantUrl: this.vectorConfig.qdrantUrl,
      qdrantApiKey: this.vectorConfig.qdrantApiKey,
      qdrantCollectionPrefix: this.vectorConfig.qdrantCollectionPrefix,
      qdrantTimeoutMs: this.vectorConfig.qdrantTimeoutMs,
    });
    // 旧 KV 的无损导入只做一次：失败/无旧库都不影响新库可用性。
    try {
      this.storage.importLegacyKvIfNeeded(path.join(this.dataDir, "kv"));
    } catch {
      /* best-effort：旧 KV 导入不是新库的前置条件 */
    }
    this.readWorker = null;
    this.writeProcess = null;
    this.indexProcess = null;
  }

  /**
   * 配置指纹：切块版本 + 上下文嵌入版本 + 项目 + embedding 端点/模型/维度（非默认向量后端时追加后端标识）。
   * 默认 dshvec 保持原 7 元组不变以兼容既有增量快照；切换到 qdrant 或更换 Qdrant 地址/前缀时自动重索引写入目标向量库。
   */
  _configFingerprint() {
    const identity = [
      CHUNKER_VERSION,
      "ctx-embed/1",
      this.project,
      this.embed.mode ?? null,
      this.embed.model ?? null,
      this.embed.baseURL ?? null,
      this.embed.dimensions ?? null,
    ];
    if (this.vectorConfig.backend !== "dshvec") {
      identity.push(
        this.vectorConfig.backend,
        new URL(this.vectorConfig.qdrantUrl).origin,
        this.vectorConfig.qdrantCollectionPrefix,
      );
    }
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }

  /**
   * 索引**一个文件**。
   *
   * 两级增量跳过（force=false 时生效）：
   *   Level 1（零读盘 fast-path）：files 表的 mtime/size 未变，且 index_version 的
   *            配置前缀一致 → 直接 skipped，连文件内容都不读。
   *   Level 2（内容寻址）：mtime 变了但内容 sha256 未变（例如 git checkout / touch）
   *            → 只刷新 files.mtime_ms，零切块、零重嵌入。
   *
   * 安全与一致性：
   *   · 敏感内容 fail-closed：命中即 removeFile 并返回，绝不切块/embedding；
   *   · 远端 embedding 分批进行，超时/失败/取消都**不提交**，旧快照完整保留；
   *   · 提交前重新 stat，索引期间源文件被改过就放弃本次提交；
   *   · bigram 模式完全不发网络请求，denseVectors=null，由 FTS5 BM25 承担检索。
   */
  async indexFile(filePath, relPath, rootDir, {
    force = false,
    deadline = Infinity,
    concurrency = DEFAULT_CONCURRENCY,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    // 旧签名兼容参数：evict/skipUnchanged 在 v2 里由 replaceFileChunks 与
    // 两级跳过统一承担；保留形参避免旧调用方在解构时拿到 undefined 语义。
    evict = true,
    skipUnchanged = false,
  } = {}) {
    void evict;
    void skipUnchanged;
    const st = fs.statSync(filePath);
    if (st.size > maxFileBytes) return { chunks: 0, sensitive: [], tooBig: st.size };

    const fingerprint = this._configFingerprint();
    const existing = force ? null : this.storage.getFileRecord(filePath);

    // Level 1：mtime + size + 配置前缀 全部一致 → 连读盘都省掉。
    if (!force && existing
      && Math.abs(Number(existing.mtime_ms) - st.mtimeMs) < 1
      && Number(existing.size_bytes) === st.size
      && String(existing.index_version || "").startsWith(fingerprint + ":")) {
      return { chunks: 0, sensitive: [], skipped: true, fastPath: "mtime" };
    }

    const text = fs.readFileSync(filePath, "utf-8");
    const contentHash = createHash("sha256").update(text).digest("hex");
    const indexVersion = fingerprint + ":" + contentHash;

    // Level 2：内容没变（只是 mtime 变了）→ 只 touch 元数据，不重嵌入。
    if (!force && existing && String(existing.index_version || "") === indexVersion) {
      this.storage.touchFileMtime(filePath, st.mtimeMs, st.size);
      return { chunks: 0, sensitive: [], skipped: true, touchedOnly: true };
    }

    const hits = findSensitive(text);
    if (hits.length) {
      // fail-closed：先清掉这个文件的旧索引，再返回；绝不进入切块/embedding。
      this.storage.removeFile(filePath);
      return { chunks: 0, sensitive: hits.map((hit) => hit.name) };
    }

    const chunks = splitIntoChunks(text, {
      filePath,
      maxChars: CHUNK_MAX_CHARS,
      overlap: CHUNK_OVERLAP,
    });

    let denseVectors = null;
    if (this.embed.mode !== "bigram" && chunks.length > 0) {
      try {
        checkTaskCancellation();
        denseVectors = await this.embed.embedBatch(chunks.map((chunk) => chunkEmbeddingText(relPath, chunk)), {
          inputType: "db",
          deadline,
          batchSize: 16,
        });
      } catch (error) {
        if (Date.now() >= deadline) {
          return { chunks: 0, sensitive: [], deferred: true, rolledBack: chunks.length };
        }
        return {
          chunks: 0,
          sensitive: [],
          failed: String(error?.message || error).slice(0, 300),
          rolledBack: chunks.length,
        };
      }
      if (Date.now() >= deadline) {
        return { chunks: 0, sensitive: [], deferred: true, rolledBack: chunks.length };
      }
    }

    // 提交前复查：索引期间文件被改/被删，宁可本次不提交，也不能把旧内容
    // 标成"已索引"——否则它会永远被增量跳过。
    let after;
    try {
      after = fs.statSync(filePath);
    } catch {
      return { chunks: 0, sensitive: [], failed: "source file disappeared during indexing", rolledBack: chunks.length };
    }
    if (Math.abs(after.mtimeMs - st.mtimeMs) >= 1 || after.size !== st.size) {
      return { chunks: 0, sensitive: [], failed: "source file changed during indexing; retry", rolledBack: chunks.length };
    }

    this.storage.replaceFileChunks({
      absPath: filePath,
      relPath,
      rootDir,
      language: chunks[0]?.language ?? detectLanguage(filePath),
      mtimeMs: st.mtimeMs,
      sizeBytes: st.size,
      contentHash,
      indexVersion,
      indexedAt: new Date().toISOString(),
      embedSource: this.embed.mode ?? null,
      embedModel: this.embed.mode === "bigram" ? "bigram/1" : (this.embed.model ?? null),
    }, chunks, denseVectors);

    return { chunks: chunks.length, sensitive: [], embedded: denseVectors != null };
  }

  /**
   * 索引一个目录（有界、可续跑）。
   *
   * 整个循环包在 beginVectorBatch({ flushEvery: 200 }) 里：文件级 replaceFileChunks
   * 的向量写入只累积在 Rust 缓冲，结束时一次落盘。**删文件的清扫也必须在
   * endVectorBatch() 之前完成** —— 否则每删一个文件都会触发一次全量重写。
   */
  async indexWorkspace(rootDir, opts = {}) {
    rootDir = path.resolve(rootDir);
    const startedAt = Date.now();
    const budgetMs = Number.isFinite(Number(opts.budgetMs)) && Number(opts.budgetMs) > 0
      ? Math.max(1000, Number(opts.budgetMs))
      : DEFAULT_BUDGET_MS;
    const deadline = startedAt + budgetMs;
    const concurrency = Number.isFinite(Number(opts.concurrency)) && Number(opts.concurrency) > 0
      ? Math.max(1, Math.min(16, Number(opts.concurrency)))
      : DEFAULT_CONCURRENCY;
    const maxFileBytes = Number.isFinite(Number(opts.maxFileBytes)) && Number(opts.maxFileBytes) > 0
      ? Number(opts.maxFileBytes)
      : DEFAULT_MAX_FILE_BYTES;
    const force = opts.force === true;

    const files = [];
    const stack = [rootDir];
    while (stack.length) {
      checkTaskCancellation();
      const dir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (SKIP.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.(md|mdx|txt|json|yaml|yml|toml|cs|csproj|ts|tsx|js|jsx|mjs|cjs|py|rs|xaml|xml|html|vue|sql)$/i.test(entry.name)) files.push(full);
      }
    }
    files.sort(); // 定序：两次调用处理同一串文件，进度可预测、可核对

    let total = 0;
    let indexed = 0;
    let skipped = 0;
    let sensitiveSkipped = 0;
    let processed = 0;
    let deferred = 0;
    let stoppedBy = "done";
    let stoppedIn = null;
    let deleted = 0;
    let sweepMs = 0;
    const failedFiles = [];
    const sizeSkippedFiles = [];

    const loadStart = Date.now();
    this.storage.beginVectorBatch({ flushEvery: 200 });
    const loadMs = Date.now() - loadStart;
    let batchOpen = true;
    try {
      if (Date.now() >= deadline) {
        stoppedBy = "budget";
        stoppedIn = "load";
      } else {
        for (const file of files) {
          checkTaskCancellation();
          if (Date.now() >= deadline) {
            stoppedBy = "budget";
            stoppedIn = "files";
            break;
          }
          const rel = path.relative(rootDir, file);
          try {
            const result = await this.indexFile(file, rel, rootDir, {
              force,
              deadline,
              concurrency,
              maxFileBytes,
            });
            processed++;
            if (result.skipped) skipped++;
            else if (result.tooBig) sizeSkippedFiles.push({ file: rel, bytes: result.tooBig });
            else if (result.failed) failedFiles.push({ file: rel, error: result.failed });
            else if (result.sensitive.length) sensitiveSkipped++;
            else if (result.deferred) {
              deferred++;
              stoppedBy = "budget";
              break;
            } else {
              total += result.chunks;
              indexed++;
            }
          } catch (error) {
            processed++;
            failedFiles.push({ file: rel, error: String(error?.message || error).slice(0, 300) });
          }
        }
      }

      // 批内清扫：与索引共用同一个向量事务，最后只 flush 一次。
      const sweepStart = Date.now();
      const swept = this.storage.sweepMissingFiles((abs) => fs.existsSync(abs));
      deleted = swept.deletedFiles;
      sweepMs = Date.now() - sweepStart;
    } catch (error) {
      batchOpen = false;
      try { this.storage.abortVectorBatch(); } catch { /* 保留原始错误 */ }
      throw error;
    }
    if (batchOpen) {
      try {
        this.storage.endVectorBatch();
      } catch (error) {
        try { this.storage.abortVectorBatch(); } catch { /* 保留原始错误 */ }
        throw error;
      }
    }

    const remaining = Math.max(0, files.length - processed);
    const elapsedMs = Date.now() - startedAt;
    return {
      files: files.length,
      chunks: total,
      indexed,
      skipped,
      sensitiveSkipped,
      deleted,
      processedFiles: processed,
      remainingFiles: remaining,
      deferredFiles: deferred,
      failedFiles,
      sizeSkippedFiles,
      stoppedBy,
      stoppedIn,
      budgetMs,
      concurrency,
      loadMs,
      sweepMs,
      elapsedMs,
      nextStep: (stillWork => (stillWork
        ? "**本次没做完**（" + (stoppedBy === "budget" ? "到了时间预算 " + budgetMs + "ms" : "有中断")
          + (stoppedIn === "load" ? "，而且**预算是花在装载索引上的**（loadMs=" + loadMs + "）" : "")
          + "）：还剩 " + remaining
          + " 个文件。**再调一次 memory_index(同一个 path) 就能接着做** —— 内容、模型与切块版本均未变的文件会被跳过；"
          + "想一次多做一些可以传更大的 budgetMs（或设 DSH_MEMORY_INDEX_BUDGET_MS）。"
          + (stoppedIn === "load" ? "⚠ 本次预算在装载阶段用尽；同进程下次可复用缓存，冷启动时可调大 budgetMs 或拆小索引目录。" : "")
        : "本次已处理完全部文件。"))(remaining > 0 || deferred > 0 || failedFiles.length > 0),
    };
  }

  /** 检索权重：代码符号查询更信 BM25（精确 token），自然语言更信 dense。 */
  _searchWeights(query) {
    const code = looksLikeCodeQuery(query);
    return code
      ? { codeQuery: true, bm25Weight: 1.35, denseWeight: 1.0 }
      : { codeQuery: false, bm25Weight: 1.0, denseWeight: 1.15 };
  }

  /**
   * 混合检索（单一实现已下沉到 read-worker）：主进程只负责 embedding、
   * 语义降级与磁盘新鲜度校验，打分/融合/MMR 在 worker 里用 ranker.mjs 完成。
   *
   * @returns {{hits:Array, freshness:object, effectiveMode:string,
   *            requestedMode:string, fallbackReason:string|null, weights:object}}
   */
  async searchDetailed(query, k = 5, options = {}) {
    const settings = options || {};
    const domain = settings.domain ?? "all";
    if (!["all", "workspace", "memory"].includes(domain)) {
      throw new TypeError("domain must be 'all', 'workspace' or 'memory'");
    }
    const requestedMode = ["hybrid", "vector", "bm25"].includes(settings.mode) ? settings.mode : "hybrid";
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(k) || 5)));
    const emptyFreshness = { indexedSnapshot: true, staleFiles: [], deletedFiles: [], note: null };
    const queryText = String(query ?? "");
    if (!queryText.trim()) {
      return {
        hits: [],
        freshness: emptyFreshness,
        effectiveMode: requestedMode === "bm25" ? "bm25" : requestedMode,
        requestedMode,
        fallbackReason: "empty query",
        weights: this._searchWeights(queryText),
      };
    }

    let effectiveMode = requestedMode;
    let fallbackReason = null;
    let workspaceVector = null;
    let memoryVector = null;
    if (requestedMode !== "bm25" && findSensitive(queryText).length) {
      effectiveMode = "bm25";
      fallbackReason = "Sensitive query kept local";
    } else if (requestedMode !== "bm25") {
      const deadline = Date.now() + SEARCH_EMBED_TIMEOUT_MS;
      const tasks = [];
      if (domain !== "memory" && this.embed.mode !== "bigram") {
        tasks.push(this.embed.embed(queryText, { inputType: "query", deadline })
          .then((value) => { workspaceVector = value })
          .catch((error) => { fallbackReason ||= "workspace query embedding failed: " + String(error?.message || error) }));
      }
      if (domain !== "workspace" && settings.memoryClass !== "fact" && this.memoryEmbed.mode !== "bigram") {
        tasks.push(this.memoryEmbed.embed(queryText, { inputType: "query", deadline })
          .then((value) => { memoryVector = value })
          .catch((error) => { fallbackReason ||= "semantic memory query embedding failed: " + String(error?.message || error) }));
      }
      await Promise.all(tasks);
      if (!workspaceVector && !memoryVector) {
        effectiveMode = "bm25";
        fallbackReason ||= "no dense embedding provider is available; using BM25";
        if (requestedMode === "vector") throw new Error("vector search unavailable: " + fallbackReason);
      }
    }

    const weights = this._searchWeights(queryText);
    const payload = {
      action: "search",
      query: queryText,
      vector: memoryVector || workspaceVector,
      workspaceVector,
      memoryVector,
      limit,
      options: {
        domain,
        scope: settings.scope,
        kind: settings.kind,
        memoryClass: settings.memoryClass,
        pathPrefix: settings.pathPrefix,
        rootDir: settings.rootDir,
        language: settings.language,
        includeExpired: settings.includeExpired === true,
        effectiveMode,
        maxPerFile: settings.maxPerFile,
        mmrLambda: settings.mmrLambda,
        denseWeight: weights.denseWeight,
        bm25Weight: weights.bm25Weight,
      },
    };

    let result;
    try {
      result = (await this.readService().call(payload)).value;
    } catch (error) {
      // 维度不一致等 worker 侧 dense 失败：hybrid 仍可降级为 BM25，不把整次
      // 检索打崩；vector 模式则必须如实失败（用户明确只要向量结果）。
      if (requestedMode === "hybrid" && effectiveMode !== "bm25") {
        fallbackReason = "dense retrieval failed: " + String(error?.message || error);
        payload.vector = null;
        payload.workspaceVector = null;
        payload.memoryVector = null;
        payload.options.effectiveMode = "bm25";
        result = (await this.readService().call(payload)).value;
        effectiveMode = "bm25";
      } else {
        throw error;
      }
    }

    const rawHits = Array.isArray(result) ? result : (Array.isArray(result?.hits) ? result.hits : []);
    const hits = rawHits.map((hit) => this._finalizeHit(hit));
    const freshness = this._freshness(hits);
    return {
      hits,
      freshness,
      effectiveMode,
      requestedMode,
      fallbackReason: fallbackReason ?? result?.fallbackReason ?? null,
      weights,
    };
  }

  /** 读侧兜底脱敏 + 代理对安全截断长片段、保留原始长度，并把最终分同步进 scoreBreakdown。 */
  _finalizeHit(hit) {
    const meta = { ...(hit?.meta || {}) };
    const rawText = stripLoneSurrogates(redactSensitive(typeof meta.text === "string" ? meta.text : ""));
    const textLength = Number.isFinite(Number(meta.textLength)) ? Number(meta.textLength) : rawText.length;
    if (rawText.length > 800) {
      meta.text = truncateSafe(rawText, 800) + (hit?.sourceType === "memory"
        ? "…（记忆内容已截断）"
        : "…（片段已截断，需要全文请直接读该文件）");
      meta.truncated = true;
    } else {
      meta.text = rawText;
      meta.truncated = false;
    }
    meta.textLength = textLength;
    let safeMemory = hit?.memory;
    if (safeMemory && typeof safeMemory === "object") {
      safeMemory = {
        ...safeMemory,
        value: stripLoneSurrogates(redactSensitive(String(safeMemory.value ?? ""))),
        ...(typeof safeMemory.evidence === "string" ? { evidence: stripLoneSurrogates(redactSensitive(safeMemory.evidence)) } : {}),
        ...(typeof safeMemory.notApplicableWhen === "string" ? { notApplicableWhen: stripLoneSurrogates(redactSensitive(safeMemory.notApplicableWhen)) } : {}),
      };
    }
    const score = Number.isFinite(Number(hit?.score))
      ? Math.round(Number(hit.score) * 10000) / 10000
      : hit?.score;
    return {
      ...hit,
      ...(safeMemory ? { memory: safeMemory } : {}),
      score,
      meta,
      scoreBreakdown: { ...(hit?.scoreBreakdown || {}), final: score },
    };
  }

  /**
   * 索引新鲜度：命中文本来自索引快照，源文件可能已被修改/删除。
   * 拿 files.mtime_ms 与磁盘当前 mtime 比 —— 超过 1 秒即视为"索引后被动过"。
   */
  _freshness(hits) {
    const stale = [];
    const gone = [];
    for (const hit of hits) {
      if (hit?.sourceType !== "workspace") continue;
      const root = hit?.meta?.root;
      const file = hit?.meta?.file;
      if (!root || !file) continue;
      let stat;
      try {
        stat = fs.statSync(path.join(root, file));
      } catch {
        gone.push(file);
        continue;
      }
      if (Number.isFinite(Number(hit.meta.mtime)) && Math.abs(stat.mtimeMs - Number(hit.meta.mtime)) > 1000) {
        stale.push(file);
      }
    }
    const staleFiles = [...new Set(stale)];
    const deletedFiles = [...new Set(gone)];
    return {
      indexedSnapshot: true,
      staleFiles,
      deletedFiles,
      note: (staleFiles.length || deletedFiles.length)
        ? "⚠ 命中来自**索引快照**，但源文件已变化："
          + (staleFiles.length ? staleFiles.length + " 个文件**在索引之后被改过**（" + staleFiles.slice(0, 3).join("、") + (staleFiles.length > 3 ? " 等" : "") + "）" : "")
          + (staleFiles.length && deletedFiles.length ? "；" : "")
          + (deletedFiles.length ? deletedFiles.length + " 个文件**已不存在**" : "")
          + " —— **返回的片段可能是旧内容**，不要直接当成现状引用。下一步：对该目录重跑 memory_index 后重新检索。"
        : null,
    };
  }

  async search(query, k = 5, options = {}) {
    const { hits } = await this.searchDetailed(query, k, options);
    return hits;
  }

  /**
   * 校验并规范化 remember 元数据。
   *
   * value 与 reason 都做 fail-closed 敏感串拦截；value 可能是对象，按 JSON
   * 文本扫描（String(object) 会漏掉真实内容）。
   */
  rememberMetadata(value, {
    kind = "fact",
    memoryClass,
    reason = "",
    evidence = "",
    notApplicableWhen = "",
    ttlDays,
    validFrom,
    validTo,
    source,
    importance,
    confidence,
    tags,
    pinned = false,
    supersedes,
    dedupe,
    dedupeThreshold,
    anchorDates = true,
    now: explicitNow,
  } = {}) {
    const normalizedKind = String(kind || "fact");
    if (!MEMORY_KINDS.includes(normalizedKind)) {
      throw new Error("kind must be one of " + MEMORY_KINDS.join(", "));
    }
    const normalizedClass = memoryClass === undefined
      ? (normalizedKind === "convention" || normalizedKind === "procedural" || normalizedKind === "pitfall" ? "semantic" : "fact")
      : String(memoryClass);
    if (normalizedClass !== "fact" && normalizedClass !== "semantic") {
      throw new Error("memoryClass must be fact or semantic");
    }
    const reasonSan = sanitizeInvisibleUnicode(String(reason ?? ""));
    const reasonText = reasonSan.text;
    if ([...reasonText].length > 200) {
      throw new Error("reason must be a string of at most 200 characters");
    }
    const rawEvidenceText = typeof evidence === "string" ? evidence : memoryValueText(evidence ?? "");
    const evidenceSan = sanitizeInvisibleUnicode(rawEvidenceText);
    const evidenceText = evidenceSan.text;
    if ([...evidenceText].length > 1000) {
      throw new Error("evidence must be a string of at most 1000 characters");
    }
    const notApplicableSan = sanitizeInvisibleUnicode(notApplicableWhen == null ? "" : String(notApplicableWhen).trim());
    const notApplicableText = notApplicableSan.text;
    if ([...notApplicableText].length > 300) {
      throw new Error("notApplicableWhen must be a string of at most 300 characters");
    }
    if (ttlDays !== undefined && (typeof ttlDays !== "number" || !Number.isFinite(ttlDays) || ttlDays < 0)) {
      throw new Error("ttlDays must be a non-negative, finite expiry interval");
    }
    const now = Number.isFinite(Number(explicitNow)) ? Number(explicitNow) : Date.now();
    const parsedValidFromMs = parseTemporalPoint(validFrom, { label: "validFrom", bound: "start" });
    const validFromMs = parsedValidFromMs ?? now;
    const validToMs = parseTemporalPoint(validTo, { label: "validTo", bound: "end" });
    if (validToMs !== null && validToMs <= validFromMs) {
      throw new Error("validTo must be greater than validFrom");
    }

    let rawScannedValue;
    try {
      rawScannedValue = memoryValueText(value);
    } catch {
      rawScannedValue = String(value ?? "");
    }
    // P0（Operation Pale Fire 防护）：先剥离隐藏 Unicode 标签/零宽/双向控制符再做敏感凭据扫描，
    // 既清除走私指令，又彻底封死用零宽字符拆分 token（如 sk-\u200b...）绕过敏感串过滤的手法。
    const valueSan = sanitizeInvisibleUnicode(rawScannedValue);
    const scannedValue = valueSan.text;
    const totalUnicodeStripped =
      valueSan.strippedCount + reasonSan.strippedCount + evidenceSan.strippedCount + notApplicableSan.strippedCount;
    const unicodeCategories = [...new Set([
      ...valueSan.categories,
      ...reasonSan.categories,
      ...evidenceSan.categories,
      ...notApplicableSan.categories,
    ])];
    const hits = [
      ...findSensitive(scannedValue),
      ...findSensitive(reasonText),
      ...findSensitive(evidenceText),
      ...findSensitive(notApplicableText),
    ];
    if (hits.length) {
      const names = [...new Set(hits.map((hit) => hit.name))].join(", ");
      throw new Error("value/reason contains sensitive content (" + names + ") — rewrite without tokens/keys and retry");
    }

    const rawDays = ttlDays === undefined ? (normalizedKind === "debug" ? 14 : 0) : ttlDays;
    // Graphiti #2366 护栏：拦截模型把项目排期/交付截止日（如 "by the end of Q3"、"周五前完成"）误当作记忆自毁倒计时 ttlDays
    const deadlineGuard = guardSoftDeadlineTtl({
      text: scannedValue,
      reason: reasonText,
      kind: normalizedKind,
      ttlDays: rawDays,
      explicitValidToMs: validToMs,
    });
    const days = deadlineGuard.ttlDays;
    const expiresAtMs = days === 0 ? null : now + days * 86400000;
    if (expiresAtMs !== null && expiresAtMs > 8640000000000000) {
      throw new Error("ttlDays must be a non-negative, finite expiry interval");
    }

    const importanceValue = importance === undefined
      ? DEFAULT_IMPORTANCE[normalizedKind]
      : Number(importance);
    if (!Number.isFinite(importanceValue) || importanceValue < 0 || importanceValue > 1) {
      throw new Error("importance must be a number between 0 and 1");
    }
    const confidenceValue = confidence === undefined ? 0.8 : Number(confidence);
    if (!Number.isFinite(confidenceValue) || confidenceValue < 0 || confidenceValue > 1) {
      throw new Error("confidence must be a number between 0 and 1");
    }

    const dedupeEnabled = dedupe !== undefined
      ? Boolean(dedupe)
      : envOr("DSH_MEMORY_AUTO_DEDUPE") === "1";
    const resolvedDedupeThreshold = Number.isFinite(Number(dedupeThreshold))
      ? Math.min(1, Math.max(0.5, Number(dedupeThreshold)))
      : 0.92;

    return {
      kind: normalizedKind,
      memoryClass: normalizedClass,
      reason: stripLoneSurrogates(reasonText),
      evidence: evidenceText ? stripLoneSurrogates(evidenceText) : null,
      notApplicableWhen: notApplicableText ? stripLoneSurrogates(notApplicableText) : null,
      tags: normalizeTags(tags),
      importance: importanceValue,
      confidence: confidenceValue,
      pinned: pinned === true,
      supersedesId: supersedes ? String(supersedes) : null,
      source: source || buildProducer({ runtime: "memory" }),
      expiresAt: isoOrNull(expiresAtMs),
      expiresAtMs,
      validFrom: isoOrNull(validFromMs),
      validFromMs,
      validTo: isoOrNull(validToMs),
      validToMs,
      temporalGuardNote: deadlineGuard.note,
      unicodeSanitized: totalUnicodeStripped > 0
        ? { strippedCount: totalUnicodeStripped, categories: unicodeCategories }
        : null,
      ttlDays: days,
      dedupe: dedupeEnabled,
      dedupeThreshold: resolvedDedupeThreshold,
      anchorDates: anchorDates !== false,
      nowMs: now,
    };
  }

  _prepareValueText(value, metadata) {
    if (typeof value === "string") {
      const clean = stripInvisibleUnicode(value);
      return metadata?.anchorDates === false
        ? clean
        : anchorRelativeDates(clean, { now: metadata?.nowMs ?? Date.now(), enabled: true });
    }
    return stripInvisibleUnicode(memoryValueText(value));
  }

  /** 同步保存：没有远端向量，冲突检测只靠 BM25 + 词法（仍然可用）。 */
  _saveNow(key, value, scope, metadata, denseVector) {
    const valueText = this._prepareValueText(value, metadata);
    if (metadata.dedupe) {
      const target = findDedupeTarget(this.storage, {
        scope,
        key,
        kind: metadata.kind,
        valueText,
        threshold: metadata.dedupeThreshold,
        now: metadata.nowMs,
      });
      if (target) {
        const reinforced = this.storage.reinforceMemory(target.memory.id, {
          incomingKey: key,
          similarity: target.similarity,
          tags: metadata.tags,
          importance: metadata.importance,
          confidence: metadata.confidence,
          pinned: metadata.pinned,
          evidence: metadata.evidence,
          notApplicableWhen: metadata.notApplicableWhen,
          now: metadata.nowMs,
        });
        if (reinforced) {
          return {
            ...decorateMemory(reinforced),
            deduped: true,
            mergedIntoId: reinforced.id,
            mergedIntoKey: reinforced.key,
            mergeSimilarity: target.similarity,
            potentialConflicts: [],
            supersededIds: [],
          };
        }
      }
    }
    const conflicts = detectMemoryConflicts(this.storage, {
      scope,
      key,
      value: valueText,
      reason: metadata.reason,
      denseVector,
    });
    const saved = this.storage.saveMemory({
      scope,
      key,
      value: valueText,
      kind: metadata.kind,
      memoryClass: metadata.memoryClass,
      reason: metadata.reason,
      evidence: metadata.evidence,
      notApplicableWhen: metadata.notApplicableWhen,
      tags: metadata.tags,
      importance: metadata.importance,
      confidence: metadata.confidence,
      pinned: metadata.pinned,
      expiresAt: metadata.expiresAtMs,
      validFrom: metadata.validFromMs,
      validTo: metadata.validToMs,
      source: metadata.source,
      supersedesId: metadata.supersedesId,
      denseVector,
      now: metadata.nowMs,
    });
    return {
      ...decorateMemory(saved, metadata.nowMs),
      deduped: false,
      ...(metadata.temporalGuardNote ? { temporalGuardNote: metadata.temporalGuardNote } : {}),
      ...(metadata.unicodeSanitized ? { unicodeSanitized: metadata.unicodeSanitized } : {}),
      potentialConflicts: conflicts,
      supersededIds: Array.isArray(saved.supersededIds) ? saved.supersededIds : [],
    };
  }

  _validateContractMetadata(key, scope, rawTags) {
    assertCleanIdentifier(key, "memory key");
    assertCleanIdentifier(scope, "memory scope");
    const parsedTags = normalizeTags(rawTags);
    for (const tag of parsedTags) assertCleanIdentifier(tag, "memory tag");
    if ([key, scope, ...parsedTags].some((text) => findSensitive(text).length)) {
      throw new Error("Sensitive memory metadata");
    }
  }

  remember(key, value, scope = "global", options = {}) {
    this._validateContractMetadata(key, scope, options.tags);
    const metadata = this.rememberMetadata(value, options);
    return this._saveNow(key, value, scope, metadata, null);
  }

  /** 事实和语义文本都先写入 SQLite；语义向量由会话结束后的队列处理。 */
  async rememberAsync(key, value, scope = "global", options = {}) {
    this._validateContractMetadata(key, scope, options.tags);
    const metadata = this.rememberMetadata(value, options);
    const preparedValue = this._prepareValueText(value, metadata);
    return (await this.writeService().call({
      action: "save",
      key,
      value: preparedValue,
      scope,
      metadata,
      denseVector: null,
    })).value;
  }

  async processPendingSemanticEmbeddingsAsync({ limit = 50, budgetMs = 30000 } = {}) {
    const boundedBudget = Math.max(1000, Math.min(300000, Number(budgetMs) || 30000));
    const deadline = Date.now() + boundedBudget;
    const queued = (await this.readService().call({
      action: "pendingSemanticEmbeddings",
      limit,
    })).value;
    if (this.memoryEmbed.mode === "bigram") {
      return { processed: 0, failed: 0, pending: (await this.statusAsync()).pendingSemanticEmbeddings, deferred: true, reason: "remote_embedding_not_explicitly_enabled" };
    }

    let processed = 0;
    let failed = 0;
    const failures = [];
    for (const item of queued) {
      if (Date.now() >= deadline) break;
      const embedText = item.value;
      try {
        const sensitive = findSensitive(embedText);
        if (sensitive.length) {
          await this.writeService().call({
            action: "failSemanticEmbedding",
            id: item.id,
            error: "semantic memory contains sensitive content and was not sent",
            blocked: true,
          });
          failed++;
          continue;
        }
        const denseVector = await this.memoryEmbed.embed(embedText, { inputType: "db", deadline });
        const result = await this.writeService().call({ action: "completeSemanticEmbedding", id: item.id, denseVector });
        if (result.value) processed++;
      } catch (error) {
        const current = await this.recallAsync(item.key, item.scope, { touch: false }).catch(() => null);
        if (current?.id === item.id && current.hasVector === true) {
          processed++;
          continue;
        }
        failed++;
        failures.push({ key: item.key, error: String(error?.message || error).slice(0, 180) });
        try {
          await this.writeService().call({
            action: "failSemanticEmbedding",
            id: item.id,
            error: String(error?.message || error).slice(0, 300),
          });
        } catch { /* the pending row remains available for a later retry */ }
      }
    }
    const remaining = (await this.statusAsync()).pendingSemanticEmbeddings;
    return { processed, failed, pending: remaining, deferred: false, failures: failures.slice(0, 5) };
  }

  /**
   * 将完整无损记录旁路落盘到 dataDir/expanded/，避免超长证据或代码分块直接灌入对话打爆 Prefix Cache。
   */
  _materializeToFile(record) {
    if (!record) return null;
    const expandedDir = path.join(this.dataDir, "expanded");
    fs.mkdirSync(expandedDir, { recursive: true });
    const rawId = String(record.id || record.key || "item");
    const safeStem = rawId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48);
    const digest = createHash("sha256").update(rawId).digest("hex").slice(0, 12);
    const outPath = path.join(expandedDir, `${safeStem}-${digest}.md`);
    let content;
    if (record.sourceType === "workspace") {
      const range = Number.isFinite(Number(record.startLine))
        ? `L${record.startLine}${Number.isFinite(Number(record.endLine)) ? "-L" + record.endLine : ""}`
        : "";
      content = [
        `# Workspace Chunk: ${record.relPath || record.absPath} ${range}`.trim(),
        `- chunkId: ${record.id}`,
        record.symbolName ? `- symbol: ${record.symbolName} (${record.symbolKind || "symbol"})` : null,
        record.headingPath ? `- section: ${record.headingPath}` : null,
        record.rootDir ? `- root: ${record.rootDir}` : null,
        "",
        stripLoneSurrogates(redactSensitive(String(record.text ?? ""))),
      ].filter((line) => line !== null).join("\n");
    } else {
      content = [
        `# Memory: ${record.scope || "global"}/${record.key || record.id}`,
        `- id: ${record.id}`,
        `- kind: ${record.kind || "fact"} (${record.memoryClass || "fact"})`,
        record.reason ? `- reason: ${stripLoneSurrogates(redactSensitive(String(record.reason)))}` : null,
        record.notApplicableWhen ? `- notApplicableWhen: ${stripLoneSurrogates(redactSensitive(String(record.notApplicableWhen)))}` : null,
        record.evidence ? `- evidence: ${stripLoneSurrogates(redactSensitive(typeof record.evidence === "string" ? record.evidence : JSON.stringify(record.evidence)))}` : null,
        record.expiresAt ? `- expiresAt: ${record.expiresAt}` : null,
        "",
        stripLoneSurrogates(redactSensitive(String(record.value ?? ""))),
      ].filter((line) => line !== null).join("\n");
      if (Array.isArray(record.history) && record.history.length) {
        content += "\n\n## Supersede History\n" + record.history.map((h) =>
          `- [${h.updatedAt ? new Date(Number(h.updatedAt)).toISOString() : "?"}] ${stripLoneSurrogates(redactSensitive(String(h.value ?? "")))}`
        ).join("\n");
      }
    }
    fs.writeFileSync(outPath, content, "utf8");
    const fullText = String(record.sourceType === "workspace" ? (record.text ?? "") : (record.value ?? ""));
    return {
      ...record,
      filePath: outPath,
      writtenBytes: Buffer.byteLength(content, "utf8"),
      totalChars: fullText.length,
    };
  }

  recall(key, scope = "global", {
    id = null,
    includeHistory = false,
    touch = true,
    toFile = false,
    section = null,
    lines = null,
    maxTokens = null,
  } = {}) {
    const targetId = typeof id === "string" && id.trim() ? id.trim() : null;
    const record = executeRecallWithSlice(this.storage, {
      key,
      targetId,
      scope,
      includeHistory,
      touch,
      section,
      lines,
      maxTokens,
    });
    if (!record) return null;
    return toFile ? this._materializeToFile(record) : record;
  }

  async recallAsync(key, scope = "global", options = {}) {
    const value = (await this.readService().call({
      action: "recall",
      key: key ?? null,
      targetId: typeof options.id === "string" && options.id.trim() ? options.id.trim() : null,
      scope,
      includeHistory: options.includeHistory === true,
      touch: options.touch !== false,
      section: options.section ?? null,
      lines: options.lines ?? null,
      maxTokens: options.maxTokens ?? null,
    })).value;
    if (!value) return null;
    return options.toFile === true ? this._materializeToFile(value) : value;
  }

  listMemories(opts = {}) {
    return this.storage.listMemories(opts).map((memory) => decorateMemory(memory));
  }

  async listMemoriesAsync(opts = {}) {
    return (await this.readService().call({ action: "list", options: opts })).value;
  }

  /** 旧版 `memories(scope)` 兼容：返回该 scope 的全部记忆（含历史/过期）。 */
  memories(scope) {
    return this.listMemories({ scope, status: null, includeExpired: true, limit: 1000 });
  }

  assembleContext(opts = {}) {
    return assembleWorkingMemory(this.storage, opts);
  }

  async assembleContextAsync(opts = {}) {
    const query = String(opts.query ?? "");
    let denseVector = null;
    if (query.trim() && !findSensitive(query).length && this.memoryEmbed.mode !== "bigram") {
      try {
        const vector = await this.memoryEmbed.embed(query, {
          inputType: "query",
          deadline: Date.now() + SEARCH_EMBED_TIMEOUT_MS,
        });
        if (Array.isArray(vector)) denseVector = vector;
      } catch {
        denseVector = null; // 降级为 BM25 相关性
      }
    }
    return (await this.readService().call({
      action: "context",
      options: { ...opts, query, denseVector },
    })).value;
  }

  consolidate(opts = {}) {
    return consolidateMemories(this.storage, opts);
  }

  async consolidateAsync(opts = {}) {
    return (await this.writeService().call({
      action: "consolidate",
      scope: opts.scope,
      dryRun: opts.dryRun !== false,
      pruneExpiredDays: opts.pruneExpiredDays,
      duplicateThreshold: opts.duplicateThreshold,
    })).value;
  }

  /**
   * 导出人类可读的 Markdown 记忆原件（吸收灵枢 1.0「SQLite 索引 + Markdown 可审阅原件」双轨优势）：
   * 支持按 scope 导出活跃或含归档/取代历史链的完整手册，输出前统一做读侧脱敏与孤立代理清洗。
   */
  _renderExportMarkdown(rows, { scope = null, includeArchived = false } = {}) {
    const generatedAt = new Date().toISOString();
    const kindOrder = ["pitfall", "convention", "decision", "procedural", "fact", "debug"];
    const kindRank = (k) => {
      const idx = kindOrder.indexOf(String(k || "fact"));
      return idx >= 0 ? idx : 99;
    };
    const sorted = [...rows].sort((a, b) => (
      String(a.scope || "global").localeCompare(String(b.scope || "global"))
      || kindRank(a.kind) - kindRank(b.kind)
      || (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)
      || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
    ));

    const lines = [
      `# dsh-memory 长期记忆导出手册`,
      ``,
      `- **project**: \`${stripLoneSurrogates(String(this.project || "default"))}\``,
      `- **scope**: \`${stripLoneSurrogates(String(scope || "all"))}\``,
      `- **includeArchived**: \`${Boolean(includeArchived)}\``,
      `- **count**: ${sorted.length}`,
      `- **generatedAt**: ${generatedAt}`,
      ``,
    ];

    if (sorted.length === 0) {
      lines.push(`_当前过滤条件下暂无记忆记录。_`, ``);
      return lines.join("\n");
    }

    let currentScope = null;
    for (const row of sorted) {
      const rowScope = String(row.scope || "global");
      if (rowScope !== currentScope) {
        currentScope = rowScope;
        lines.push(`## Scope: \`${stripLoneSurrogates(currentScope)}\``, ``);
      }
      const badge = row.kind === "pitfall" ? "⛔ pitfall (避坑/已证伪)" : String(row.kind || "fact");
      const pinTag = row.pinned ? " · 📌 pinned" : "";
      const statusTag = row.status && row.status !== "active" ? ` · [${row.status}]` : "";
      lines.push(`### [${badge}] ${stripLoneSurrogates(String(row.key || row.id))}${pinTag}${statusTag}`);
      lines.push(`- **id**: \`${row.id}\` | **class**: \`${row.memoryClass || "fact"}\` | **importance**: ${row.importance} | **confidence**: ${row.confidence}`);
      lines.push(`- **updatedAt**: ${row.updatedAt ? new Date(Number(row.updatedAt)).toISOString() : "unknown"}${row.validFrom ? " | **validFrom**: " + row.validFrom : ""}${row.validTo ? " | **validTo**: " + row.validTo : ""}${row.expiresAt ? " | **expiresAt**: " + row.expiresAt : ""}`);
      if (Array.isArray(row.tags) && row.tags.length) {
        lines.push(`- **tags**: ${row.tags.map((t) => "`" + stripLoneSurrogates(t) + "`").join(", ")}`);
      }
      if (row.reason) {
        lines.push(`- **reason**: ${stripLoneSurrogates(redactSensitive(String(row.reason)))}`);
      }
      if (row.notApplicableWhen) {
        lines.push(`- **不适用条件 (notApplicableWhen)**: ${stripLoneSurrogates(redactSensitive(String(row.notApplicableWhen)))}`);
      }
      if (row.evidence) {
        const ev = typeof row.evidence === "string" ? row.evidence : JSON.stringify(row.evidence);
        lines.push(`- **evidence**: ${stripLoneSurrogates(redactSensitive(ev))}`);
      }
      lines.push(``, stripLoneSurrogates(redactSensitive(String(row.value ?? ""))), ``);
      if (Array.isArray(row.history) && row.history.length > 0) {
        lines.push(`#### 取代历史链 (${row.history.length})`);
        for (const h of row.history) {
          const ts = h.updatedAt ? new Date(Number(h.updatedAt)).toISOString() : "?";
          lines.push(`- **[${ts}] (${h.status || "superseded"})**: ${stripLoneSurrogates(redactSensitive(String(h.value ?? "").replace(/\s+/g, " ").trim()))}`);
        }
        lines.push(``);
      }
    }
    return lines.join("\n");
  }

  _writeExportFile(markdown, { scope = null, outPath = null } = {}) {
    const safeScope = String(scope || "all").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48) || "all";
    const targetPath = outPath
      ? path.resolve(String(outPath))
      : path.join(this.dataDir, "exports", `memories-${safeScope}.md`);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, markdown, "utf8");
    return {
      filePath: targetPath,
      writtenBytes: Buffer.byteLength(markdown, "utf8"),
    };
  }

  exportMarkdown({
    scope = undefined,
    includeArchived = false,
    includeHistory = true,
    writeFile = true,
    outPath = null,
    limit = 500,
  } = {}) {
    const baseRows = this.storage.listMemories({
      scope: scope || undefined,
      status: includeArchived ? null : "active",
      includeExpired: includeArchived,
      limit,
    });
    const enriched = baseRows.map((row) => {
      if (!includeHistory || !row.supersedesId) return decorateMemory(row);
      const full = this.storage.getMemoryById(row.id, { touch: false, includeHistory: true });
      return decorateMemory(full || row);
    });
    const markdown = this._renderExportMarkdown(enriched, { scope: scope || null, includeArchived });
    const fileMeta = writeFile === false ? { filePath: null, writtenBytes: 0 } : this._writeExportFile(markdown, { scope, outPath });
    return {
      scope: scope || "all",
      count: enriched.length,
      ...fileMeta,
      markdown,
    };
  }

  async exportMarkdownAsync(opts = {}) {
    const {
      scope = undefined,
      includeArchived = false,
      includeHistory = true,
      writeFile = true,
      outPath = null,
      limit = 500,
    } = opts;
    const rows = (await this.readService().call({
      action: "exportRows",
      options: {
        scope: scope || undefined,
        includeArchived: Boolean(includeArchived),
        includeHistory: includeHistory !== false,
        limit,
      },
    })).value;
    const markdown = this._renderExportMarkdown(rows, { scope: scope || null, includeArchived });
    const fileMeta = writeFile === false ? { filePath: null, writtenBytes: 0 } : this._writeExportFile(markdown, { scope, outPath });
    return {
      scope: scope || "all",
      count: rows.length,
      ...fileMeta,
      markdown,
    };
  }

  forget(key, scope = "global", { hard = false } = {}) {
    return this.storage.forgetMemory(key, scope, { hard });
  }

  async forgetAsync(key, scope = "global", options = {}) {
    return (await this.writeService().call({
      action: "forget",
      key,
      scope,
      hard: options.hard === true,
    })).value;
  }

  writeService() {
    if (!this.writeProcess) {
      this.writeProcess = createProcessService(new URL("./write-process.mjs", import.meta.url), {
        args: [
          this.dataDir,
          this.project,
          this.quantized ? "1" : "0",
          JSON.stringify({
            vectorBackend: this.vectorConfig.backend,
            qdrantUrl: this.vectorConfig.qdrantUrl,
            qdrantApiKey: this.vectorConfig.qdrantApiKey,
            qdrantCollectionPrefix: this.vectorConfig.qdrantCollectionPrefix,
            qdrantTimeoutMs: this.vectorConfig.qdrantTimeoutMs,
          }),
        ],
      });
    }
    return this.writeProcess;
  }

  async indexWorkspaceAsync(root, options = {}) {
    if (!this.indexProcess) {
      this.indexProcess = createProcessService(new URL("./index-process.mjs", import.meta.url));
    }
    const budgetMs = Math.max(1000, Math.min(3600000, Number(options.budgetMs) || DEFAULT_BUDGET_MS));
    const config = {
      dataDir: this.dataDir,
      project: this.project,
      apiKey: this.embed.apiKey,
      cacheDir: this.embed.cacheDir,
      provider: this.embed.mode,
      mode: this.embed.mode,
      model: this.embed.model,
      baseURL: this.embed.baseURL,
      dimensions: this.embed.dimensions ?? null,
      providerKind: this.embed.providerKind ?? this.embed.mode,
      isLocalEndpoint: this.embed.isLocalEndpoint === true,
      quantized: this.quantized,
      vectorBackend: this.vectorConfig.backend,
      qdrantUrl: this.vectorConfig.qdrantUrl,
      qdrantApiKey: this.vectorConfig.qdrantApiKey,
      qdrantCollectionPrefix: this.vectorConfig.qdrantCollectionPrefix,
      qdrantTimeoutMs: this.vectorConfig.qdrantTimeoutMs,
    };
    const callOptions = { budgetMs, concurrency: options.concurrency, maxFileBytes: options.maxFileBytes, force: options.force === true };
    return (await this.indexProcess.call({ config, path: root, options: callOptions }, { deadlineMs: budgetMs + 60000 })).value;
  }

  readService() {
    if (!this.readWorker) {
      this.readWorker = createWorkerService(new URL("./read-worker.mjs", import.meta.url), {
        workerData: {
          dataDir: this.dataDir,
          project: this.project,
          quantized: this.quantized,
          vectorBackend: this.vectorConfig.backend,
          qdrantUrl: this.vectorConfig.qdrantUrl,
          qdrantApiKey: this.vectorConfig.qdrantApiKey,
          qdrantCollectionPrefix: this.vectorConfig.qdrantCollectionPrefix,
          qdrantTimeoutMs: this.vectorConfig.qdrantTimeoutMs,
        },
      });
    }
    return this.readWorker;
  }

  closeReadWorker() {
    this.readWorker?.close();
    this.readWorker = null;
  }

  /** 毫秒级汇总（同步版，直接读本进程的 SQLite/向量 store）。 */
  status() {
    const stats = this.storage.stats(this.project);
    return this._decorateStatus(stats, null);
  }

  async statusAsync() {
    const { value, timing } = await this.readService().call({ action: "status" });
    return this._decorateStatus(value, timing);
  }

  _decorateStatus(stats, timing) {
    const pendingCount = Number(stats?.pendingSemanticEmbeddings) || 0;
    // 纯本地模式保留队列但暂缓向量化，状态字段需要区分“暂缓”与“待处理”。
    const semanticLocalOnly = this.memoryEmbed.mode === "bigram";
    return {
      chunks: Number(stats?.chunks) || 0,
      kvEntries: Number(stats?.kvEntries) || 0,
      byKind: normalizeByKind(stats?.byKind),
      byMemoryClass: stats?.byMemoryClass || { fact: 0, semantic: 0 },
      pendingSemanticEmbeddings: pendingCount,
      semanticVectorState: semanticLocalOnly ? "deferred_local" : (pendingCount > 0 ? "queued" : "ready"),
      activePendingSemanticEmbeddings: semanticLocalOnly ? 0 : pendingCount,
      semanticVectorNote: semanticLocalOnly
        ? "local FTS5 retrieval is active; " + pendingCount + " semantic record(s) are preserved in the opt-in queue (set DSH_MEMORY_SEMANTIC_EMBED_PROVIDER to ollama, minimax or openai-compatible to build vectors)."
        : (pendingCount > 0
          ? pendingCount + " semantic record(s) queued for memory_vectorize_pending (" + this.memoryEmbed.label + ")."
          : "all active semantic records are vectorized (" + this.memoryEmbed.label + ")."),
      failedSemanticEmbeddings: Number(stats?.failedSemanticEmbeddings) || 0,
      blockedSemanticEmbeddings: Number(stats?.blockedSemanticEmbeddings) || 0,
      expired: Number(stats?.expired) || 0,
      files: Number(stats?.files) || 0,
      byStatus: stats?.byStatus || {},
      storageEngine: this.vectorConfig.backend === "qdrant" ? "sqlite-fts5+qdrant" : "sqlite-fts5+dshvec",
      vectorBackend: this.vectorConfig.backend,
      vectorEndpoint: this._vectorEndpoint(),
      vectorStats: stats?.vectorStats ?? null,
      memoryVectorStats: stats?.memoryVectorStats ?? null,
      dbBytes: Number(stats?.dbBytes) || 0,
      ...this.embeddingStatus(),
      project: this.project,
      dataDir: this.dataDir,
      ...(timing ? { timing } : {}),
    };
  }

  _vectorEndpoint() {
    if (this.vectorConfig.backend !== "qdrant") return "local";
    const parsed = new URL(this.vectorConfig.qdrantUrl);
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    return (isLocal ? "local (" : "remote (") + parsed.origin + ")";
  }

  /** 工作区索引和语义记忆使用独立 embedding 后端，避免把文件代码默认发往远端。 */
  embeddingStatus() {
    const endpointOf = (provider) => {
      if (provider.mode === "bigram") return "local";
      if (provider.isLocalEndpoint === true) return "local (" + new URL(provider.baseURL).origin + ")";
      return "remote (" + new URL(provider.baseURL).origin + ")";
    };
    const workspaceEndpoint = endpointOf(this.embed);
    const memoryEndpoint = endpointOf(this.memoryEmbed);
    const hasRemote = workspaceEndpoint.startsWith("remote") || memoryEndpoint.startsWith("remote");
    // 纯 bigram 保持旧值 local；本机向量服务明确展示回环来源，避免被误读成远端。
    const embedEndpoint = hasRemote
      ? "remote (workspace=" + workspaceEndpoint + "; semantic=" + memoryEndpoint + ")"
      : (workspaceEndpoint === "local" && memoryEndpoint === "local"
        ? "local"
        : "local (workspace=" + workspaceEndpoint + "; semantic=" + memoryEndpoint + ")");
    return {
      embed: "workspace=" + this.embed.label + "; semantic=" + this.memoryEmbed.label,
      embedEndpoint,
      workspaceEmbedEndpoint: workspaceEndpoint,
      memoryEmbedEndpoint: memoryEndpoint,
      note: "workspace chunks use " + workspaceEndpoint + "; semantic memory and memory-search queries use " + memoryEndpoint + ".",
    };
  }

  close() {
    this.closeReadWorker();
    this.writeProcess?.close();
    this.writeProcess = null;
    this.indexProcess?.close();
    this.indexProcess = null;
    this.storage.close();
  }
}
