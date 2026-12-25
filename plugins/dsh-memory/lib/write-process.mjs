// 写进程：所有认知记忆的写入都收敛到这里（SQLite BEGIN IMMEDIATE 会阻塞，
// 放在子进程里不拖住宿主事件循环）。
//
// 这里只做三件事：save（含写时冲突检测）、forget（软/硬）、consolidate。
// 读路径在 read-worker.mjs，索引路径在 index-process.mjs。
import { MemoryStorageV2 } from "./storage-v2.mjs";
import { detectMemoryConflicts, findDedupeTarget, decorateMemory, consolidateMemories, memoryValueText } from "./memory.mjs";

const [dataDir, project = "default", quantized = "0", configJson = null] = process.argv.slice(2);
let vectorConfig = {};
if (configJson) {
  try {
    vectorConfig = JSON.parse(configJson) || {};
  } catch {
    vectorConfig = {};
  }
}
const storage = new MemoryStorageV2({
  dataDir,
  project,
  quantized: quantized === "1",
  vectorBackend: vectorConfig.vectorBackend,
  qdrantUrl: vectorConfig.qdrantUrl,
  qdrantApiKey: vectorConfig.qdrantApiKey,
  qdrantCollectionPrefix: vectorConfig.qdrantCollectionPrefix,
  qdrantTimeoutMs: vectorConfig.qdrantTimeoutMs,
});

function close() {
  try { storage.close(); } catch { /* 已关闭 */ }
}

process.on("disconnect", () => {
  close();
  process.exit(0);
});

process.on("message", async (message) => {
  // FILE_TRANSACTION_BUSY 的重试窗口：2 秒。只有"确定没写进去"（writesApplied=false）
  // 才重试，绝不对可能已提交的写入做盲目重放。
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      let value;
      if (message.action === "save") {
        const metadata = message.metadata || {};
        const scope = message.scope || "global";
        // 对象型 value 先按 JSON 文本归一化，供冲突检测与存储共用同一份内容。
        const valueText = memoryValueText(message.value);
        const nowMs = Number.isFinite(Number(metadata.nowMs)) ? Number(metadata.nowMs) : Date.now();
        let mergedResult = null;
        if (metadata.dedupe) {
          const target = findDedupeTarget(storage, {
            scope,
            key: message.key,
            kind: metadata.kind,
            valueText,
            threshold: metadata.dedupeThreshold,
            now: nowMs,
          });
          if (target) {
            const reinforced = storage.reinforceMemory(target.memory.id, {
              incomingKey: message.key,
              similarity: target.similarity,
              tags: metadata.tags,
              importance: metadata.importance,
              confidence: metadata.confidence,
              pinned: metadata.pinned,
              evidence: metadata.evidence,
              notApplicableWhen: metadata.notApplicableWhen,
              now: nowMs,
            });
            if (reinforced) {
              mergedResult = {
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
        if (mergedResult) {
          value = mergedResult;
        } else {
          const conflicts = detectMemoryConflicts(storage, {
            scope,
            key: message.key,
            value: valueText,
            reason: metadata.reason,
            denseVector: message.denseVector,
          });
          const saved = storage.saveMemory({
            scope,
            key: message.key,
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
            denseVector: message.denseVector,
            now: nowMs,
          });
          value = {
            ...decorateMemory(saved, nowMs),
            deduped: false,
            ...(metadata.temporalGuardNote ? { temporalGuardNote: metadata.temporalGuardNote } : {}),
            ...(metadata.unicodeSanitized ? { unicodeSanitized: metadata.unicodeSanitized } : {}),
            potentialConflicts: conflicts,
            supersededIds: Array.isArray(saved.supersededIds) ? saved.supersededIds : [],
          };
        }
      } else if (message.action === "forget") {
        value = storage.forgetMemory(message.key, message.scope || "global", {
          hard: message.hard === true,
        });
      } else if (message.action === "completeSemanticEmbedding") {
        value = storage.completeSemanticEmbedding(message.id, message.denseVector);
      } else if (message.action === "failSemanticEmbedding") {
        storage.failSemanticEmbedding(message.id, message.error, Date.now(), message.blocked === true);
        value = { recorded: true };
      } else if (message.action === "consolidate") {
        value = consolidateMemories(storage, {
          scope: message.scope,
          dryRun: message.dryRun !== false,
          pruneExpiredDays: message.pruneExpiredDays,
          duplicateThreshold: message.duplicateThreshold,
        });
      } else {
        throw new Error("Unknown memory write operation");
      }
      process.send?.({ _serviceRequestId: message._serviceRequestId, value });
      return;
    } catch (error) {
      if (error.code === "FILE_TRANSACTION_BUSY" && error.writesApplied === false && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }
      process.send?.({
        _serviceRequestId: message._serviceRequestId,
        error: {
          message: error.message,
          code: error.code,
          retryable: error.retryable,
          retryAfterMs: error.retryAfterMs,
          writesApplied: error.writesApplied,
          incomplete: error.incomplete,
        },
      });
      return;
    }
  }
});
