// 只读检索 worker：MemoryStorageV2（SQLite FTS5 + Rust CompactVectorStore）+ ranker.mjs。
//
// 为什么要独立 worker（而不是主线程直接查）：
//   · SQLite 的 FTS5 MATCH 与向量检索都是同步 CPU/IO 工作，放在主线程会阻塞
//     宿主的 agent 事件循环；
//   · worker 只做**读**（status / recall / search / list / context），写路径在
//     write-process.mjs，索引路径在 index-process.mjs，三者互不抢占。
//
// 打分口径与 memory.mjs 共用 ranker.mjs：RRF 融合 → 认知激活 → MMR。
import { parentPort, workerData } from "node:worker_threads";
import { MemoryStorageV2 } from "./storage-v2.mjs";
import { rrfFuse, cognitiveActivation, applyDiversityAndCap } from "./ranker.mjs";
import { assembleWorkingMemory, decorateMemory, isBusyError } from "./memory.mjs";

const storage = new MemoryStorageV2({
  dataDir: workerData.dataDir,
  project: workerData.project,
  quantized: workerData.quantized === true,
  vectorBackend: workerData.vectorBackend,
  qdrantUrl: workerData.qdrantUrl,
  qdrantApiKey: workerData.qdrantApiKey,
  qdrantCollectionPrefix: workerData.qdrantCollectionPrefix,
  qdrantTimeoutMs: workerData.qdrantTimeoutMs,
});

/** 空的 scoreBreakdown 骨架：工作区命中没有认知字段，统一给 null 保证形状稳定。 */
function breakdownOf(fused, score, mode) {
  return {
    final: score,
    rrf: +Number(fused.rrf || 0).toFixed(6),
    rrfNorm: +Number(fused.rrfNorm || 0).toFixed(6),
    denseRank: fused.denseRank ?? null,
    denseScore: fused.denseScore == null ? null : +Number(fused.denseScore).toFixed(6),
    bm25Rank: fused.bm25Rank ?? null,
    bm25Score: fused.bm25Score == null ? null : +Number(fused.bm25Score).toFixed(6),
    recency: null,
    reinforcement: null,
    importance: null,
    confidence: null,
    mmrSelected: false,
    mode,
  };
}

function idOrder(a, b) {
  return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
}

/**
 * 混合检索：dense + BM25 两路各自 RRF 融合，再按 sourceType 分别定分：
 *   · 工作区：hybrid/bm25 用 rrfNorm；vector 用正数余弦 denseScore。
 *   · 记忆：rrfNorm × (0.65 + 0.35·activation)，让"新/常用/高置信"的记忆上浮。
 * 两个来源的最终分都在 0..1.5，可以放在同一张表里排序；MMR 只作用于融合后的
 * 头部候选（避免对全部候选做 O(n²) 文本相似度）。
 */
function search(message) {
  const query = String(message.query ?? "");
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(message.limit) || 5)));
  const fallbackVector = message.vector;
  const workspaceVector = Object.hasOwn(message, "workspaceVector") ? message.workspaceVector : fallbackVector;
  const memoryVector = Object.hasOwn(message, "memoryVector") ? message.memoryVector : fallbackVector;
  const options = message.options || {};
  const mode = ["hybrid", "vector", "bm25"].includes(options.effectiveMode) ? options.effectiveMode : "bm25";
  const domain = ["all", "workspace", "memory"].includes(options.domain) ? options.domain : "all";
  const now = Date.now();
  const candidateLimit = Math.max(10, Math.min(200, limit * 6 || 30));
  const denseWeight = Number.isFinite(Number(options.denseWeight)) ? Number(options.denseWeight) : 1.0;
  const bm25Weight = Number.isFinite(Number(options.bm25Weight)) ? Number(options.bm25Weight) : 1.0;
  const maxPerFile = Number.isFinite(Number(options.maxPerFile)) ? Number(options.maxPerFile) : 2;
  const mmrLambda = Number.isFinite(Number(options.mmrLambda)) ? Number(options.mmrLambda) : 0.75;
  let fallbackReason = null;

  const denseWorkspaceEnabled = mode !== "bm25" && Boolean(workspaceVector);
  const denseMemoryEnabled = mode !== "bm25" && Boolean(memoryVector);
  const wantsWorkspace = domain !== "memory";
  const wantsMemory = domain !== "workspace";
  const memoryFilter = {
    scope: options.scope,
    kind: options.kind,
    memoryClass: options.memoryClass,
    status: "active",
    includeExpired: options.includeExpired === true,
  };

  // 混合模式下给 dense 候选设最低相似度底线：极低分（噪声）不应白拿 RRF 排名票。
  const minDenseScore = mode === "hybrid" ? 0.2 : 0;

  // ---- 工作区 -------------------------------------------------------------
  const workspaceHits = [];
  if (wantsWorkspace) {
    const allowedWorkspace = storage.listEligibleChunkIds({
      pathPrefix: options.pathPrefix,
      rootDir: options.rootDir,
      language: options.language,
    });
    let denseWorkspace = [];
    if (denseWorkspaceEnabled) {
      try {
        denseWorkspace = storage.searchWorkspaceVectors(workspaceVector, candidateLimit, { allowedIds: allowedWorkspace })
          .filter((hit) => Number(hit.score) > minDenseScore);
      } catch (error) {
        if (mode === "vector") throw error;
        fallbackReason = "dense workspace search failed: " + String(error?.message || error);
      }
    }
    const bm25Workspace = mode === "vector" || !query
      ? []
      : storage.searchChunksBm25(query, {
        limit: candidateLimit,
        pathPrefix: options.pathPrefix,
        rootDir: options.rootDir,
        language: options.language,
      });

    const fused = rrfFuse({
      denseHits: denseWorkspace,
      bm25Hits: bm25Workspace,
      denseWeight,
      bm25Weight,
    });
    const chunkMap = storage.getChunksByIds(fused.map((entry) => entry.id));
    const files = new Map();
    const fileRecord = (absPath) => {
      if (!files.has(absPath)) files.set(absPath, storage.getFileRecord(absPath));
      return files.get(absPath);
    };
    for (const entry of fused) {
      const chunk = chunkMap.get(entry.id);
      if (!chunk) continue;
      const file = fileRecord(chunk.abs_path);
      // vector 模式按"正数余弦"定分；其余模式按 RRF 归一化分。
      const score = mode === "vector"
        ? +Math.max(0, Number(entry.denseScore) || 0).toFixed(4)
        : +Number(entry.rrfNorm || 0).toFixed(4);
      workspaceHits.push({
        id: entry.id,
        score,
        sourceType: "workspace",
        scoreBreakdown: breakdownOf(entry, score, mode),
        meta: {
          root: chunk.root_dir,
          file: chunk.rel_path,
          chunkIndex: chunk.chunk_index,
          startLine: chunk.start_line,
          endLine: chunk.end_line,
          symbolName: chunk.symbol_name,
          symbolKind: chunk.symbol_kind,
          headingPath: chunk.heading_path,
          language: chunk.language,
          mtime: file?.mtime_ms ?? null,
          text: chunk.text,
          truncated: false,
          textLength: chunk.text_length,
          contentHash: chunk.content_hash,
          indexVersion: chunk.index_version,
          indexedAt: chunk.indexed_at,
          // source/model 是 v2 字段；version 保留旧字段名（旧调用方按 version 读）。
          embed: {
            source: chunk.embed_source,
            model: chunk.embed_model,
            version: chunk.embed_model,
          },
        },
      });
    }
  }

  // ---- 认知记忆 -----------------------------------------------------------
  const memoryHits = [];
  if (wantsMemory) {
    const allowedMemory = storage.listEligibleMemoryIds({
      scope: memoryFilter.scope,
      kind: memoryFilter.kind,
      memoryClass: memoryFilter.memoryClass,
      status: memoryFilter.status,
      includeExpired: memoryFilter.includeExpired,
    });
    let denseMemory = [];
    if (denseMemoryEnabled) {
      try {
        denseMemory = storage.searchMemoryVectors(memoryVector, candidateLimit, { allowedIds: allowedMemory })
          .filter((hit) => Number(hit.score) > minDenseScore);
      } catch (error) {
        if (mode === "vector") throw error;
        fallbackReason = "dense memory search failed: " + String(error?.message || error);
      }
    }
    const bm25Memory = mode === "vector" || !query
      ? []
      : storage.searchMemoriesBm25(query, { ...memoryFilter, limit: candidateLimit, now });

    const fused = rrfFuse({
      denseHits: denseMemory,
      bm25Hits: bm25Memory,
      denseWeight,
      bm25Weight,
    });
    const memories = storage.getMemoriesByIds(fused.map((entry) => entry.id));
    for (const entry of fused) {
      const memory = memories.get(entry.id);
      if (!memory || memory.status !== "active") continue;
      const activation = cognitiveActivation(memory, now);
      // 严格按 Phase 3 公式：rrfNorm × (0.65 + 0.35·activation)。
      const score = +(Number(entry.rrfNorm || 0) * (0.65 + 0.35 * activation.activation)).toFixed(4);
      const breakdown = breakdownOf(entry, score, mode);
      breakdown.recency = +activation.recency.toFixed(6);
      breakdown.reinforcement = +activation.reinforcement.toFixed(6);
      breakdown.importance = +activation.importanceFactor.toFixed(6);
      breakdown.confidence = +activation.confidenceFactor.toFixed(6);
      breakdown.activation = +activation.activation.toFixed(6);
      const text = String(memory.value ?? "");
      memoryHits.push({
        id: memory.id,
        score,
        sourceType: "memory",
        memory,
        scoreBreakdown: breakdown,
        meta: {
          root: null,
          file: "memory:" + memory.scope + "/" + memory.key,
          chunkIndex: 0,
          startLine: null,
          endLine: null,
          symbolName: null,
          symbolKind: null,
          headingPath: null,
          language: null,
          mtime: memory.updatedAt ?? null,
          text,
          truncated: false,
          textLength: text.length,
          contentHash: null,
          indexVersion: null,
          indexedAt: memory.updatedAt ? new Date(memory.updatedAt).toISOString() : null,
          embed: memory.hasVector ? "memory-vector" : null,
        },
      });
    }
  }

  const merged = [...workspaceHits, ...memoryHits]
    .sort((a, b) => b.score - a.score || idOrder(a, b));
  // MMR 只在头部候选上做：limit*5 已足够覆盖"多样性重排"能改变的名次。
  const pool = merged.slice(0, Math.max(limit * 5, 30));
  const selected = applyDiversityAndCap(pool, {
    k: limit,
    maxPerFile,
    mmrLambda,
    getGroupKey: (item) => item?.meta?.file ?? item?.id,
    getText: (item) => item?.meta?.text ?? "",
  });
  return { hits: selected, fallbackReason };
}

function recall(message) {
  const includeHistory = message.includeHistory === true;
  const touch = message.touch !== false;
  const id = typeof message.targetId === "string" && message.targetId.trim() ? message.targetId.trim() : null;
  if (id) {
    if (id.startsWith("file:")) {
      const chunk = storage.getChunkById(id);
      return chunk ? { sourceType: "workspace", ...chunk } : null;
    }
    let byId = null;
    try {
      byId = storage.getMemoryById(id, { touch, includeHistory });
    } catch (error) {
      if (touch && isBusyError(error)) {
        byId = storage.getMemoryById(id, { touch: false, includeHistory });
      } else {
        throw error;
      }
    }
    if (byId) return { sourceType: "memory", ...decorateMemory(byId) };
    const chunk = storage.getChunkById(id);
    if (chunk) return { sourceType: "workspace", ...chunk };
    return null;
  }
  if (!message.key) return null;
  let memory;
  try {
    memory = storage.getActiveMemory(message.key, message.scope, { touch, includeHistory });
  } catch (error) {
    // 写锁忙时读不能失败：放弃 touch 计数，重试一次纯读。
    if (touch && isBusyError(error)) {
      memory = storage.getActiveMemory(message.key, message.scope, { touch: false, includeHistory });
    } else {
      throw error;
    }
  }
  return decorateMemory(memory);
}

parentPort.on("message", async (message) => {
  try {
    let value;
    if (message.action === "status") {
      value = {
        ...storage.stats(workerData.project),
        project: workerData.project,
        dataDir: workerData.dataDir,
      };
    } else if (message.action === "recall") {
      value = recall(message);
    } else if (message.action === "search") {
      value = search(message);
    } else if (message.action === "list") {
      value = storage.listMemories(message.options || {}).map((memory) => decorateMemory(memory));
    } else if (message.action === "pendingSemanticEmbeddings") {
      value = storage.listPendingSemanticEmbeddings({ limit: message.limit });
    } else if (message.action === "context") {
      value = assembleWorkingMemory(storage, message.options || {});
    } else if (message.action === "exportRows") {
      const opts = message.options || {};
      const baseRows = storage.listMemories({
        scope: opts.scope,
        status: opts.includeArchived ? null : "active",
        includeExpired: Boolean(opts.includeArchived),
        limit: opts.limit || 500,
      });
      value = baseRows.map((row) => {
        if (opts.includeHistory === false || !row.supersedesId) return decorateMemory(row);
        const full = storage.getMemoryById(row.id, { touch: false, includeHistory: true });
        return decorateMemory(full || row);
      });
    } else {
      throw new Error("Unknown memory read operation");
    }
    parentPort.postMessage({ id: message.id, _workerRequestId: message._workerRequestId ?? message.id, value });
  } catch (error) {
    parentPort.postMessage({
      id: message.id,
      _workerRequestId: message._workerRequestId ?? message.id,
      error: { message: error.message, code: error.code, incomplete: true },
    });
  }
});
