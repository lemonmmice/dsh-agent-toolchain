// 可插拔向量后端工厂：默认保持本地 CompactVectorStore（dshvec），
// 通过显式参数或环境变量可切换到 Qdrant REST 后端。
import { CompactVectorStore } from "./store.mjs";
import { QdrantVectorStore } from "./qdrant-store.mjs";
import { envOr } from "../../../lib/env-fallback.mjs";

export const VECTOR_BACKENDS = Object.freeze(["dshvec", "qdrant"]);

/**
 * 解析向量后端配置：显式入参优先于环境变量，环境变量优先于默认值。
 * 后端名大小写不敏感，非法值立即抛 TypeError，避免运行到检索时才报错。
 */
export function resolveVectorBackendConfig(options = {}) {
  const rawBackend = options.vectorBackend
    ?? envOr("DSH_MEMORY_VECTOR_BACKEND", null)
    ?? "dshvec";
  const backend = String(rawBackend).trim().toLowerCase();
  if (!VECTOR_BACKENDS.includes(backend)) {
    throw new TypeError("DSH_MEMORY_VECTOR_BACKEND must be dshvec or qdrant");
  }
  const qdrantUrl = options.qdrantUrl
    ?? envOr("DSH_MEMORY_QDRANT_URL", null)
    ?? "http://127.0.0.1:6333";
  const qdrantApiKey = options.qdrantApiKey
    ?? envOr("DSH_MEMORY_QDRANT_API_KEY", null)
    ?? null;
  const qdrantCollectionPrefix = options.qdrantCollectionPrefix
    ?? envOr("DSH_MEMORY_QDRANT_COLLECTION_PREFIX", null)
    ?? "dsh_memory";
  const rawTimeout = options.qdrantTimeoutMs
    ?? envOr("DSH_MEMORY_QDRANT_TIMEOUT_MS", null)
    ?? 10000;
  const timeout = Number(rawTimeout);
  const qdrantTimeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 10000;
  return { backend, qdrantUrl, qdrantApiKey, qdrantCollectionPrefix, qdrantTimeoutMs };
}

/**
 * 按配置创建向量 store。
 * options 既包含后端配置，也包含 vectorsDir / namespace / quantized 等存储位置参数。
 */
export function createVectorStore(options = {}) {
  const config = resolveVectorBackendConfig(options);
  const namespace = options.namespace ?? options.project ?? "default";
  const quantized = Boolean(options.quantized);
  if (config.backend === "dshvec") {
    const store = new CompactVectorStore(options.vectorsDir ?? options.dir, namespace, { quantized });
    store.backend = "dshvec";
    return store;
  }
  return new QdrantVectorStore({
    url: config.qdrantUrl,
    apiKey: config.qdrantApiKey,
    collectionPrefix: config.qdrantCollectionPrefix,
    namespace,
    quantized,
    timeoutMs: config.qdrantTimeoutMs,
  });
}
