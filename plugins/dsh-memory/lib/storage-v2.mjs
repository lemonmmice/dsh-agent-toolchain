// 统一存储层 v2：SQLite WAL + FTS5（元数据/全文/认知记忆）+ Rust CompactVectorStore。
//
// 设计约束：
// - SQLite 是结构化真源；向量库只是可重建的索引，二者通过 replaceFileChunks /
//   saveMemory 等入口同步。
// - 批量删除（sweepMissingFiles）只做一次 SQLite 事务 + 一次向量批量删除，
//   不再出现“删一个文件重写整份 JSONL”的放大。
// - 所有 SQL 都使用参数绑定；FTS5 MATCH 查询由 tokenizer.buildFtsQuery 生成，
//   用户输入不会直接拼进 SQL。
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createVectorStore } from "./vector-backend.mjs";
import { buildFtsQuery, tokenizeBatch, tokenizeForIndex } from "./tokenizer.mjs";
import { clampSupersededValidTo } from "./temporal-guard.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files(
  project TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  root_dir TEXT NOT NULL,
  language TEXT,
  mtime_ms REAL NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  index_version TEXT NOT NULL,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY(project, abs_path)
);
CREATE TABLE IF NOT EXISTS chunks(
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  root_dir TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  start_line INTEGER,
  end_line INTEGER,
  symbol_name TEXT,
  symbol_kind TEXT,
  heading_path TEXT,
  language TEXT,
  text TEXT NOT NULL,
  text_length INTEGER NOT NULL,
  content_hash TEXT,
  index_version TEXT,
  embed_source TEXT,
  embed_model TEXT,
  indexed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_project_abs ON chunks(project, abs_path);
CREATE INDEX IF NOT EXISTS chunks_project_rel ON chunks(project, rel_path);
CREATE INDEX IF NOT EXISTS chunks_project_root ON chunks(project, root_dir);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  id UNINDEXED,
  project UNINDEXED,
  rel_path,
  symbol_name,
  heading_path,
  tokens,
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS memories(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.8,
  pinned INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  supersedes_id TEXT,
  superseded_by_id TEXT,
  source_json TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  has_vector INTEGER NOT NULL DEFAULT 0,
  memory_class TEXT NOT NULL DEFAULT 'fact',
  evidence_json TEXT,
  not_applicable_when TEXT
);
CREATE INDEX IF NOT EXISTS memories_scope_key_status ON memories(scope, key, status);
CREATE INDEX IF NOT EXISTS memories_scope_status_kind ON memories(scope, status, kind);
CREATE INDEX IF NOT EXISTS memories_expires ON memories(expires_at);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  id UNINDEXED,
  scope UNINDEXED,
  key_tokens,
  tags_tokens,
  body_tokens,
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS memory_audit(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_audit_scope_key_at ON memory_audit(scope, key, at);
CREATE TABLE IF NOT EXISTS memory_embedding_jobs(
  memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_embedding_jobs_status_at ON memory_embedding_jobs(status, created_at);
`;

const CHUNK_FTS_WEIGHTS = "bm25(chunks_fts, 0.0, 0.0, 2.0, 3.0, 1.5, 1.0)";
const MEMORY_FTS_WEIGHTS = "bm25(memories_fts, 0.0, 0.0, 3.0, 2.0, 1.0)";

function busyError(error) {
  return error?.errcode === 5 || error?.errcode === 6 || /database is locked|database is busy/i.test(String(error?.message || ""));
}

function mapBusy(error) {
  if (!busyError(error)) return error;
  return Object.assign(new Error("SQLite writer is busy; no changes were made"), {
    code: "FILE_TRANSACTION_BUSY",
    retryable: true,
    retryAfterMs: 25,
    writesApplied: false,
  });
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function timestamp(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function jsonText(value, fallback) {
  try { return JSON.stringify(value ?? fallback); } catch { return JSON.stringify(fallback); }
}

function parseJson(value, fallback) {
  if (value == null) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function escapeLikePrefix(prefix) {
  const normalized = String(prefix).replaceAll("\\", "/").toLowerCase();
  return normalized.replace(/[\\%_]/g, "\\$&") + "%";
}

function appendPathPrefixFilter(where, params, pathPrefix, alias = "") {
  const column = (name) => (alias ? alias + "." + name : name);
  const pattern = escapeLikePrefix(pathPrefix);
  where.push(
    "(lower(replace(" + column("rel_path") + ", '\\', '/')) LIKE ? ESCAPE '\\' OR " +
    "lower(replace(" + column("abs_path") + ", '\\', '/')) LIKE ? ESCAPE '\\')",
  );
  params.push(pattern, pattern);
}
function pick(object, ...names) {
  for (const name of names) {
    if (object && object[name] !== undefined) return object[name];
  }
  return undefined;
}

function vectorArray(value, label) {
  if (!Array.isArray(value) && !(ArrayBuffer.isView(value) && typeof value.length === "number")) {
    throw new TypeError(label + " must be an array of finite numbers");
  }
  if (value.length === 0) throw new TypeError(label + " must not be empty");
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const number = value[i];
    if (typeof number !== "number" || !Number.isFinite(number)) {
      throw new TypeError(label + " contains a non-finite value at index " + i);
    }
    out[i] = number;
  }
  return out;
}

function duplicateIds(ids) {
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) throw new Error("duplicate chunk id: " + id);
    seen.add(id);
  }
}

/** SQLite 行 -> 统一 camelCase 记忆对象；标签/来源/布尔值都做一次规范化。 */
function memoryRow(row) {
  if (!row) return null;
  const tags = parseJson(row.tags_json, []);
  return {
    id: row.id,
    scope: row.scope,
    key: row.key,
    value: row.value,
    kind: row.kind,
    reason: row.reason,
    tags: Array.isArray(tags) ? tags.filter((tag) => typeof tag === "string") : [],
    importance: finiteNumber(row.importance, 0.5),
    confidence: finiteNumber(row.confidence, 0.8),
    pinned: row.pinned === 1 || row.pinned === true,
    status: row.status,
    supersedesId: row.supersedes_id ?? null,
    supersededById: row.superseded_by_id ?? null,
    source: parseJson(row.source_json, null),
    memoryClass: row.memory_class === "semantic" ? "semantic" : "fact",
    evidence: parseJson(row.evidence_json, null),
    notApplicableWhen: row.not_applicable_when ?? null,
    accessCount: finiteNumber(row.access_count, 0),
    lastAccessedAt: row.last_accessed_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at ?? null,
    validFrom: row.valid_from,
    validTo: row.valid_to ?? null,
    hasVector: row.has_vector === 1 || row.has_vector === true,
  };
}

export class MemoryStorageV2 {
  constructor({
    dataDir,
    project = "default",
    quantized = false,
    vectorBackend,
    qdrantUrl,
    qdrantApiKey,
    qdrantCollectionPrefix,
    qdrantTimeoutMs,
  } = {}) {
    if (!dataDir) throw new TypeError("dataDir is required");
    const resolved = path.resolve(String(dataDir));
    if (/^\\\\/.test(String(dataDir)) || /^\\\\/.test(resolved)) {
      throw new Error("MemoryStorageV2 requires a local filesystem (UNC paths are not supported)");
    }
    this.dataDir = resolved;
    this.project = project;
    this.quantized = Boolean(quantized);
    this.dbPath = path.join(this.dataDir, "memory-v2.sqlite");
    this._closed = false;
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    try {
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;");
      this.db.exec(SCHEMA_SQL);
      this.db.exec("BEGIN IMMEDIATE");
      this._ensureColumn("memories", "memory_class", "TEXT NOT NULL DEFAULT 'fact'");
      this._ensureColumn("memories", "evidence_json", "TEXT");
      this._ensureColumn("memories", "not_applicable_when", "TEXT");
      this.db.exec("CREATE INDEX IF NOT EXISTS memories_scope_class_status ON memories(scope, memory_class, status)");
      this._migrateMemoryClassification();
      this.db.prepare("INSERT INTO schema_meta(key,value) VALUES('schema_version','3') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.close();
      throw error;
    }

    const vectorsDir = path.join(this.dataDir, "vectors");
    const backendOptions = {
      vectorsDir,
      quantized: this.quantized,
      vectorBackend,
      qdrantUrl,
      qdrantApiKey,
      qdrantCollectionPrefix,
      qdrantTimeoutMs,
    };
    // 工作区与记忆各自使用独立命名空间，便于在 Qdrant 中按集合隔离。
    this.workspaceVectors = createVectorStore({ ...backendOptions, namespace: project });
    this.memoryVectors = createVectorStore({ ...backendOptions, namespace: "_memories" });
  }

  _ensureColumn(table, column, definition) {
    const columns = this.db.prepare("PRAGMA table_info(" + table + ")").all();
    if (!columns.some((row) => row.name === column)) {
      this.db.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition);
    }
  }

  _migrateMemoryClassification() {
    const applied = this.db.prepare("SELECT value FROM schema_meta WHERE key='memory_class_migration_v1'").get();
    if (applied) return;
    const now = Date.now();
    this.db.prepare(`
        UPDATE memories
        SET memory_class = CASE WHEN kind IN ('convention', 'procedural', 'pitfall') THEN 'semantic' ELSE 'fact' END
      `).run();
      this.db.prepare(`
        INSERT OR IGNORE INTO memory_embedding_jobs(memory_id,status,created_at,updated_at)
        SELECT id,'pending',?,? FROM memories
        WHERE memory_class='semantic' AND status='active' AND has_vector=0
      `).run(now, now);
      this.db.prepare("INSERT INTO schema_meta(key,value) VALUES('memory_class_migration_v1',?)").run(JSON.stringify({ at: now }));

  }

  _assertOpen() {
    if (this._closed) throw new Error("MemoryStorageV2 is closed");
  }

  /**
   * BEGIN IMMEDIATE + COMMIT/ROLLBACK。SQLite 与向量库无法共享一个事务，
   * 因此调用方把 SQL 放在这里原子提交，再同步向量；失败时至少结构化数据是完整的。
   */
  _transaction(action) {
    this._assertOpen();
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      throw mapBusy(error);
    }
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* 保留原始错误 */ }
      throw mapBusy(error);
    }
  }

  _deleteFts(ids, table) {
    if (!ids.length) return;
    const statement = this.db.prepare("DELETE FROM " + table + " WHERE id = ?");
    for (const id of ids) statement.run(id);
  }

  _insertChunkFts(row) {
    this.db.prepare(
      "INSERT INTO chunks_fts(id,project,rel_path,symbol_name,heading_path,tokens) VALUES(?,?,?,?,?,?)",
    ).run(
      row.id,
      row.project,
      tokenizeForIndex(row.rel_path),
      tokenizeForIndex(row.symbol_name || ""),
      tokenizeForIndex(row.heading_path || ""),
      tokenizeForIndex(row.text),
    );
  }

  _insertMemoryFts(memory) {
    const extra = memory.notApplicableWhen ? " " + String(memory.notApplicableWhen) : "";
    this.db.prepare(
      "INSERT INTO memories_fts(id,scope,key_tokens,tags_tokens,body_tokens) VALUES(?,?,?,?,?)",
    ).run(
      memory.id,
      memory.scope,
      tokenizeForIndex(memory.key),
      tokenizeForIndex(memory.tags.join(" ")),
      tokenizeForIndex(memory.value + " " + memory.reason + extra),
    );
  }

  // -------------------------------------------------------------------------
  // 工作区分块
  // -------------------------------------------------------------------------

  /** 读取某个文件的索引元数据；不存在返回 null。 */
  getFileRecord(absPath, project = this.project) {
    this._assertOpen();
    return this.db.prepare("SELECT * FROM files WHERE project = ? AND abs_path = ?").get(project, absPath) ?? null;
  }

  /** 二级增量：内容未变但 mtime 变了，只刷新元数据，不重算分块/向量。 */
  touchFileMtime(absPath, mtimeMs, sizeBytes, project = this.project) {
    this._assertOpen();
    return Number(this.db.prepare(
      "UPDATE files SET mtime_ms = ?, size_bytes = ? WHERE project = ? AND abs_path = ?",
    ).run(finiteNumber(mtimeMs), finiteNumber(sizeBytes), project, absPath).changes);
  }

  /**
   * 原子替换一个文件的 files / chunks / chunks_fts 行，并同步向量前缀。
   * denseVectors 为 null 表示“本次没有 dense 向量”（例如本地 bigram 降级），
   * 此时清空旧前缀，避免旧维度/旧模型向量污染后续检索。
   */
  replaceFileChunks(fileRecord, chunks, denseVectors = null, project = this.project) {
    this._assertOpen();
    if (!fileRecord || typeof fileRecord !== "object") throw new TypeError("fileRecord is required");
    if (!Array.isArray(chunks)) throw new TypeError("chunks must be an array");
    const absPath = String(pick(fileRecord, "absPath", "abs_path") ?? "");
    if (!absPath) throw new TypeError("fileRecord.absPath is required");
    const relPath = String(pick(fileRecord, "relPath", "rel_path") ?? absPath);
    const rootDir = String(pick(fileRecord, "rootDir", "root_dir") ?? path.dirname(absPath));
    const language = pick(fileRecord, "language") ?? null;
    const mtimeMs = finiteNumber(pick(fileRecord, "mtimeMs", "mtime_ms"), Date.now());
    const sizeBytes = finiteNumber(pick(fileRecord, "sizeBytes", "size_bytes"), 0);
    const contentHash = String(pick(fileRecord, "contentHash", "content_hash") ?? "");
    const indexVersion = String(pick(fileRecord, "indexVersion", "index_version") ?? "");
    const indexedAt = String(pick(fileRecord, "indexedAt", "indexed_at") ?? new Date().toISOString());
    const embedSource = pick(fileRecord, "embedSource", "embed_source") ?? null;
    const embedModel = pick(fileRecord, "embedModel", "embed_model") ?? null;

    let vectors = null;
    if (denseVectors != null) {
      if (!Array.isArray(denseVectors) || denseVectors.length !== chunks.length) {
        throw new TypeError("denseVectors must be an array with the same length as chunks");
      }
      vectors = denseVectors.map((vector, index) => vectorArray(vector, "denseVectors[" + index + "]"));
      const dimension = vectors[0]?.length ?? 0;
      for (const vector of vectors) {
        if (vector.length !== dimension) throw new RangeError("denseVectors must all have the same dimension");
      }
    }

    const rows = chunks.map((chunk, index) => {
      if (!chunk || typeof chunk.text !== "string" || !chunk.text) {
        throw new TypeError("chunk.text must be a non-empty string");
      }
      const chunkIndex = Number.isSafeInteger(Number(chunk.index)) ? Number(chunk.index) : index;
      return {
        // 固定使用文件前缀 + 块序号，保证 replacePrefix/removePrefix 能覆盖整个文件。
        id: "file:" + absPath + "#" + chunkIndex,
        project,
        abs_path: absPath,
        rel_path: relPath,
        root_dir: rootDir,
        chunk_index: chunkIndex,
        start_line: Number.isFinite(Number(chunk.startLine)) ? Math.trunc(Number(chunk.startLine)) : null,
        end_line: Number.isFinite(Number(chunk.endLine)) ? Math.trunc(Number(chunk.endLine)) : null,
        symbol_name: chunk.symbolName ?? null,
        symbol_kind: chunk.symbolKind ?? null,
        heading_path: chunk.headingPath ?? null,
        language: chunk.language ?? language,
        text: chunk.text,
        text_length: chunk.text.length,
        content_hash: chunk.contentHash ?? createHash("sha256").update(chunk.text).digest("hex"),
        index_version: chunk.indexVersion ?? indexVersion,
        embed_source: chunk.embedSource ?? embedSource,
        embed_model: chunk.embedModel ?? embedModel,
        indexed_at: chunk.indexedAt ?? indexedAt,
      };
    });
    duplicateIds(rows.map((row) => row.id));

    // 单次批量跨边界完成 rel_path + 全部分块的 symbol/heading/text 分词，避免逐块重复切词与重编译 SQL。
    const batchInputs = [relPath];
    for (const row of rows) {
      batchInputs.push(row.symbol_name || "", row.heading_path || "", row.text);
    }
    const batchTokens = rows.length > 0 ? tokenizeBatch(batchInputs) : [""];
    const relPathTokens = batchTokens[0] || "";

    this._transaction(() => {
      const oldIds = this.db.prepare("SELECT id FROM chunks WHERE project = ? AND abs_path = ?")
        .all(project, absPath).map((row) => row.id);
      this.db.prepare(`
        INSERT INTO files(project,abs_path,rel_path,root_dir,language,mtime_ms,size_bytes,content_hash,index_version,indexed_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project,abs_path) DO UPDATE SET
          rel_path=excluded.rel_path, root_dir=excluded.root_dir, language=excluded.language,
          mtime_ms=excluded.mtime_ms, size_bytes=excluded.size_bytes, content_hash=excluded.content_hash,
          index_version=excluded.index_version, indexed_at=excluded.indexed_at
      `).run(project, absPath, relPath, rootDir, language, mtimeMs, sizeBytes, contentHash, indexVersion, indexedAt);

      this._deleteFts(oldIds, "chunks_fts");
      this.db.prepare("DELETE FROM chunks WHERE project = ? AND abs_path = ?").run(project, absPath);
      const insert = this.db.prepare(`
        INSERT INTO chunks(
          id,project,abs_path,rel_path,root_dir,chunk_index,start_line,end_line,symbol_name,symbol_kind,
          heading_path,language,text,text_length,content_hash,index_version,embed_source,embed_model,indexed_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `);
      const insertFts = this.db.prepare(
        "INSERT INTO chunks_fts(id,project,rel_path,symbol_name,heading_path,tokens) VALUES(?,?,?,?,?,?)",
      );
      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx];
        const base = 1 + idx * 3;
        insert.run(
          row.id, row.project, row.abs_path, row.rel_path, row.root_dir, row.chunk_index,
          row.start_line, row.end_line, row.symbol_name, row.symbol_kind, row.heading_path,
          row.language, row.text, row.text_length, row.content_hash, row.index_version,
          row.embed_source, row.embed_model, row.indexed_at,
        );
        insertFts.run(
          row.id,
          row.project,
          relPathTokens,
          batchTokens[base],
          batchTokens[base + 1],
          batchTokens[base + 2],
        );
      }
    });

    const prefix = "file:" + absPath + "#";
    if (vectors) this.workspaceVectors.replacePrefix(prefix, rows.map((row, index) => ({ id: row.id, vector: vectors[index] })));
    else this.workspaceVectors.removePrefix(prefix);
    return { chunks: rows.length, ids: rows.map((row) => row.id) };
  }

  /** 原子移除一个文件的元数据、分块、FTS 行，并清掉它的向量前缀。 */
  removeFile(absPath, project = this.project) {
    this._assertOpen();
    const removed = this._transaction(() => {
      const oldIds = this.db.prepare("SELECT id FROM chunks WHERE project = ? AND abs_path = ?")
        .all(project, absPath).map((row) => row.id);
      this._deleteFts(oldIds, "chunks_fts");
      this.db.prepare("DELETE FROM chunks WHERE project = ? AND abs_path = ?").run(project, absPath);
      this.db.prepare("DELETE FROM files WHERE project = ? AND abs_path = ?").run(project, absPath);
      return oldIds.length;
    });
    this.workspaceVectors.removePrefix("file:" + absPath + "#");
    return removed;
  }

  /**
   * 只扫描 files 表，在一个 SQLite 事务里删掉磁盘已不存在的文件，
   * 然后只调用一次 removeIds 批量清向量。避免逐文件重写向量文件。
   */
  sweepMissingFiles(existsFn, project = this.project) {
    this._assertOpen();
    if (typeof existsFn !== "function") throw new TypeError("existsFn must be a function");
    const files = this.db.prepare("SELECT abs_path FROM files WHERE project = ?").all(project);
    const missing = files.filter((row) => !existsFn(row.abs_path)).map((row) => row.abs_path);
    if (missing.length === 0) return { deletedFiles: 0, deletedChunks: 0 };

    const vectorIds = [];
    let deletedChunks = 0;
    this._transaction(() => {
      for (const absPath of missing) {
        const ids = this.db.prepare("SELECT id FROM chunks WHERE project = ? AND abs_path = ?")
          .all(project, absPath).map((row) => row.id);
        this._deleteFts(ids, "chunks_fts");
        deletedChunks += Number(this.db.prepare("DELETE FROM chunks WHERE project = ? AND abs_path = ?").run(project, absPath).changes);
        this.db.prepare("DELETE FROM files WHERE project = ? AND abs_path = ?").run(project, absPath);
        vectorIds.push(...ids);
      }
    });
    if (vectorIds.length) this.workspaceVectors.removeIds(vectorIds);
    return { deletedFiles: missing.length, deletedChunks };
  }

  /** 把工作区向量批量写入事务透传给 CompactVectorStore，供 indexWorkspace 使用。 */
  beginVectorBatch(options) { return this.workspaceVectors.beginBatch(options); }
  endVectorBatch() { return this.workspaceVectors.endBatch(); }
  abortVectorBatch() { return this.workspaceVectors.abortBatch(); }

  /** FTS5 BM25 全文检索；返回的分块按相关度从高到低排列。 */
  searchChunksBm25(query, { project = this.project, limit = 40, pathPrefix, rootDir, language } = {}) {
    this._assertOpen();
    const match = buildFtsQuery(query);
    if (!match) return [];
    const max = Math.max(0, Math.min(1000, Math.trunc(Number(limit) || 0)));
    if (max === 0) return [];
    const where = ["chunks_fts MATCH ?", "c.project = ?"];
    const params = [match, project];
    if (pathPrefix != null) appendPathPrefixFilter(where, params, pathPrefix, "c");
    if (rootDir != null) { where.push("c.root_dir = ?"); params.push(String(rootDir)); }
    if (language != null) { where.push("c.language = ?"); params.push(String(language)); }
    params.push(max);
    const rows = this.db.prepare(`
      SELECT c.*, ${CHUNK_FTS_WEIGHTS} AS raw_bm25
      FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.id
      WHERE ${where.join(" AND ")}
      ORDER BY raw_bm25 ASC
      LIMIT ?
    `).all(...params);
    return rows.map(({ raw_bm25, ...chunk }) => ({ id: chunk.id, bm25Score: -Number(raw_bm25), chunk }));
  }

  /** 无任何过滤条件时返回 null，让 Rust 走全量无过滤路径。 */
  listEligibleChunkIds({ project = this.project, pathPrefix, rootDir, language } = {}) {
    this._assertOpen();
    if (pathPrefix == null && rootDir == null && language == null) return null;
    const where = ["project = ?"];
    const params = [project];
    if (pathPrefix != null) appendPathPrefixFilter(where, params, pathPrefix);
    if (rootDir != null) { where.push("root_dir = ?"); params.push(String(rootDir)); }
    if (language != null) { where.push("language = ?"); params.push(String(language)); }
    return this.db.prepare("SELECT id FROM chunks WHERE " + where.join(" AND ") + " ORDER BY id").all(...params).map((row) => row.id);
  }

  /** 按 ID 批量取分块，返回 Map<id, row>；不存在的 ID 自然缺席。 */
  getChunksByIds(ids) {
    this._assertOpen();
    const result = new Map();
    const list = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === "string"))] : [];
    for (let at = 0; at < list.length; at += 500) {
      const slice = list.slice(at, at + 500);
      if (!slice.length) continue;
      const rows = this.db.prepare("SELECT * FROM chunks WHERE id IN (" + slice.map(() => "?").join(",") + ")").all(...slice);
      for (const row of rows) result.set(row.id, row);
    }
    return result;
  }

  _searchVectors(store, queryVector, k, { allowedIds, mmrLambda } = {}) {
    if (!Array.isArray(queryVector) && !(ArrayBuffer.isView(queryVector) && typeof queryVector.length === "number")) {
      throw new TypeError("queryVector must be an array of finite numbers");
    }
    if (queryVector.length === 0) return [];
    if (store.count() === 0) return [];
    const dimensions = Number(store.stats()?.dim) || 0;
    if (dimensions > 0 && queryVector.length !== dimensions) {
      throw new RangeError("query vector dimension " + queryVector.length + " does not match stored dimension " + dimensions);
    }
    const limit = Math.max(0, Math.trunc(Number(k) || 0));
    if (limit === 0) return [];
    return store.search(queryVector, limit, { allowedIds, mmrLambda });
  }

  /** 工作区向量检索；空库返回 []，维度不匹配抛出可诊断的 RangeError。 */
  searchWorkspaceVectors(queryVector, k, { allowedIds, mmrLambda } = {}) {
    this._assertOpen();
    return this._searchVectors(this.workspaceVectors, queryVector, k, { allowedIds, mmrLambda });
  }

  // -------------------------------------------------------------------------
  // 认知记忆（Episodic & Semantic）
  // -------------------------------------------------------------------------

  /**
   * 保存一条 active 记忆：同 (scope,key) 的旧 active 记录会被取代并记录审计，
   * 新记录插入 memories + memories_fts；向量旧 ID 删除、新向量按需 upsert。
   */
  saveMemory({
    scope = "global", key, value, kind = "fact", reason = "", tags = [], importance = 0.5,
    confidence = 0.8, pinned = false, expiresAt = null, validFrom = null, validTo = null,
    source = null, supersedesId = null,
    memoryClass = null, evidence = null, notApplicableWhen = null, denseVector = null, now = Date.now(),
  } = {}) {
    this._assertOpen();
    const scopeText = String(scope || "global");
    const keyText = String(key ?? "");
    if (!keyText) throw new TypeError("key is required");
    const valueText = typeof value === "string" ? value : JSON.stringify(value ?? "");
    const reasonText = String(reason ?? "");
    const tagList = Array.isArray(tags) ? [...new Set(tags.filter((tag) => typeof tag === "string"))] : [];
    const nowMs = finiteNumber(now, Date.now());
    const expires = timestamp(expiresAt);
    const resolvedValidFrom = timestamp(validFrom) ?? nowMs;
    const resolvedValidTo = timestamp(validTo);
    if (resolvedValidTo !== null && resolvedValidTo <= resolvedValidFrom) {
      throw new RangeError("validTo must be greater than validFrom");
    }
    const normalizedKind = String(kind || "fact");
    const normalizedClass = memoryClass == null
      ? (normalizedKind === "convention" || normalizedKind === "procedural" || normalizedKind === "pitfall" ? "semantic" : "fact")
      : String(memoryClass);
    if (!new Set(["fact", "semantic"]).has(normalizedClass)) {
      throw new TypeError("memoryClass must be fact or semantic");
    }
    const vector = normalizedClass === "semantic" && denseVector != null
      ? vectorArray(denseVector, "denseVector")
      : null;
    const newId = "mem_" + randomUUID();
    const sourceJson = source == null ? null : jsonText(source, null);
    const evidenceJson = evidence == null ? null : jsonText(evidence, null);
    const notApplicableText = notApplicableWhen == null || String(notApplicableWhen).trim() === ""
      ? null
      : String(notApplicableWhen).trim();
    const importanceValue = finiteNumber(importance, 0.5);
    const confidenceValue = finiteNumber(confidence, 0.8);

    const previous = [];
    this._transaction(() => {
      const seen = new Set();
      const activeRows = this.db.prepare(
        "SELECT * FROM memories WHERE scope = ? AND key = ? AND status = 'active' ORDER BY updated_at DESC",
      ).all(scopeText, keyText);
      for (const row of activeRows) {
        if (!seen.has(row.id)) { seen.add(row.id); previous.push(row); }
      }
      if (supersedesId && !seen.has(supersedesId)) {
        const explicit = this.db.prepare("SELECT * FROM memories WHERE id = ? AND status = 'active'").get(supersedesId);
        if (explicit) { seen.add(explicit.id); previous.push(explicit); }
      }
      const previousId = previous[0]?.id ?? null;

      for (const row of previous) {
        const closedValidTo = clampSupersededValidTo(row.valid_to, nowMs);
        this.db.prepare(
          "UPDATE memories SET status='superseded', superseded_by_id=?, valid_to=?, updated_at=? WHERE id=? AND status='active'",
        ).run(newId, closedValidTo, nowMs, row.id);
        this.db.prepare("UPDATE memory_embedding_jobs SET status='cancelled',updated_at=? WHERE memory_id=? AND status='pending'")
          .run(nowMs, row.id);
        this._deleteFts([row.id], "memories_fts");
        this.db.prepare(
          "INSERT INTO memory_audit(memory_id,scope,key,action,detail_json,at) VALUES(?,?,?,?,?,?)",
        ).run(row.id, row.scope, row.key, "supersede", jsonText({ by: newId, validTo: closedValidTo }, null), nowMs);
      }

      this.db.prepare(`
        INSERT INTO memories(
          id,scope,key,value,kind,reason,tags_json,importance,confidence,pinned,status,
          supersedes_id,superseded_by_id,source_json,access_count,last_accessed_at,
          created_at,updated_at,expires_at,valid_from,valid_to,has_vector,memory_class,evidence_json,not_applicable_when
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        newId, scopeText, keyText, valueText, normalizedKind, reasonText, jsonText(tagList, []),
        importanceValue, confidenceValue, pinned ? 1 : 0, "active", previousId, null, sourceJson,
        0, null, nowMs, nowMs, expires, resolvedValidFrom, resolvedValidTo, vector ? 1 : 0, normalizedClass, evidenceJson, notApplicableText,
      );

      if (normalizedClass === "semantic" && !vector) {
        this.db.prepare(`
          INSERT INTO memory_embedding_jobs(memory_id,status,attempts,last_error,created_at,updated_at)
          VALUES(?,'pending',0,NULL,?,?)
        `).run(newId, nowMs, nowMs);
      }

      const memory = {
        id: newId, scope: scopeText, key: keyText, value: valueText, kind: normalizedKind,
        reason: reasonText, tags: tagList, importance: importanceValue, confidence: confidenceValue,
        pinned: Boolean(pinned), status: "active", supersedesId: previousId, supersededById: null,
        source: source ?? null, memoryClass: normalizedClass, evidence: evidence ?? null,
        notApplicableWhen: notApplicableText,
        accessCount: 0, lastAccessedAt: null, createdAt: nowMs, updatedAt: nowMs,
        expiresAt: expires, validFrom: resolvedValidFrom, validTo: resolvedValidTo, hasVector: Boolean(vector),
      };
      this._insertMemoryFts(memory);
      this.db.prepare(
        "INSERT INTO memory_audit(memory_id,scope,key,action,detail_json,at) VALUES(?,?,?,?,?,?)",
      ).run(newId, scopeText, keyText, "save", jsonText({ kind: memory.kind, memoryClass: normalizedClass, supersedesId: previousId }, null), nowMs);
    });

    if (previous.length) this.memoryVectors.removeIds(previous.map((row) => row.id));
    if (vector) this.memoryVectors.upsertBatch([{ id: newId, vector }]);

    return { ...this.getMemoryById(newId), supersededIds: previous.map((row) => row.id) };
  }

  /**
   * 写入侧高重合自动归并强化（吸收灵枢 forgetting.py MERGE 闸设计）：
   * 不同 key 但同 scope + 同 kind 且内容高度重合时，不新增冗余行，而是原子强化既有条目（累加访问、合并标签、补全证据与不适用条件）并记入 memory_audit。
   */
  reinforceMemory(id, {
    incomingKey = "",
    similarity = 1,
    tags = [],
    importance,
    confidence,
    pinned = false,
    evidence = null,
    notApplicableWhen = null,
    now = Date.now(),
  } = {}) {
    this._assertOpen();
    const targetId = String(id ?? "");
    if (!targetId) throw new TypeError("id is required");
    const nowMs = finiteNumber(now, Date.now());
    const updated = this._transaction(() => {
      const row = this.db.prepare("SELECT * FROM memories WHERE id = ? AND status = 'active'").get(targetId);
      if (!row) return false;
      const existing = memoryRow(row);
      const mergedTags = [...new Set([
        ...existing.tags,
        ...(Array.isArray(tags) ? tags.filter((t) => typeof t === "string") : []),
      ])];
      const nextImportance = Number.isFinite(Number(importance))
        ? Math.max(existing.importance, Number(importance))
        : existing.importance;
      const nextConfidence = Number.isFinite(Number(confidence))
        ? Math.max(existing.confidence, Number(confidence))
        : existing.confidence;
      const nextPinned = existing.pinned || Boolean(pinned);
      const nextEvidenceJson = row.evidence_json ?? (evidence == null ? null : jsonText(evidence, null));
      const cleanNa = notApplicableWhen == null || String(notApplicableWhen).trim() === ""
        ? null
        : String(notApplicableWhen).trim();
      const nextNotApplicable = row.not_applicable_when ?? cleanNa;

      this.db.prepare(`
        UPDATE memories
        SET tags_json = ?, importance = ?, confidence = ?, pinned = ?,
            evidence_json = ?, not_applicable_when = ?,
            access_count = access_count + 1, last_accessed_at = ?, updated_at = ?
        WHERE id = ? AND status = 'active'
      `).run(
        jsonText(mergedTags, []),
        nextImportance,
        nextConfidence,
        nextPinned ? 1 : 0,
        nextEvidenceJson,
        nextNotApplicable,
        nowMs,
        nowMs,
        targetId,
      );
      this._deleteFts([targetId], "memories_fts");
      this._insertMemoryFts({
        id: targetId,
        scope: existing.scope,
        key: existing.key,
        tags: mergedTags,
        value: existing.value,
        reason: existing.reason,
        notApplicableWhen: nextNotApplicable,
      });
      this.db.prepare(
        "INSERT INTO memory_audit(memory_id,scope,key,action,detail_json,at) VALUES(?,?,?,?,?,?)",
      ).run(
        targetId,
        existing.scope,
        existing.key,
        "merge_dedupe",
        jsonText({ incomingKey: String(incomingKey || ""), similarity: +Number(similarity || 0).toFixed(4) }, null),
        nowMs,
      );
      return true;
    });
    if (!updated) return null;
    return this.getMemoryById(targetId);
  }

  /** 取当前 active 记忆；touch 会原子累加访问计数，includeHistory 沿取代链回溯。 */
  getActiveMemory(key, scope = "global", { touch = true, includeHistory = false, now = Date.now() } = {}) {
    this._assertOpen();
    let row = this.db.prepare(
      "SELECT * FROM memories WHERE scope = ? AND key = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
    ).get(scope, key);
    if (!row) return null;
    if (touch) {
      this.db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?")
        .run(finiteNumber(now, Date.now()), row.id);
      row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(row.id);
    }
    const memory = memoryRow(row);
    if (includeHistory) {
      const history = [];
      const visited = new Set([memory.id]);
      let cursor = memory.supersedesId;
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        const old = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(cursor);
        if (!old) break;
        history.push(memoryRow(old));
        cursor = old.supersedes_id ?? null;
      }
      memory.history = history;
    }
    return memory;
  }

  /** 按 ID 取单条记忆（包含已归档/已取代版本）；includeHistory 时附带取代历史链。 */
  getMemoryById(id, { touch = false, includeHistory = false, now = Date.now() } = {}) {
    this._assertOpen();
    let row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
    if (!row) return null;
    if (touch) {
      this.db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?")
        .run(finiteNumber(now, Date.now()), row.id);
      row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(row.id);
    }
    const memory = memoryRow(row);
    if (includeHistory && memory) {
      const history = [];
      const visited = new Set([memory.id]);
      let cursor = memory.supersedesId;
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        const old = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(cursor);
        if (!old) break;
        history.push(memoryRow(old));
        cursor = old.supersedes_id ?? null;
      }
      memory.history = history;
    }
    return memory;
  }

  /** 按分块 ID 精确读取工作区分块全文（供二阶段无损展开/落盘使用）。 */
  getChunkById(id) {
    this._assertOpen();
    const row = this.db.prepare("SELECT * FROM chunks WHERE id = ?").get(String(id ?? ""));
    if (!row) return null;
    return this._mapChunkRow(row);
  }

  _mapChunkRow(row) {
    return {
      id: row.id,
      project: row.project,
      absPath: row.abs_path,
      relPath: row.rel_path,
      rootDir: row.root_dir,
      chunkIndex: row.chunk_index,
      startLine: row.start_line,
      endLine: row.end_line,
      symbolName: row.symbol_name,
      symbolKind: row.symbol_kind,
      headingPath: row.heading_path,
      language: row.language,
      text: row.text,
      textLength: row.text_length,
      contentHash: row.content_hash,
      indexVersion: row.index_version,
      embedSource: row.embed_source,
      embedModel: row.embed_model,
      indexedAt: row.indexed_at,
    };
  }

  /**
   * 按已索引的 absPath 或 `file:<absPath|relPath>` 前缀读取该文件全部分块（按 chunk_index 升序）。
   * 仅命中 SQLite 已建索引的受信任文件记录，绝不接受未入库的任意磁盘路径。
   */
  getChunksForIndexedFile(fileOrTargetId, project = this.project) {
    this._assertOpen();
    let ref = String(fileOrTargetId ?? "").trim();
    if (!ref) return [];
    if (ref.startsWith("file:")) ref = ref.slice(5);
    ref = ref.replace(/#\d+$/, "");
    if (!ref) return [];
    const byAbs = this.db.prepare(
      "SELECT * FROM chunks WHERE project = ? AND abs_path = ? ORDER BY chunk_index ASC",
    ).all(project, ref);
    if (byAbs.length > 0) return byAbs.map((r) => this._mapChunkRow(r));
    const normRef = ref.replaceAll("\\", "/").toLowerCase();
    const byRel = this.db.prepare(
      "SELECT * FROM chunks WHERE project = ? AND lower(replace(rel_path, '\\', '/')) = ? ORDER BY chunk_index ASC",
    ).all(project, normRef);
    return byRel.map((r) => this._mapChunkRow(r));
  }

  listPendingSemanticEmbeddings({ limit = 20, now = Date.now() } = {}) {
    this._assertOpen();
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)));
    const nowMs = finiteNumber(now, Date.now());
    return this.db.prepare(`
      SELECT m.id,m.scope,m.key,m.value,m.reason,m.tags_json,j.attempts
      FROM memory_embedding_jobs j
      JOIN memories m ON m.id=j.memory_id
      WHERE j.status='pending' AND m.status='active' AND m.memory_class='semantic' AND m.has_vector=0
        AND (m.expires_at IS NULL OR m.expires_at>?) AND (m.valid_to IS NULL OR m.valid_to>?)
      ORDER BY j.created_at ASC,m.id ASC
      LIMIT ?
    `).all(nowMs, nowMs, boundedLimit).map((row) => ({
      id: row.id,
      scope: row.scope,
      key: row.key,
      value: row.value,
      reason: row.reason,
      tags: parseJson(row.tags_json, []).filter((tag) => typeof tag === "string"),
      attempts: finiteNumber(row.attempts, 0),
    }));
  }

  completeSemanticEmbedding(id, denseVector, now = Date.now()) {
    this._assertOpen();
    const vector = vectorArray(denseVector, "denseVector");
    const memoryId = String(id ?? "");
    if (!memoryId) throw new TypeError("id is required");
    // Another worker may have completed the same item while embedding ran.
    return this._transaction(() => {
      const eligible = this.db.prepare(`
        SELECT 1 FROM memories m JOIN memory_embedding_jobs j ON j.memory_id=m.id
        WHERE m.id=? AND m.status='active' AND m.memory_class='semantic'
          AND m.has_vector=0 AND j.status='pending'
          AND (m.expires_at IS NULL OR m.expires_at>?) AND (m.valid_to IS NULL OR m.valid_to>?)
      `).get(memoryId, now, now);
      if (!eligible) return false;
      this.memoryVectors.upsertBatch([{ id: memoryId, vector }]);
      this.db.prepare("UPDATE memories SET has_vector=1 WHERE id=?").run(memoryId);
      this.db.prepare("UPDATE memory_embedding_jobs SET status='done',last_error=NULL,updated_at=? WHERE memory_id=?")
        .run(now, memoryId);
      return true;
    });
  }

  failSemanticEmbedding(id, error, now = Date.now(), blocked = false) {
    this._assertOpen();
    const message = String(error?.message || error || "embedding failed").slice(0, 300);
    this._transaction(() => {
      this.db.prepare(`
        UPDATE memory_embedding_jobs
        SET attempts=attempts+1,last_error=?,status=CASE WHEN ?=1 OR attempts+1>=5 THEN 'blocked' ELSE 'pending' END,updated_at=?
        WHERE memory_id=? AND status='pending'
      `).run(message, blocked ? 1 : 0, finiteNumber(now, Date.now()), String(id ?? ""));
    });
  }

  /** 按 ID 批量取记忆，返回 Map<id, memory>。 */
  getMemoriesByIds(ids) {
    this._assertOpen();
    const result = new Map();
    const list = Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === "string"))] : [];
    for (let at = 0; at < list.length; at += 500) {
      const slice = list.slice(at, at + 500);
      if (!slice.length) continue;
      const rows = this.db.prepare("SELECT * FROM memories WHERE id IN (" + slice.map(() => "?").join(",") + ")").all(...slice);
      for (const row of rows) result.set(row.id, memoryRow(row));
    }
    return result;
  }

  /** 列出记忆，默认只看 active 且未过期；标签用 SQLite JSON1 精确匹配。 */
  listMemories({ scope, kind, memoryClass, status = "active", tag, includeExpired = false, limit = 20, offset = 0, now = Date.now() } = {}) {
    this._assertOpen();
    const where = [];
    const params = [];
    if (scope != null) { where.push("scope = ?"); params.push(scope); }
    if (kind != null) { where.push("kind = ?"); params.push(kind); }
    if (memoryClass != null) { where.push("memory_class = ?"); params.push(memoryClass); }
    if (status != null) { where.push("status = ?"); params.push(status); }
    if (tag != null) {
      where.push("EXISTS (SELECT 1 FROM json_each(memories.tags_json) WHERE json_each.value = ?)");
      params.push(tag);
    }
    if (!includeExpired) {
      const nowMs = finiteNumber(now, Date.now());
      where.push("(expires_at IS NULL OR expires_at > ?) AND (status != 'active' OR valid_to IS NULL OR valid_to > ?)");
      params.push(nowMs, nowMs);
    }
    const max = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 20)));
    const skip = Math.max(0, Math.trunc(Number(offset) || 0));
    params.push(max, skip);
    const rows = this.db.prepare(
      "SELECT * FROM memories" + (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY pinned DESC, importance DESC, updated_at DESC, id LIMIT ? OFFSET ?",
    ).all(...params);
    return rows.map(memoryRow);
  }

  /** 记忆的 FTS5 BM25 检索；key/tags/正文权重分别为 3/2/1。 */
  searchMemoriesBm25(query, { scope, kind, memoryClass, status = "active", includeExpired = false, limit = 40, now = Date.now() } = {}) {
    this._assertOpen();
    const match = buildFtsQuery(query);
    if (!match) return [];
    const where = ["memories_fts MATCH ?"];
    const params = [match];
    if (scope != null) { where.push("m.scope = ?"); params.push(scope); }
    if (kind != null) { where.push("m.kind = ?"); params.push(kind); }
    if (memoryClass != null) { where.push("m.memory_class = ?"); params.push(memoryClass); }
    if (status != null) { where.push("m.status = ?"); params.push(status); }
    if (!includeExpired) {
      const nowMs = finiteNumber(now, Date.now());
      where.push("(m.expires_at IS NULL OR m.expires_at > ?) AND (m.status != 'active' OR m.valid_to IS NULL OR m.valid_to > ?)");
      params.push(nowMs, nowMs);
    }
    const max = Math.max(0, Math.min(1000, Math.trunc(Number(limit) || 0)));
    if (max === 0) return [];
    params.push(max);
    const rows = this.db.prepare(`
      SELECT m.*, ${MEMORY_FTS_WEIGHTS} AS raw_bm25
      FROM memories_fts JOIN memories m ON m.id = memories_fts.id
      WHERE ${where.join(" AND ")}
      ORDER BY raw_bm25 ASC
      LIMIT ?
    `).all(...params);
    return rows.map(({ raw_bm25, ...row }) => ({
      id: row.id,
      bm25Score: -Number(raw_bm25),
      memory: memoryRow(row),
    }));
  }

  /** 返回符合过滤条件的记忆 ID，供 Rust 向量检索精确前置过滤。 */
  listEligibleMemoryIds({ scope, kind, memoryClass, status = "active", includeExpired = false, now = Date.now() } = {}) {
    this._assertOpen();
    const where = [];
    const params = [];
    if (scope != null) { where.push("scope = ?"); params.push(scope); }
    if (kind != null) { where.push("kind = ?"); params.push(kind); }
    if (memoryClass != null) { where.push("memory_class = ?"); params.push(memoryClass); }
    if (status != null) { where.push("status = ?"); params.push(status); }
    if (!includeExpired) {
      const nowMs = finiteNumber(now, Date.now());
      where.push("(expires_at IS NULL OR expires_at > ?) AND (status != 'active' OR valid_to IS NULL OR valid_to > ?)");
      params.push(nowMs, nowMs);
    }
    return this.db.prepare(
      "SELECT id FROM memories" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id",
    ).all(...params).map((row) => row.id);
  }

  /** 记忆向量检索；与工作区共用维度校验和 allowedIds 前置过滤。 */
  searchMemoryVectors(queryVector, k, { allowedIds, mmrLambda } = {}) {
    this._assertOpen();
    return this._searchVectors(this.memoryVectors, queryVector, k, { allowedIds, mmrLambda });
  }

  /** 软归档 active 记忆；hard 时物理删除该 scope/key 的全部版本。 */
  forgetMemory(key, scope = "global", { hard = false, reason = "forgotten by user", now = Date.now() } = {}) {
    this._assertOpen();
    const nowMs = finiteNumber(now, Date.now());
    const ids = this._transaction(() => {
      const rows = hard
        ? this.db.prepare("SELECT id, valid_to FROM memories WHERE scope = ? AND key = ?").all(scope, key)
        : this.db.prepare("SELECT id, valid_to FROM memories WHERE scope = ? AND key = ? AND status = 'active'").all(scope, key);
      const found = rows.map((row) => row.id);
      if (!found.length) return [];
      if (hard) {
        this._deleteFts(found, "memories_fts");
        this.db.prepare("DELETE FROM memories WHERE scope = ? AND key = ?").run(scope, key);
        for (const id of found) {
          this.db.prepare(
            "INSERT INTO memory_audit(memory_id,scope,key,action,detail_json,at) VALUES(?,?,?,?,?,?)",
          ).run(id, scope, key, "forget", jsonText({ hard: true, reason }, null), nowMs);
        }
      } else {
        for (const row of rows) {
          const closedValidTo = clampSupersededValidTo(row.valid_to, nowMs);
          this.db.prepare(
            "UPDATE memories SET status='archived', valid_to=?, updated_at=? WHERE id=? AND status='active'",
          ).run(closedValidTo, nowMs, row.id);
          this.db.prepare("UPDATE memory_embedding_jobs SET status='cancelled',updated_at=? WHERE memory_id=? AND status='pending'")
            .run(nowMs, row.id);
        }
        this._deleteFts(found, "memories_fts");
        for (const id of found) {
          this.db.prepare(
            "INSERT INTO memory_audit(memory_id,scope,key,action,detail_json,at) VALUES(?,?,?,?,?,?)",
          ).run(id, scope, key, "forget", jsonText({ hard: false, reason }, null), nowMs);
        }
      }
      return found;
    });
    if (!ids.length) return { deleted: 0, archivedIds: [] };
    this.memoryVectors.removeIds(ids);
    return { deleted: ids.length, archivedIds: hard ? [] : ids };
  }

  /** 供整合/去重流程按 ID 归档或标记取代关系。 */
  archiveMemoryById(id, { status = "archived", supersededById = null, reason = "", now = Date.now() } = {}) {
    this._assertOpen();
    const nowMs = finiteNumber(now, Date.now());
    const archived = this._transaction(() => {
      const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
      if (!row) return false;
      const closedValidTo = clampSupersededValidTo(row.valid_to, nowMs);
      this.db.prepare(
        "UPDATE memories SET status=?, superseded_by_id=?, valid_to=?, updated_at=? WHERE id=?",
      ).run(String(status || "archived"), supersededById, closedValidTo, nowMs, id);
      this.db.prepare("UPDATE memory_embedding_jobs SET status='cancelled',updated_at=? WHERE memory_id=? AND status='pending'")
        .run(nowMs, id);
      this._deleteFts([id], "memories_fts");
      this.db.prepare(
        "INSERT INTO memory_audit(memory_id,scope,key,action,detail_json,at) VALUES(?,?,?,?,?,?)",
      ).run(id, row.scope, row.key, "archive", jsonText({ status, supersededById, reason }, null), nowMs);
      return true;
    });
    if (!archived) return null;
    this.memoryVectors.removeIds([id]);
    return this.getMemoryById(id);
  }

  /** 按 scope/key/memoryId 读审计轨迹，最新在前。 */
  getAuditTrail({ scope, key, memoryId, limit = 20 } = {}) {
    this._assertOpen();
    const where = [];
    const params = [];
    if (scope != null) { where.push("scope = ?"); params.push(scope); }
    if (key != null) { where.push("key = ?"); params.push(key); }
    if (memoryId != null) { where.push("memory_id = ?"); params.push(memoryId); }
    const max = Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 20)));
    params.push(max);
    return this.db.prepare(
      "SELECT * FROM memory_audit" + (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY seq DESC LIMIT ?",
    ).all(...params).map((row) => ({
      seq: row.seq,
      memoryId: row.memory_id,
      scope: row.scope,
      key: row.key,
      action: row.action,
      detail: parseJson(row.detail_json, null),
      at: row.at,
    }));
  }

  /**
   * 只读导入旧 KV（kv.sqlite 优先，其次 kv.jsonl）。
   * 旧文件绝不修改/删除；只在 schema_meta 无标记且 memories 为空时执行一次。
   */
  importLegacyKvIfNeeded(kvDir) {
    this._assertOpen();
    const flagged = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'legacy_kv_imported'").get();
    const count = Number(this.db.prepare("SELECT COUNT(*) AS count FROM memories").get().count);
    if (flagged || count > 0) return { imported: false, reason: flagged ? "already_marked" : "memories_not_empty" };

    const sqlitePath = kvDir ? path.join(kvDir, "kv.sqlite") : null;
    const jsonlPath = kvDir ? path.join(kvDir, "kv.jsonl") : null;
    let source = null;
    let rows = [];

    if (sqlitePath && fs.existsSync(sqlitePath)) {
      let legacy = null;
      try {
        legacy = new DatabaseSync(sqlitePath, { readOnly: true });
        rows = legacy.prepare("SELECT payload FROM memories ORDER BY rowid").all()
          .map((row) => parseJson(row.payload, null))
          .filter((row) => row && typeof row.key === "string");
        source = "kv.sqlite";
      } catch {
        rows = [];
      } finally {
        try { legacy?.close(); } catch { /* best effort */ }
      }
    }
    if ((!source || rows.length === 0) && jsonlPath && fs.existsSync(jsonlPath)) {
      const parsed = fs.readFileSync(jsonlPath, "utf-8").split(/\r?\n/).filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row && typeof row.key === "string");
      if (parsed.length || !source) {
        rows = parsed;
        source = "kv.jsonl";
      }
    }
    if (!source) return { imported: false, reason: "no_legacy_store" };

    const now = Date.now();
    this._transaction(() => {
      for (const row of rows) {
        const scope = String(row.scope ?? "global");
        const key = String(row.key);
        const id = "mem_legacy_" + createHash("sha256").update(JSON.stringify([scope, key])).digest("hex").slice(0, 32);
        const created = timestamp(row.updatedAt) ?? now;
        const expires = timestamp(row.expiresAt);
        const value = typeof row.value === "string" ? row.value : JSON.stringify(row.value ?? "");
        const tags = Array.isArray(row.tags) ? row.tags.filter((tag) => typeof tag === "string") : [];
        const reason = String(row.reason ?? "");
        const kind = String(row.kind ?? "fact");
        const memoryClass = kind === "convention" || kind === "procedural" || kind === "pitfall" ? "semantic" : "fact";
        const sourceJson = row.source == null ? null : jsonText(row.source, null);
        this.db.prepare(`
          INSERT OR IGNORE INTO memories(
            id,scope,key,value,kind,reason,tags_json,importance,confidence,pinned,status,
            supersedes_id,superseded_by_id,source_json,access_count,last_accessed_at,
            created_at,updated_at,expires_at,valid_from,valid_to,has_vector,memory_class
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          id, scope, key, value, kind, reason, jsonText(tags, []),
          finiteNumber(row.importance, 0.5), finiteNumber(row.confidence, 0.8), row.pinned ? 1 : 0,
          "active", null, null, sourceJson, 0, null, created, created, expires, created, null, 0, memoryClass,
        );
        if (memoryClass === "semantic") {
          this.db.prepare(`
            INSERT OR IGNORE INTO memory_embedding_jobs(memory_id,status,attempts,last_error,created_at,updated_at)
            VALUES(?,'pending',0,NULL,?,?)
          `).run(id, now, now);
        }
        const memory = {
          id, scope, key, value, kind, reason, tags, memoryClass,
          importance: finiteNumber(row.importance, 0.5), confidence: finiteNumber(row.confidence, 0.8),
        };
        const exists = this.db.prepare("SELECT id FROM memories_fts WHERE id = ?").get(id);
        if (!exists) this._insertMemoryFts(memory);
        this.db.prepare(
          "INSERT INTO memory_audit(memory_id,scope,key,action,detail_json,at) VALUES(?,?,?,?,?,?)",
        ).run(id, scope, key, "import", jsonText({ source }, null), now);
      }
      this.db.prepare(
        "INSERT INTO schema_meta(key,value) VALUES('legacy_kv_imported',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(jsonText({ at: now, source, count: rows.length }, null));
    });
    return { imported: true, count: rows.length, source };
  }

  /** 毫秒级汇总：分块/文件/活跃记忆数量、类型/状态分布、向量库与数据库大小。 */
  stats(project = this.project, now = Date.now()) {
    this._assertOpen();
    const chunks = Number(this.db.prepare("SELECT COUNT(*) AS count FROM chunks WHERE project = ?").get(project).count);
    const files = Number(this.db.prepare("SELECT COUNT(*) AS count FROM files WHERE project = ?").get(project).count);
    const kvEntries = Number(this.db.prepare("SELECT COUNT(*) AS count FROM memories WHERE status = 'active'").get().count);
    const byKind = { fact: 0, convention: 0, debug: 0 };
    for (const row of this.db.prepare("SELECT kind,COUNT(*) AS count FROM memories WHERE status = 'active' GROUP BY kind").all()) {
      byKind[row.kind] = Number(row.count);
    }
    const byMemoryClass = { fact: 0, semantic: 0 };
    for (const row of this.db.prepare("SELECT memory_class,COUNT(*) AS count FROM memories WHERE status = 'active' GROUP BY memory_class").all()) {
      byMemoryClass[row.memory_class] = Number(row.count);
    }
    const nowMs = finiteNumber(now, Date.now());
    const pendingSemanticEmbeddings = Number(this.db.prepare(`
      SELECT COUNT(*) AS count FROM memory_embedding_jobs j
      JOIN memories m ON m.id=j.memory_id
      WHERE j.status='pending' AND m.status='active' AND m.memory_class='semantic' AND m.has_vector=0
        AND (m.expires_at IS NULL OR m.expires_at>?) AND (m.valid_to IS NULL OR m.valid_to>?)
    `).get(nowMs, nowMs).count);
    const failedSemanticEmbeddings = Number(this.db.prepare(
      "SELECT COUNT(*) AS count FROM memory_embedding_jobs WHERE status='pending' AND attempts>0",
    ).get().count);
    const blockedSemanticEmbeddings = Number(this.db.prepare(
      "SELECT COUNT(*) AS count FROM memory_embedding_jobs WHERE status='blocked'",
    ).get().count);
    const byStatus = {};
    for (const row of this.db.prepare("SELECT status,COUNT(*) AS count FROM memories GROUP BY status").all()) {
      byStatus[row.status] = Number(row.count);
    }
    const expired = Number(this.db.prepare(
      "SELECT COUNT(*) AS count FROM memories WHERE status = 'active' AND ((expires_at IS NOT NULL AND expires_at <= ?) OR (valid_to IS NOT NULL AND valid_to <= ?))",
    ).get(nowMs, nowMs).count);
    let dbBytes = 0;
    try { dbBytes = fs.statSync(this.dbPath).size; } catch { /* DB 刚创建/已被移走 */ }
    return {
      chunks,
      files,
      kvEntries,
      byKind,
      byMemoryClass,
      pendingSemanticEmbeddings,
      failedSemanticEmbeddings,
      blockedSemanticEmbeddings,
      byStatus,
      expired,
      vectorStats: this.workspaceVectors.stats(),
      memoryVectorStats: this.memoryVectors.stats(),
      dbBytes,
    };
  }

  /** 安全关闭 DatabaseSync 与可插拔向量 store（Qdrant store 需要 terminate HTTP worker）。 */
  close() {
    if (this._closed) return;
    this._closed = true;
    try { this.workspaceVectors?.close?.(); } catch { /* 已关闭 */ }
    try { this.memoryVectors?.close?.(); } catch { /* 已关闭 */ }
    try { this.db.close(); } catch { /* 已关闭/被外部关闭 */ }
  }
}
