// Embedding provider：OpenAI 兼容 / MiniMax embo-01 / 本地 bigram 三级选择。
//
// 这里的两个关键点：
// 1. 非对称检索：MiniMax 的 `type` 与磁盘缓存都必须区分 `db`（索引入库）和
//    `query`（查询），两组向量绝不能串用。
// 2. 批量与去重：索引时按 batchSize 合批；`embed()` 用 single-flight 合并
//    同文本并发请求，避免重复打远端 API。所有远程请求都有超时上界。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
import { envOr } from "../../../lib/env-fallback.mjs";

const DEFAULT_MINIMAX_BASE = "https://api.minimax.chat/v1";
const DEFAULT_OPENAI_BASE = "https://api.openai.com/v1";
const DEFAULT_OPENAI_MODEL = "text-embedding-3-small";
const MAX_BATCH_SIZE = 32;
const DEFAULT_TIMEOUT_MS = 20_000;

/** 读取 ~/.dsh/.credentials.yaml 中的大写键值；文件不存在或格式异常时返回空对象。 */
function readCreds() {
  try {
    // DSH_HOME 走 envOr：Windows 长活宿主无需重启也能读到后来设置的用户级变量。
    const home = envOr("DSH_HOME") || path.join(os.homedir(), ".dsh");
    const file = path.join(home, ".credentials.yaml");
    if (!fs.existsSync(file)) return {};
    const out = {};
    for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z_]+):\s*(.+?)\s*$/);
      if (match) out[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
    }
    return out;
  } catch {
    return {};
  }
}

function isVector(value) {
  return Array.isArray(value) && value.length > 0 && value.every((number) => Number.isFinite(number));
}

/** 字符 bigram 稀疏向量：中文友好、零依赖、可比较相似度。 */
function bigramVector(text) {
  const source = String(text ?? "").toLowerCase();
  const map = new Map();
  for (let i = 0; i < source.length - 1; i++) {
    const gram = source.slice(i, i + 2);
    map.set(gram, (map.get(gram) || 0) + 1);
  }
  let norm = 0;
  for (const value of map.values()) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return { sparse: map, norm, dim: 0, kind: "bigram" };
}

function timeoutLimit() {
  const configured = Number(envOr("DSH_MEMORY_EMBED_TIMEOUT_MS")) || DEFAULT_TIMEOUT_MS;
  return Math.max(100, configured);
}

/** 判断 embedding 端点是否指向本机回环地址；解析失败按非回环处理。 */
export function isLoopbackEndpoint(rawUrl) {
  try {
    const host = new URL(String(rawUrl)).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function clampBatchSize(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 16;
  return Math.max(1, Math.min(MAX_BATCH_SIZE, Math.trunc(number)));
}

export class EmbedProvider {
  constructor({ cacheDir = null, apiKey = undefined, provider = undefined, baseURL = undefined, model = undefined, dimensions = undefined, envPrefix = "DSH_MEMORY_EMBED", isLocalEndpoint = undefined } = {}) {
    this.cacheDir = cacheDir;
    this.dimensions = dimensions ?? undefined;
    this._inflight = new Map();

    // 环境变量回退统一走 envOr，语义记忆使用独立前缀时不会误读工作区 provider。
    const requested = String(provider || envOr(envPrefix + "_PROVIDER") || "bigram").trim().toLowerCase();
    const wantsOllama = requested === "ollama";
    const wantsOpenAI = requested === "openai" || requested === "openai-compatible";
    const wantsMiniMax = requested === "minimax";
    const wantsLocal = requested === "bigram" || requested === "local";
    if (!wantsOllama && !wantsOpenAI && !wantsMiniMax && !wantsLocal) {
      throw new TypeError("DSH_MEMORY_EMBED_PROVIDER must be bigram, ollama, minimax or openai-compatible");
    }
    const explicitKey = apiKey !== undefined;
    const creds = explicitKey || wantsLocal ? {} : readCreds();
    const resolvedBase = baseURL || envOr(envPrefix + "_BASE_URL") || envOr("DSH_MEMORY_EMBED_BASE_URL");
    const resolvedModel = model || envOr(envPrefix + "_MODEL") || envOr("DSH_MEMORY_EMBED_MODEL");
    const resolvedOpenaiKey = explicitKey || wantsLocal
      ? null
      : (envOr(envPrefix + "_API_KEY") || envOr("DSH_MEMORY_EMBED_API_KEY") || envOr("OPENAI_API_KEY")
        || creds[envPrefix + "_API_KEY"] || creds.DSH_MEMORY_EMBED_API_KEY || creds.OPENAI_API_KEY || null);
    const resolvedMinimaxKey = explicitKey || wantsLocal
      ? null
      : (envOr("MINIMAX_CN_API_KEY") || creds.MINIMAX_CN_API_KEY || null);
    // 所有降级路径共用同一套本地 bigram 字段，保证 mode 与端点信息一致。
    const fallbackBigram = () => {
      this.mode = "bigram";
      this.providerKind = "bigram";
      this.apiKey = null;
      this.baseURL = baseURL ? String(baseURL).replace(/\/+$/, "") : null;
      this.model = model ? String(model) : null;
      this.isLocalEndpoint = true;
    };

    if (wantsLocal) {
      fallbackBigram();
    } else if (wantsOllama) {
      if (explicitKey && !apiKey) {
        // 显式 apiKey:null 表示强制本地，即使 provider=ollama 也降级 bigram。
        fallbackBigram();
      } else {
        this.mode = "openai";
        this.providerKind = "ollama";
        this.apiKey = explicitKey ? (apiKey || null) : resolvedOpenaiKey;
        this.baseURL = String(resolvedBase || "http://127.0.0.1:11434/v1").replace(/\/+$/, "");
        this.model = String(resolvedModel || "nomic-embed-text");
        this.isLocalEndpoint = isLocalEndpoint !== undefined ? Boolean(isLocalEndpoint) : isLoopbackEndpoint(this.baseURL);
      }
    } else if (wantsOpenAI) {
      const candidateBase = String(resolvedBase || DEFAULT_OPENAI_BASE).replace(/\/+$/, "");
      const openaiKey = explicitKey ? (apiKey || null) : resolvedOpenaiKey;
      if (openaiKey) {
        // 带显式 key 的 openai 保持远端标记，即使测试或代理指向本机回环地址。
        this.mode = "openai";
        this.providerKind = "openai";
        this.apiKey = openaiKey;
        this.baseURL = candidateBase;
        this.model = String(resolvedModel || DEFAULT_OPENAI_MODEL);
        this.isLocalEndpoint = isLocalEndpoint !== undefined ? Boolean(isLocalEndpoint) : false;
      } else if (!explicitKey && isLoopbackEndpoint(candidateBase)) {
        // 未传 apiKey 且端点在本机回环地址：按本机无密钥服务处理，不要求远端 key。
        this.mode = "openai";
        this.providerKind = "openai-local";
        this.apiKey = null;
        this.baseURL = candidateBase;
        this.model = String(resolvedModel || DEFAULT_OPENAI_MODEL);
        this.isLocalEndpoint = isLocalEndpoint !== undefined ? Boolean(isLocalEndpoint) : true;
      } else {
        fallbackBigram();
      }
    } else {
      // MiniMax 继续使用显式 key 或环境/凭据文件中的 key，缺少 key 时本地降级。
      const minimaxKey = explicitKey ? (apiKey || null) : resolvedMinimaxKey;
      if (minimaxKey) {
        this.mode = "minimax";
        this.providerKind = "minimax";
        this.apiKey = minimaxKey;
        this.baseURL = String(resolvedBase || DEFAULT_MINIMAX_BASE).replace(/\/+$/, "");
        this.model = String(resolvedModel || "embo-01");
        this.isLocalEndpoint = false;
      } else {
        fallbackBigram();
      }
    }
  }

  get label() {
    if (this.providerKind === "ollama") return `Ollama (${this.model})`;
    if (this.mode === "openai") return `OpenAI (${this.model})`;
    if (this.mode === "minimax") return "MiniMax embo-01";
    return "bigram（本地降级）";
  }

  _endpoint() {
    if (!this.baseURL) throw new Error("embedding baseURL is not configured");
    return /\/embeddings$/.test(this.baseURL) ? this.baseURL : this.baseURL + "/embeddings";
  }

  _assertDeadline(deadline) {
    if (Number.isFinite(deadline) && Date.now() >= deadline) throw new Error("embedding deadline exceeded");
  }

  /** 缓存键必须同时包含 inputType：db/query 向量语义不同，绝不能串用。 */
  _cacheKey(text, inputType) {
    if (!this.cacheDir) return null;
    return createHash("sha256")
      .update(JSON.stringify([this.baseURL, this.model, inputType, String(text)]))
      .digest("hex");
  }

  /** 旧版 JSON 小文件缓存路径（只读兼容迁移，不再新写小文件）。 */
  _legacyCachePath(key) {
    if (!this.cacheDir || !key) return null;
    return path.join(this.cacheDir, "emb-" + key + ".json");
  }

  _cacheDbPath() {
    if (!this.cacheDir) return null;
    return path.join(this.cacheDir, "embed-cache-v1.sqlite");
  }

  /**
   * 短生命周期 SQLite BLOB 缓存操作：用完即关，避免 Windows 下长持句柄导致
   * 测试清理或目录迁移出现 EBUSY；同时消除成千上万个 emb-*.json 小文件的 NTFS 元数据风暴。
   */
  _withCacheDb(action) {
    const dbPath = this._cacheDbPath();
    if (!dbPath) return null;
    let db = null;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      db = new DatabaseSync(dbPath);
      db.exec(
        "PRAGMA journal_mode=DELETE; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=1500; " +
        "CREATE TABLE IF NOT EXISTS embedding_cache(" +
        "  cache_key TEXT PRIMARY KEY," +
        "  dim INTEGER NOT NULL," +
        "  vector BLOB NOT NULL," +
        "  model TEXT," +
        "  updated_at INTEGER NOT NULL" +
        ");"
      );
      return action(db);
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  _encodeVectorBlob(vector) {
    const f32 = Float32Array.from(vector);
    return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
  }

  _decodeVectorBlob(blob, dim) {
    if (!blob || !Number.isInteger(dim) || dim <= 0) return null;
    const bytes = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
    if (bytes.byteLength !== dim * 4) return null;
    const aligned = new Uint8Array(bytes.byteLength);
    aligned.set(bytes);
    const f32 = new Float32Array(aligned.buffer);
    const out = Array.from(f32);
    return isVector(out) ? out : null;
  }

  _readCacheBatch(texts, inputType) {
    const found = new Map();
    if (!this.cacheDir || !texts.length) return found;
    const keyToText = new Map();
    for (const text of texts) {
      const key = this._cacheKey(text, inputType);
      if (key) keyToText.set(key, text);
    }
    const keys = [...keyToText.keys()];
    if (!keys.length) return found;

    const migrated = [];
    this._withCacheDb((db) => {
      for (let at = 0; at < keys.length; at += 400) {
        const slice = keys.slice(at, at + 400);
        const rows = db.prepare(
          "SELECT cache_key, dim, vector FROM embedding_cache WHERE cache_key IN (" + slice.map(() => "?").join(",") + ")"
        ).all(...slice);
        for (const row of rows) {
          const decoded = this._decodeVectorBlob(row.vector, Number(row.dim));
          const text = keyToText.get(row.cache_key);
          if (decoded && text !== undefined) found.set(text, decoded);
        }
      }
    });

    // 兼容旧版 emb-<sha256>.json：若命中则懒迁移进 SQLite 并删除旧小文件
    for (const [key, text] of keyToText.entries()) {
      if (found.has(text)) continue;
      const legacyFile = this._legacyCachePath(key);
      if (!legacyFile || !fs.existsSync(legacyFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(legacyFile, "utf-8"));
        if (isVector(parsed?.vector)) {
          found.set(text, parsed.vector);
          migrated.push({ key, vector: parsed.vector, legacyFile });
        }
      } catch {
        /* 损坏旧缓存按 miss 处理 */
      }
    }
    if (migrated.length) {
      this._writeCacheEntries(migrated.map((item) => ({ key: item.key, vector: item.vector })));
      for (const item of migrated) {
        try { fs.unlinkSync(item.legacyFile); } catch { /* best effort */ }
      }
    }
    return found;
  }

  _writeCacheEntries(entries) {
    if (!this.cacheDir || !entries.length) return;
    const now = Date.now();
    this._withCacheDb((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = db.prepare(
          "INSERT INTO embedding_cache(cache_key, dim, vector, model, updated_at) VALUES(?,?,?,?,?) " +
          "ON CONFLICT(cache_key) DO UPDATE SET dim=excluded.dim, vector=excluded.vector, model=excluded.model, updated_at=excluded.updated_at"
        );
        for (const entry of entries) {
          if (!entry?.key || !isVector(entry.vector)) continue;
          stmt.run(entry.key, entry.vector.length, this._encodeVectorBlob(entry.vector), this.model ?? null, now);
        }
        // 有界淘汰：超过 50,000 条时清理最旧的 5,000 条，防止无限膨胀
        const count = Number(db.prepare("SELECT COUNT(*) AS count FROM embedding_cache").get()?.count || 0);
        if (count > 50000) {
          db.prepare(
            "DELETE FROM embedding_cache WHERE cache_key IN (SELECT cache_key FROM embedding_cache ORDER BY updated_at ASC LIMIT 5000)"
          ).run();
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    });
  }

  _readCache(text, inputType) {
    return this._readCacheBatch([String(text ?? "")], inputType).get(String(text ?? "")) ?? null;
  }

  _writeCache(text, inputType, vector) {
    const key = this._cacheKey(text, inputType);
    if (!key || !isVector(vector)) return;
    this._writeCacheEntries([{ key, vector }]);
  }

  close() {
    this._inflight.clear();
  }

  /**
   * 远端批量请求（不查缓存、不做 single-flight）。
   * 超时定时器必须是 ref 的 setTimeout：否则进程空闲时 unref 定时器可能不触发，
   * 调用方会带着一个永远不会 settle 的 await 退出。错误响应体一律 cancel。
   */
  async _requestRemote(texts, { inputType, deadline }) {
    this._assertDeadline(deadline);
    const remaining = Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : Infinity;
    const timeoutMs = Math.max(1, Math.min(timeoutLimit(), remaining));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("embedding timeout")), timeoutMs);
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });

    const request = async () => {
      const isOpenAI = this.mode === "openai";
      const clipped = texts.map((text) => String(text ?? "").slice(0, 8000));
      const body = isOpenAI
        ? {
            model: this.model,
            input: clipped,
            ...(Number.isFinite(this.dimensions) && this.dimensions > 0 ? { dimensions: this.dimensions } : {}),
          }
        : {
            model: this.model,
            texts: clipped,
            type: inputType === "db" ? "db" : "query",
          };
      // 本机 ollama / 回环兼容服务没有 key 时只发 Content-Type，不带空 Authorization 头。
      const headers = this.apiKey
        ? { "Content-Type": "application/json", Authorization: "Bearer " + this.apiKey }
        : { "Content-Type": "application/json" };
      const res = await fetch(this._endpoint(), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.body) await res.body.cancel();
        throw Object.assign(new Error("embedding HTTP error"), { httpStatus: res.status });
      }
      const data = await res.json();
      let vectors;
      if (isOpenAI) {
        if (!Array.isArray(data?.data)) throw new Error("invalid OpenAI embedding response");
        vectors = [...data.data]
          .sort((a, b) => Number(a?.index) - Number(b?.index))
          .map((row) => row?.embedding);
      } else {
        if (!Array.isArray(data?.vectors)) throw new Error("invalid MiniMax embedding response");
        vectors = data.vectors;
      }
      if (vectors.length !== texts.length) throw new Error("embedding response length mismatch");
      for (const vector of vectors) {
        if (!isVector(vector)) throw new Error("invalid embedding vector");
      }
      return vectors;
    };

    try {
      return await Promise.race([request(), aborted]);
    } catch (error) {
      const timedOut = controller.signal.aborted;
      const status = Number.isInteger(error?.httpStatus) ? "HTTP " + error.httpStatus : null;
      const origin = new URL(this.baseURL).origin;
      // 本机服务与远端服务给出不同的排查建议：本地优先检查服务地址，远端保留超时/key 建议。
      if (this.isLocalEndpoint) {
        const why = timedOut
          ? "本地 embedding 服务请求超时 " + timeoutMs + "ms"
          : "本地 embedding 服务请求失败：" + (status || "网络或响应格式错误");
        throw new Error(why + "（" + origin + "）。" +
          "下一步：检查本机 embedding 服务地址与模型是否可用，或改回 bigram 本地检索。");
      }
      const why = timedOut
        ? "远程 embedding 超时 " + timeoutMs + "ms"
        : "远程 embedding 失败：" + (status || "网络或响应格式错误");
      throw new Error(why + "（" + origin + "）。" +
        "下一步：① 调大 DSH_MEMORY_EMBED_TIMEOUT_MS 后重试；" +
        "② 或移除 API key 走本地 bigram 降级（不外传、不需网络）。");
    } finally {
      clearTimeout(timer);
    }
  }

  /** 带磁盘缓存的远端单/多文本解析；embedBatch 与 embed 共用。 */
  async _embedRemote(texts, { inputType, deadline }) {
    const unique = [...new Set(texts.map((text) => String(text ?? "")))];
    const found = this._readCacheBatch(unique, inputType);
    const missing = unique.filter((text) => !found.has(text));
    for (let at = 0; at < missing.length; at += MAX_BATCH_SIZE) {
      this._assertDeadline(deadline);
      const batch = missing.slice(at, at + MAX_BATCH_SIZE);
      const vectors = await this._requestRemote(batch, { inputType, deadline });
      const toWrite = [];
      for (let i = 0; i < batch.length; i++) {
        found.set(batch[i], vectors[i]);
        const key = this._cacheKey(batch[i], inputType);
        if (key) toWrite.push({ key, vector: vectors[i] });
      }
      this._writeCacheEntries(toWrite);
    }
    return texts.map((text) => found.get(String(text ?? "")));
  }

  /**
   * 单条 embedding（旧签名完全兼容）。
   * 默认 `inputType = 'query'`；相同 [mode, baseURL, model, inputType, text]
   * 的并发调用复用同一个 Promise。若新调用的 deadline 更紧，则宁可另发一次，
   * 也不把一个可能超期的 Promise 强绑给调用方。
   */
  async embed(text, { inputType = "query", deadline = Infinity } = {}) {
    this._assertDeadline(deadline);
    const source = String(text ?? "");
    const key = JSON.stringify([this.mode, this.baseURL, this.model, inputType, source]);
    const existing = this._inflight.get(key);
    if (existing && existing.deadline <= deadline) return existing.promise;

    const entry = { deadline, promise: null };
    entry.promise = (async () => {
      if (this.mode === "bigram") return bigramVector(source);
      return (await this._embedRemote([source], { inputType, deadline }))[0];
    })();
    this._inflight.set(key, entry);
    entry.promise.finally(() => {
      if (this._inflight.get(key) === entry) this._inflight.delete(key);
    }).catch(() => { /* 由调用方的 await 处理，避免 finally 链产生未处理拒绝 */ });
    return entry.promise;
  }

  /**
   * 批量 embedding。远端模式先去重并查缓存，只对 miss 的文本按 batchSize 合批。
   * 返回数组与输入顺序、长度一一对应。
   */
  async embedBatch(texts, { inputType = "db", deadline = Infinity, batchSize = 16 } = {}) {
    const list = Array.isArray(texts) ? texts.map((text) => String(text ?? "")) : [];
    if (list.length === 0) return [];
    this._assertDeadline(deadline);
    if (this.mode === "bigram") return list.map((text) => bigramVector(text));

    const size = clampBatchSize(batchSize);
    const unique = [...new Set(list)];
    const found = this._readCacheBatch(unique, inputType);
    const missing = unique.filter((text) => !found.has(text));
    for (let at = 0; at < missing.length; at += size) {
      this._assertDeadline(deadline);
      const batch = missing.slice(at, at + size);
      const vectors = await this._requestRemote(batch, { inputType, deadline });
      const toWrite = [];
      for (let i = 0; i < batch.length; i++) {
        found.set(batch[i], vectors[i]);
        const key = this._cacheKey(batch[i], inputType);
        if (key) toWrite.push({ key, vector: vectors[i] });
      }
      this._writeCacheEntries(toWrite);
    }
    return list.map((text) => found.get(text));
  }
}

// 混合余弦：dense 向量用标准余弦；bigram 稀疏向量用内积/范数。
export function similarity(a, b) {
  if (a && a.kind === "bigram" && b && b.kind === "bigram") {
    let dot = 0;
    // sparse 在内存中是 Map，但经 JSONL 持久化读回后是普通对象——两种都要能吃。
    const am = a.sparse instanceof Map ? a.sparse : new Map(Object.entries(a.sparse || {}));
    const bm = b.sparse instanceof Map ? b.sparse : new Map(Object.entries(b.sparse || {}));
    for (const [gram, value] of am) {
      const weight = bm.get(gram);
      if (weight) dot += value * weight;
    }
    return dot / (a.norm * b.norm);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    const denominator = Math.sqrt(na) * Math.sqrt(nb);
    return denominator === 0 ? 0 : dot / denominator;
  }
  return 0;
}
