// Qdrant REST API v1 可选向量后端。
//
// 设计目标：与 Rust CompactVectorStore 保持相同的同步接口和输入校验语义，
// 让 MemoryStorageV2、read-worker、write-process、index-process 不必把整条
// 同步链路改成 async。真正的 HTTP 请求放在 qdrant-http-worker.mjs 中执行，
// 主线程通过 SharedArrayBuffer + MessageChannel 同步取回结果。
import { createHash } from "node:crypto";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

const F32_MAX = 3.4028234663852886e38;

// 打包脚本通过静态相对字符串扫描依赖；这里必须保留字面量路径。
const QDRANT_HTTP_WORKER_URL = new URL("./qdrant-http-worker.mjs", import.meta.url);

/** 判断向量是否为全零向量（-0 也视为 0）。 */
function isZeroValues(values) {
  for (const value of values) if (value !== 0) return false;
  return true;
}

/** 本地 L2 归一化；全零向量保持全 0，避免除零产生 NaN。 */
function normalizeValues(values, zero) {
  if (zero) return values.map(() => 0);
  let sum = 0;
  for (const value of values) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) return values.map(() => 0);
  return values.map((value) => value / norm);
}

/**
 * 校验单个向量：非数组、空向量、NaN/Infinity、超出 f32 上界都抛 TypeError。
 * 与 CompactVectorStore 保持同一口径，且返回归一化后的数组与 is_zero 标记。
 */
function validateVector(value, label) {
  if (!Array.isArray(value) && !(ArrayBuffer.isView(value) && typeof value.length === "number")) {
    throw new TypeError(`${label} vector must be an array of finite numbers`);
  }
  if (value.length === 0) {
    throw new TypeError(`${label} vector must not be empty`);
  }
  const values = new Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const number = value[i];
    if (typeof number !== "number" || !Number.isFinite(number) || Math.abs(number) > F32_MAX) {
      throw new TypeError(`${label} vector contains a non-finite or non-f32 value at index ${i}`);
    }
    values[i] = number;
  }
  const zero = isZeroValues(values);
  return { dim: values.length, values: normalizeValues(values, zero), zero };
}

/** 校验整批 items；同批维度不一致抛 RangeError，全部校验完成后才返回可写行。 */
function validateItems(items) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  const rows = [];
  let dim = 0;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (typeof item?.id !== "string") throw new TypeError("Memory item id must be a string");
    const vector = validateVector(item.vector, `Memory item ${JSON.stringify(item.id)}`);
    if (index === 0) dim = vector.dim;
    else if (vector.dim !== dim) {
      throw new RangeError(
        `Memory item ${JSON.stringify(item.id)} vector dimension ${vector.dim} does not match ${dim}`,
      );
    }
    rows.push({
      id: item.id,
      dim: vector.dim,
      vector: vector.values,
      isZero: vector.zero,
    });
  }
  return { rows, dim };
}

/** 从任意字符串 ID 提取标准文件分块前缀（到第一个 # 为止，包含 #）；无 # 返回 null。 */
function extractFilePrefix(rawId) {
  const id = String(rawId);
  const index = id.indexOf("#");
  return index === -1 ? null : id.slice(0, index + 1);
}

/**
 * 把任意字符串 ID 映射为确定性 UUID。
 *
 * 为什么需要映射：Qdrant 的 Point ID 只接受无符号整数或标准 UUID，
 * 而记忆/代码分块 ID 形如 "file:a.js#0" 或数据库生成的任意字符串。
 * 这里对字符串取 SHA-256 前 16 字节，并设置 version=5、RFC4122 variant 位，
 * 保证同一 ID 每次生成同一 UUID，原 ID 则保存在 payload.raw_id 中还原。
 */
export function pointUuid(rawId) {
  const digest = createHash("sha256").update(String(rawId)).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function qdrantError(label, response) {
  const detail = response?.data?.status?.error
    ?? response?.data?.error
    ?? response?.error
    ?? (typeof response?.data === "string" ? response.data : "");
  const status = response?.status ? ` (HTTP ${response.status})` : "";
  return new Error(`Qdrant ${label} failed${status}${detail ? `: ${detail}` : ""}`);
}

function collectionDim(result) {
  const params = result?.config?.params ?? {};
  const vectors = params.vectors ?? params.vectors_config ?? {};
  if (vectors && typeof vectors.size === "number") return Number(vectors.size) || 0;
  if (vectors && typeof vectors === "object") {
    for (const value of Object.values(vectors)) {
      if (value && typeof value.size === "number") return Number(value.size) || 0;
    }
  }
  return 0;
}

/** 两个已归一化（或原始）向量之间的余弦相似度，范围 [-1, 1]；零向量返回 0。 */
function cosineVectors(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  const score = dot / Math.sqrt(normA * normB);
  if (!Number.isFinite(score)) return 0;
  return Math.max(-1, Math.min(1, score));
}

export class QdrantVectorStore {
  constructor({
    url = "http://127.0.0.1:6333",
    apiKey = null,
    collectionPrefix = "dsh_memory",
    namespace = "default",
    quantized = false,
    timeoutMs = 10000,
  } = {}) {
    this.backend = "qdrant";
    this.namespace = namespace;
    this.quantized = Boolean(quantized);
    this.apiKey = apiKey;
    this.timeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : 10000;
    this.baseURL = String(url).replace(/\/+$/, "");
    let parsedUrl;
    try {
      parsedUrl = new URL(this.baseURL);
    } catch {
      throw new TypeError(`Invalid Qdrant URL: ${url}`);
    }
    this.origin = parsedUrl.origin;
    const sanitizedNamespace = String(namespace).replace(/[^A-Za-z0-9_-]/g, "_");
    this.collection = `${collectionPrefix}_${sanitizedNamespace}`;
    this._worker = null;
    this._dim = 0;
    this._batch = false;
    this._queue = [];
    this._pending = 0;
    this._flushEvery = 200;
    this._batchDim = 0;
  }

  _ensureWorker() {
    if (this._worker) return this._worker;
    const worker = new Worker(QDRANT_HTTP_WORKER_URL, {
      execArgv: process.execArgv.filter((argument, index, values) =>
        !argument.startsWith("--input-type=") && argument !== "--input-type" && values[index - 1] !== "--input-type"),
    });
    // 不让空闲的 HTTP worker 阻止宿主进程退出；close() 时显式 terminate。
    worker.unref();
    worker.on("error", () => {
      if (this._worker === worker) this._worker = null;
    });
    worker.on("exit", () => {
      if (this._worker === worker) this._worker = null;
    });
    this._worker = worker;
    return worker;
  }

  _discardWorker(worker) {
    if (this._worker === worker) this._worker = null;
    try {
      worker.terminate().catch(() => {});
    } catch {
      /* worker 已退出 */
    }
  }

  _headers() {
    const headers = { "content-type": "application/json" };
    if (this.apiKey) headers["api-key"] = String(this.apiKey);
    return headers;
  }

  /**
   * 同步桥接：把请求发给 worker_threads 里的 HTTP 执行器，
   * 主线程用 Atomics.wait 等待 SharedArrayBuffer 标志位，再通过 MessagePort 取回结果。
   */
  _request(method, path, body) {
    const worker = this._ensureWorker();
    const sab = new SharedArrayBuffer(4);
    const signal = new Int32Array(sab);
    const { port1, port2 } = new MessageChannel();
    const payload = {
      sab,
      port: port2,
      method,
      url: this.baseURL + path,
      headers: this._headers(),
      body: body === undefined || body === null ? null : JSON.stringify(body),
      timeoutMs: this.timeoutMs,
    };
    try {
      worker.postMessage(payload, [port2]);
    } catch (error) {
      port1.close();
      throw error;
    }
    const wait = Atomics.wait(signal, 0, 0, this.timeoutMs + 2000);
    if (wait === "timed-out") {
      port1.close();
      this._discardWorker(worker);
      throw new Error(`Qdrant request timed out: ${method} ${path}`);
    }
    const received = receiveMessageOnPort(port1);
    port1.close();
    if (!received?.message) {
      this._discardWorker(worker);
      throw new Error(`Qdrant worker returned no response: ${method} ${path}`);
    }
    return received.message;
  }

  _collectionPath(suffix = "") {
    return `/collections/${encodeURIComponent(this.collection)}${suffix}`;
  }

  /** GET 集合信息；集合不存在（404）返回 null，供空集合读兼容使用。 */
  _collectionInfo() {
    const response = this._request("GET", this._collectionPath());
    if (response.status === 404) return null;
    if (!response.ok) throw qdrantError("collection lookup", response);
    const result = response.data?.result ?? {};
    const dim = collectionDim(result);
    const hasCount = result && (Object.hasOwn(result, "points_count") || Object.hasOwn(result, "pointsCount"));
    const rawCount = result?.points_count ?? result?.pointsCount;
    const pointsCount = hasCount && Number.isFinite(Number(rawCount)) ? Number(rawCount) : null;
    if (dim > 0) this._dim = dim;
    return { result, dim, pointsCount };
  }

  /** 懒初始化集合：不存在时创建集合与 raw_id/file_prefix 的 keyword Payload 索引。 */
  _ensureCollection(dim) {
    if (!Number.isInteger(dim) || dim <= 0) throw new RangeError("vector dimension must be positive");
    if (this._dim > 0 && this._dim !== dim) {
      throw new RangeError(`vector dimension ${dim} does not match collection dimension ${this._dim}`);
    }
    const info = this._collectionInfo();
    if (info) {
      if (info.dim > 0 && info.dim !== dim) {
        throw new RangeError(`vector dimension ${dim} does not match collection dimension ${info.dim}`);
      }
      if (info.dim > 0) this._dim = info.dim;
      else this._dim = dim;
      return info;
    }
    const body = {
      vectors: { size: dim, distance: "Cosine" },
      ...(this.quantized
        ? { quantization_config: { scalar: { type: "int8", quantile: 0.99, always_ram: true } } }
        : {}),
    };
    const created = this._request("PUT", this._collectionPath(), body);
    if (!created.ok) throw qdrantError("collection creation", created);
    for (const field_name of ["raw_id", "file_prefix"]) {
      const indexed = this._request("PUT", this._collectionPath("/index"), {
        field_name,
        field_schema: "keyword",
      });
      if (!indexed.ok) throw qdrantError("payload index creation", indexed);
    }
    this._dim = dim;
    return { result: null, dim, pointsCount: 0 };
  }

  _pointRows(rows) {
    return rows.map((row) => ({
      id: pointUuid(row.id),
      vector: row.vector,
      payload: {
        raw_id: row.id,
        file_prefix: extractFilePrefix(row.id),
        is_zero: row.isZero,
      },
    }));
  }

  _upsertRows(rows) {
    if (!rows.length) return 0;
    const response = this._request("PUT", this._collectionPath("/points?wait=true"), {
      points: this._pointRows(rows),
    });
    if (!response.ok) throw qdrantError("point upsert", response);
    return rows.length;
  }

  _deletePoints(pointIds) {
    if (!pointIds.length) return;
    const response = this._request("POST", this._collectionPath("/points/delete?wait=true"), {
      points: pointIds,
    });
    if (response.status === 404) return;
    if (!response.ok) throw qdrantError("point delete", response);
  }

  _deleteByFilter(filter) {
    const response = this._request("POST", this._collectionPath("/points/delete?wait=true"), { filter });
    if (response.status === 404) return;
    if (!response.ok) throw qdrantError("point delete", response);
  }

  /** 分页 scroll 全部匹配点；with_payload=true、with_vector=false，404 视为空集合。 */
  _scrollAll(filter = null) {
    const points = [];
    let offset = null;
    for (let guard = 0; guard < 100000; guard++) {
      const body = { limit: 256, with_payload: true, with_vector: false };
      if (filter) body.filter = filter;
      if (offset != null) body.offset = offset;
      const response = this._request("POST", this._collectionPath("/points/scroll"), body);
      if (response.status === 404) return [];
      if (!response.ok) throw qdrantError("point scroll", response);
      const result = response.data?.result ?? {};
      const batch = Array.isArray(result.points) ? result.points : [];
      points.push(...batch);
      const next = result.next_page_offset;
      if (next == null || batch.length === 0) break;
      offset = next;
    }
    return points;
  }

  _countWithFilter(filter) {
    const body = { exact: true };
    if (filter) body.filter = filter;
    const response = this._request("POST", this._collectionPath("/points/count"), body);
    if (response.status === 404) return 0;
    if (!response.ok) throw qdrantError("point count", response);
    const count = Number(response.data?.result?.count);
    return Number.isFinite(count) ? count : 0;
  }

  /** 标准文件分块前缀：非空、以 # 结尾且只含一个 #，可直接走 file_prefix Payload 过滤。 */
  _isFileChunkPrefix(prefix) {
    return typeof prefix === "string"
      && prefix.length > 0
      && prefix.endsWith("#")
      && prefix.indexOf("#") === prefix.length - 1;
  }

  _removeIdsNow(ids) {
    const info = this._collectionInfo();
    if (!info) return 0;
    const filter = { must: [{ key: "raw_id", match: { any: ids } }] };
    const removed = this._countWithFilter(filter);
    this._deletePoints(ids.map(pointUuid));
    return removed;
  }

  _removePrefixNow(prefix) {
    if (this._isFileChunkPrefix(prefix)) {
      const filter = { must: [{ key: "file_prefix", match: { value: prefix } }] };
      const removed = this._countWithFilter(filter);
      // 标准文件前缀直接按 file_prefix Payload 过滤删除，不需要先 scroll 出全部点。
      this._deleteByFilter(filter);
      return removed;
    }
    const points = this._scrollAll(null);
    const rawIds = [];
    for (const point of points) {
      const rawId = point?.payload?.raw_id;
      if (typeof rawId === "string" && rawId.startsWith(prefix)) rawIds.push(rawId);
    }
    if (!rawIds.length) return 0;
    this._deletePoints(rawIds.map(pointUuid));
    return rawIds.length;
  }

  _clearNow() {
    const response = this._request("DELETE", this._collectionPath());
    if (response.status !== 404 && !response.ok) throw qdrantError("collection delete", response);
    this._dim = 0;
    this._batchDim = 0;
  }

  _assertDimAllowed(dim) {
    if (this._dim > 0 && this._dim !== dim) {
      throw new RangeError(`vector dimension ${dim} does not match collection dimension ${this._dim}`);
    }
    if (this._batch && this._batchDim > 0 && this._batchDim !== dim) {
      throw new RangeError(`vector dimension ${dim} does not match batched dimension ${this._batchDim}`);
    }
  }

  beginBatch({ flushEvery = 200 } = {}) {
    if (this._batch) return;
    this._batch = true;
    this._pending = 0;
    this._flushEvery = Math.max(1, Number(flushEvery) || 200);
    this._queue = [];
    this._batchDim = 0;
  }

  /**
   * 把批缓冲按顺序重放到 Qdrant。
   * 在发送任何写请求之前先校验整批维度与集合现有维度，
   * 这样维度不一致时不会出现远端状态被部分改写。
   */
  flushBatch() {
    if (!this._batch) return null;
    if (!this._queue.length) {
      this._pending = 0;
      return null;
    }
    const ops = this._queue.slice();
    let dim = 0;
    for (const op of ops) {
      if (op.type !== "upsert" && op.type !== "replacePrefix") continue;
      for (const row of op.rows) {
        if (!dim) dim = row.dim;
        else if (row.dim !== dim) {
          throw new RangeError(`vector dimension ${row.dim} does not match ${dim}`);
        }
      }
    }
    const firstNonClear = ops.findIndex((op) => op.type !== "clear");
    const clearBeforeWrite = firstNonClear >= 0 && ops.slice(0, firstNonClear).some((op) => op.type === "clear");
    if (dim > 0 && !clearBeforeWrite) this._ensureCollection(dim);

    for (const op of ops) {
      if (op.type === "upsert") {
        if (this._dim === 0) this._ensureCollection(op.rows[0]?.dim || dim);
        this._upsertRows(op.rows);
      } else if (op.type === "replacePrefix") {
        if (op.rows.length && this._dim === 0) this._ensureCollection(op.rows[0].dim);
        this._removePrefixNow(op.prefix);
        if (op.rows.length) this._upsertRows(op.rows);
      } else if (op.type === "removeIds") {
        this._removeIdsNow(op.ids);
      } else if (op.type === "removePrefix") {
        this._removePrefixNow(op.prefix);
      } else if (op.type === "clear") {
        this._clearNow();
      }
    }
    this._queue = [];
    this._pending = 0;
    this._batchDim = 0;
    return null;
  }

  endBatch() {
    if (!this._batch) return null;
    const result = this.flushBatch();
    this._batch = false;
    return result;
  }

  abortBatch() {
    this._batch = false;
    this._queue = [];
    this._pending = 0;
    this._batchDim = 0;
  }

  upsertBatch(items) {
    const { rows, dim } = validateItems(items);
    if (rows.length === 0) return 0;
    this._assertDimAllowed(dim);
    if (this._batch) {
      this._queue.push({ type: "upsert", rows });
      this._batchDim = this._batchDim || dim;
      this._pending += rows.length;
      if (this._pending >= this._flushEvery) this.flushBatch();
      return rows.length;
    }
    this._ensureCollection(dim);
    this._upsertRows(rows);
    return rows.length;
  }

  replacePrefix(prefix, items) {
    if (typeof prefix !== "string") throw new TypeError("prefix must be a string");
    const { rows, dim } = validateItems(items);
    for (const row of rows) {
      if (!row.id.startsWith(prefix)) {
        throw new Error(`replacement id ${JSON.stringify(row.id)} does not start with prefix ${JSON.stringify(prefix)}`);
      }
    }
    if (rows.length) this._assertDimAllowed(dim);
    if (this._batch) {
      this._queue.push({ type: "replacePrefix", prefix, rows });
      if (rows.length) this._batchDim = this._batchDim || dim;
      this._pending += Math.max(rows.length, 1);
      if (this._pending >= this._flushEvery) this.flushBatch();
      return rows.length;
    }
    // 校验全部通过后才删除旧前缀并写入新数据，避免校验失败时破坏已有数据。
    if (rows.length) this._ensureCollection(dim);
    this._removePrefixNow(prefix);
    if (rows.length) this._upsertRows(rows);
    return rows.length;
  }

  removeIds(ids) {
    if (!Array.isArray(ids)) throw new TypeError("ids must be an array");
    for (const id of ids) if (typeof id !== "string") throw new TypeError("Memory id must be a string");
    if (ids.length === 0) return 0;
    if (this._batch) {
      this._queue.push({ type: "removeIds", ids: ids.slice() });
      this._pending += ids.length;
      if (this._pending >= this._flushEvery) this.flushBatch();
      return ids.length;
    }
    return this._removeIdsNow(ids);
  }

  removePrefix(prefix) {
    if (typeof prefix !== "string") throw new TypeError("prefix must be a string");
    if (this._batch) {
      this._queue.push({ type: "removePrefix", prefix });
      this._pending += 1;
      if (this._pending >= this._flushEvery) this.flushBatch();
      return 0;
    }
    return this._removePrefixNow(prefix);
  }

  countPrefix(prefix) {
    if (typeof prefix !== "string") throw new TypeError("prefix must be a string");
    if (this._isFileChunkPrefix(prefix)) {
      const filter = { must: [{ key: "file_prefix", match: { value: prefix } }] };
      const points = this._scrollAll(filter);
      return points.filter((point) => {
        const rawId = point?.payload?.raw_id;
        return typeof rawId === "string" && rawId.startsWith(prefix);
      }).length;
    }
    const points = this._scrollAll(null);
    return points.filter((point) => {
      const rawId = point?.payload?.raw_id;
      return typeof rawId === "string" && rawId.startsWith(prefix);
    }).length;
  }

  ids() {
    return this._scrollAll(null)
      .map((point) => point?.payload?.raw_id)
      .filter((id) => typeof id === "string");
  }

  count() {
    const info = this._collectionInfo();
    if (!info) return 0;
    if (info.pointsCount != null) return info.pointsCount;
    return this._countWithFilter(null);
  }

  clear() {
    if (this._batch) {
      this._queue.push({ type: "clear" });
      this._pending += 1;
      if (this._pending >= this._flushEvery) this.flushBatch();
      return;
    }
    this._clearNow();
  }

  search(queryVector, k = 5, { allowedIds, mmrLambda } = {}) {
    const query = validateVector(queryVector, "query");
    const number = Number(k);
    const limit = Number.isNaN(number) ? 0 : Math.max(0, Math.trunc(number));
    if (limit <= 0) return [];
    const info = this._collectionInfo();
    if (!info) return [];
    if (info.dim > 0 && query.dim !== info.dim) {
      throw new RangeError(`query dimension ${query.dim} does not match collection dimension ${info.dim}`);
    }
    if (info.pointsCount === 0) return [];

    let allowed = null;
    if (allowedIds != null) {
      if (!Array.isArray(allowedIds)) throw new TypeError("allowedIds must be an array");
      for (const id of allowedIds) {
        if (typeof id !== "string") throw new TypeError("allowedIds entries must be strings");
      }
      if (allowedIds.length === 0) return [];
      allowed = allowedIds.slice();
    }

    const lambda = mmrLambda == null ? undefined : Number(mmrLambda);
    const useMmr = Number.isFinite(lambda) && lambda > 0 && lambda < 1;
    const candidateLimit = useMmr ? Math.max(limit * 4, limit) : limit;
    const body = {
      vector: query.values,
      limit: candidateLimit,
      with_payload: true,
    };
    if (useMmr) body.with_vector = true;
    if (allowed) {
      body.filter = { must: [{ key: "raw_id", match: { any: allowed } }] };
    }
    const response = this._request("POST", this._collectionPath("/points/search"), body);
    if (response.status === 404) return [];
    if (!response.ok) throw qdrantError("point search", response);
    const rawHits = Array.isArray(response.data?.result) ? response.data.result : [];
    const candidates = rawHits.map((hit) => {
      const id = hit?.payload?.raw_id;
      const isZero = hit?.payload?.is_zero === true;
      let score = Number(hit?.score);
      if (!Number.isFinite(score) || query.zero || isZero) score = 0;
      return { id, score, isZero, vector: hit?.vector };
    }).filter((hit) => typeof hit.id === "string");

    // 与 CompactVectorStore 同口径：得分降序，同分按 id 字典序升序。
    candidates.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (!useMmr || candidates.length <= 1) {
      return candidates.slice(0, limit).map(({ id, score }) => ({ id, score }));
    }

    // 贪心余弦 MMR：首个固定取最相关项，后续最大化 lambda*score - (1-lambda)*maxSim，
    // 返回值仍保留原始查询相关性 score。
    const selected = [candidates[0]];
    const remaining = candidates.slice(1);
    while (selected.length < limit && remaining.length) {
      let bestIndex = 0;
      let bestMmr = Number.NEGATIVE_INFINITY;
      for (let index = 0; index < remaining.length; index++) {
        const candidate = remaining[index];
        let maxSim = 0;
        for (const chosen of selected) {
          if (candidate.isZero || chosen.isZero) continue;
          maxSim = Math.max(maxSim, cosineVectors(candidate.vector, chosen.vector));
        }
        const mmrScore = lambda * candidate.score - (1 - lambda) * maxSim;
        const current = remaining[bestIndex];
        const better = mmrScore > bestMmr
          || (mmrScore === bestMmr
            && (candidate.score > current.score
              || (candidate.score === current.score && candidate.id < current.id)));
        if (better) {
          bestIndex = index;
          bestMmr = mmrScore;
        }
      }
      selected.push(remaining.splice(bestIndex, 1)[0]);
    }
    return selected.slice(0, limit).map(({ id, score }) => ({ id, score }));
  }

  stats() {
    const info = this._collectionInfo();
    if (!info) {
      return {
        backend: "qdrant",
        count: 0,
        dim: 0,
        quantized: this.quantized,
        tombstones: 0,
        memoryBytes: 0,
        diskBytes: 0,
        loadMs: 0,
        collection: this.collection,
        endpoint: this.origin,
      };
    }
    const count = info.pointsCount != null ? info.pointsCount : this._countWithFilter(null);
    return {
      backend: "qdrant",
      count,
      dim: info.dim || this._dim || 0,
      quantized: this.quantized,
      tombstones: 0,
      memoryBytes: 0,
      diskBytes: 0,
      loadMs: 0,
      collection: this.collection,
      endpoint: this.origin,
    };
  }

  close() {
    const worker = this._worker;
    this._worker = null;
    if (!worker) return;
    try {
      worker.terminate().catch(() => {});
    } catch {
      /* worker 已退出 */
    }
  }

  // 对应 CompactVectorStore 同步接口的异步辅助方法：保持调用方可以统一 await。
  async beginBatchAsync(options) { return this.beginBatch(options); }
  async flushBatchAsync() { return this.flushBatch(); }
  async endBatchAsync() { return this.endBatch(); }
  async abortBatchAsync() { return this.abortBatch(); }
  async upsertBatchAsync(items) { return this.upsertBatch(items); }
  async replacePrefixAsync(prefix, items) { return this.replacePrefix(prefix, items); }
  async removeIdsAsync(ids) { return this.removeIds(ids); }
  async removePrefixAsync(prefix) { return this.removePrefix(prefix); }
  async countPrefixAsync(prefix) { return this.countPrefix(prefix); }
  async idsAsync() { return this.ids(); }
  async countAsync() { return this.count(); }
  async clearAsync() { return this.clear(); }
  async searchAsync(queryVector, k, options) { return this.search(queryVector, k, options); }
  async statsAsync() { return this.stats(); }
  async closeAsync() { return this.close(); }
}
