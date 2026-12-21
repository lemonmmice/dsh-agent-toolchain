// 测试用 Mock Qdrant REST 服务，必须运行在独立 worker_threads 中：
// 主线程调用 QdrantVectorStore 同步方法时会进入 Atomics.wait 阻塞，
// 若 HTTP 服务挂在主线程上将无法响应请求，形成死锁。
import http from "node:http";
import { parentPort } from "node:worker_threads";

const collections = new Map();
const requests = [];
let operationId = 0;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidPointId(id) {
  if (typeof id === "number") return Number.isInteger(id) && id >= 0;
  if (typeof id === "string") return /^\d+$/.test(id) || UUID_RE.test(id);
  return false;
}

function matchesFilter(point, filter) {
  if (!filter) return true;
  const must = Array.isArray(filter.must) ? filter.must : [];
  return must.every((clause) => {
    const value = point.payload?.[clause.key];
    const match = clause.match || {};
    if (Object.hasOwn(match, "value")) return value === match.value;
    if (Array.isArray(match.any)) return match.any.includes(value);
    return false;
  });
}

function cosine(a, b) {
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
  return Math.max(-1, Math.min(1, dot / Math.sqrt(normA * normB)));
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function collectionState() {
  const state = {};
  for (const [name, collection] of collections) {
    state[name] = {
      dim: collection.dim,
      quantized: collection.quantized,
      indexes: collection.indexes,
      points: [...collection.points.values()].map((point) => ({
        id: point.id,
        payload: point.payload,
        vector: point.vector,
      })),
    };
  }
  return state;
}

async function handle(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  const pathname = url.pathname;

  if (pathname === "/__mock/requests" && req.method === "GET") {
    return sendJson(res, 200, requests);
  }
  if (pathname === "/__mock/state" && req.method === "GET") {
    return sendJson(res, 200, collectionState());
  }
  if (pathname === "/__mock/reset" && req.method === "POST") {
    collections.clear();
    requests.length = 0;
    return sendJson(res, 200, { ok: true });
  }

  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { status: { error: "invalid JSON body" } });
    }
  }
  const record = {
    method: req.method,
    path: req.url,
    headers: req.headers,
    body,
    status: 0,
  };
  requests.push(record);
  const reply = (status, payload) => {
    record.status = status;
    sendJson(res, status, payload);
  };

  const matched = /^\/collections\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!matched) return reply(404, { status: { error: "unknown route" } });
  const name = decodeURIComponent(matched[1]);
  const tail = matched[2] || "";
  const collection = collections.get(name);

  if (tail === "") {
    if (req.method === "GET") {
      if (!collection) return reply(404, { status: { error: "Collection not found" } });
      return reply(200, {
        result: {
          status: "green",
          points_count: collection.points.size,
          config: {
            params: {
              vectors: { size: collection.dim, distance: "Cosine" },
            },
          },
        },
        status: "ok",
      });
    }
    if (req.method === "PUT") {
      const size = Number(body?.vectors?.size);
      if (!Number.isInteger(size) || size <= 0) {
        return reply(400, { status: { error: "invalid vectors.size" } });
      }
      collections.set(name, {
        dim: size,
        quantized: body?.quantization_config ?? null,
        indexes: [],
        points: new Map(),
      });
      return reply(200, { result: true, status: "ok" });
    }
    if (req.method === "DELETE") {
      if (!collection) return reply(404, { status: { error: "Collection not found" } });
      collections.delete(name);
      return reply(200, { result: true, status: "ok" });
    }
    return reply(405, { status: { error: "method not allowed" } });
  }

  if (!collection) return reply(404, { status: { error: "Collection not found" } });

  if (tail === "/index" && req.method === "PUT") {
    if (typeof body?.field_name !== "string") {
      return reply(400, { status: { error: "field_name is required" } });
    }
    collection.indexes.push({
      field_name: body.field_name,
      field_schema: body.field_schema,
    });
    return reply(200, { result: { operation_id: ++operationId, status: "completed" }, status: "ok" });
  }

  if (tail === "/points" && req.method === "PUT") {
    const points = Array.isArray(body?.points) ? body.points : null;
    if (!points) return reply(400, { status: { error: "points must be an array" } });
    for (const point of points) {
      if (!isValidPointId(point?.id)) {
        return reply(400, { status: { error: "invalid point id: " + JSON.stringify(point?.id) } });
      }
      if (!Array.isArray(point.vector) || point.vector.length !== collection.dim
        || !point.vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
        return reply(400, { status: { error: "invalid point vector" } });
      }
    }
    for (const point of points) {
      collection.points.set(String(point.id), {
        id: point.id,
        vector: point.vector.slice(),
        payload: point.payload && typeof point.payload === "object" ? point.payload : {},
      });
    }
    return reply(200, { result: { operation_id: ++operationId, status: "completed" }, status: "ok" });
  }

  if (tail === "/points/delete" && req.method === "POST") {
    if (Array.isArray(body?.points)) {
      for (const id of body.points) {
        if (!isValidPointId(id)) {
          return reply(400, { status: { error: "invalid point id: " + JSON.stringify(id) } });
        }
      }
      for (const id of body.points) collection.points.delete(String(id));
      return reply(200, { result: { operation_id: ++operationId, status: "completed" }, status: "ok" });
    }
    if (body?.filter) {
      for (const [key, point] of [...collection.points.entries()]) {
        if (matchesFilter(point, body.filter)) collection.points.delete(key);
      }
      return reply(200, { result: { operation_id: ++operationId, status: "completed" }, status: "ok" });
    }
    return reply(400, { status: { error: "points or filter is required" } });
  }

  if (tail === "/points/scroll" && req.method === "POST") {
    const filtered = [...collection.points.values()].filter((point) => matchesFilter(point, body?.filter));
    const offset = Number.isInteger(body?.offset) ? body.offset : 0;
    const limit = Math.max(1, Math.min(1000, Number(body?.limit) || 10));
    const slice = filtered.slice(offset, offset + limit);
    const next = offset + slice.length < filtered.length ? offset + slice.length : null;
    const points = slice.map((point) => ({
      id: point.id,
      payload: body?.with_payload === false ? undefined : point.payload,
      ...(body?.with_vector === true ? { vector: point.vector } : {}),
    }));
    return reply(200, { result: { points, next_page_offset: next }, status: "ok" });
  }

  if (tail === "/points/count" && req.method === "POST") {
    const count = [...collection.points.values()]
      .filter((point) => matchesFilter(point, body?.filter)).length;
    return reply(200, { result: { count }, status: "ok" });
  }

  if (tail === "/points/search" && req.method === "POST") {
    const vector = body?.vector;
    if (!Array.isArray(vector) || vector.length !== collection.dim
      || !vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
      return reply(400, { status: { error: "invalid search vector" } });
    }
    const queryZero = vector.every((value) => value === 0);
    const limit = Math.max(0, Math.min(1000, Number(body?.limit) || 10));
    const hits = [...collection.points.values()]
      .filter((point) => matchesFilter(point, body?.filter))
      .map((point) => {
        const zero = queryZero || point.payload?.is_zero === true;
        const score = zero ? 0 : cosine(vector, point.vector);
        return {
          id: point.id,
          version: 0,
          score,
          payload: body?.with_payload === false ? undefined : point.payload,
          ...(body?.with_vector === true ? { vector: point.vector } : {}),
        };
      })
      .sort((a, b) => b.score - a.score || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0))
      .slice(0, limit);
    return reply(200, { result: hits, status: "ok" });
  }

  return reply(404, { status: { error: "unknown route" } });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    try {
      sendJson(res, 500, { status: { error: String(error?.message || error) } });
    } catch {
      /* 响应已关闭 */
    }
  });
});

server.listen(0, "127.0.0.1", () => {
  parentPort.postMessage({ type: "ready", port: server.address().port });
});

parentPort.on("message", async (message) => {
  if (message?.type !== "stop") return;
  try {
    server.closeAllConnections?.();
  } catch {
    /* 旧 Node 没有 closeAllConnections */
  }
  await new Promise((resolve) => server.close(() => resolve()));
  parentPort.postMessage({ type: "stopped" });
  process.exit(0);
});
