# dsh-memory

Long-term memory for coding agents: structured document/code indexing, hybrid
retrieval, and a cognitive memory lifecycle. Ships as a DeepSeek Harness plugin
and through the MCP server (`memory_index` / `memory_search` / `memory_save` /
`memory_recall` / `memory_forget` / `memory_status` / `memory_list` /
`memory_context` / `memory_consolidate`).

## What it does

- `memory_index(path)` — index a directory's docs/code into SQLite FTS5 plus a
  local Rust vector store. **Two-level incremental**: unchanged mtime/config is
  skipped without reading the file; a changed mtime with an unchanged content
  sha256 only refreshes metadata (no chunking, no re-embedding). Updated files
  get their old chunks replaced atomically; chunks of deleted files are swept
  inside the same vector batch. **Multi-root**: indexing directory B never
  evicts directory A's chunks — eviction judges file existence on disk.
- `memory_search(query)` — **hybrid retrieval**: dense + BM25 are fused with
  Reciprocal Rank Fusion; memory hits are weighted by cognitive activation
  (recency, reinforcement, importance, confidence, expiry); MMR reranks for
  diversity with a per-file cap. Every hit carries `sourceType`
  (`workspace`/`memory`), line ranges, symbol/heading metadata and an
  explainable `scoreBreakdown`. `mode` is `hybrid` / `vector` / `bm25`; bigram
  or an unavailable remote embedder degrades to BM25 with a `fallbackReason`.
- `memory_save` / `memory_recall` / `memory_forget` / `memory_list` — five
  cognitive kinds (`fact`, `convention`, `decision`, `debug`, `procedural`).
  Same-key updates form a supersede chain (auditable); near-duplicate
  different-key writes are reported as `potentialConflicts`. Forgetting is a
  soft archive by default; `hard=true` deletes every version.
- `memory_context(scope, query, tokenBudget)` — assemble pinned/convention/
  procedural memories, query-relevant hits, then remaining memories by
  activation, under a strict token budget. Returns Markdown ready to inject
  into a prompt.
- `memory_consolidate` — preview (default) or apply expiry archival,
  near-duplicate supersede and stale-debug pruning; every applied change is
  recorded in `memory_audit`.
- `memory_status` — SQLite+FTS5 counts, memory kind/status distributions,
  vector store sizes and the embedding endpoint (privacy-relevant).

## Cognitive memory lifecycle

`memory_save` accepts `kind`, `reason` (up to 200 characters), `ttlDays`
(`debug` defaults to 14 days, others never expire), `importance` (0..1,
per-kind prior), `confidence` (0..1, default 0.8), comma-separated `tags`,
`pinned`, and `supersedes`. Values **and** reasons are screened by the
fail-closed sensitive-string filter.

Recall returns the metadata plus ISO `expiresAt` and an `expired` flag without
deleting or updating rows. `includeHistory: true` follows the supersede chain.
Access counts/last-access times are incremented best-effort; a busy writer lock
never fails a read (the touch is skipped and the read retried). Only
`memory_forget` (or `memory_consolidate`) changes lifecycle status.

Retrieval is explainable: `scoreBreakdown` contains `final`, `rrf`, `rrfNorm`,
`denseRank/Score`, `bm25Rank/Score`, activation components
(`recency`/`reinforcement`/`importance`/`confidence`), `mmrSelected` and `mode`.

Incremental indexing checks the content digest, embedding endpoint/mode/model,
declared dimensions and chunker version. Every chunk is bounded to 800 characters;
remote requests receive the remaining indexing deadline. Search hits retain
their source root, digest/version and explicit truncation metadata. Directory
enumeration and cold index loading remain synchronous; a budget is not a promise
that those filesystem operations can be interrupted.

From the monorepo root, build with Rust and the platform linker (Windows:
Visual C++ build tools):

```powershell
npm run build:memory-store
```

Deploy the whole plugin including `bin/<platform>-<Node architecture>/memory-store.node`.
Consumers do not need Rust. `DSH_MEMORY_STORE_NATIVE` optionally overrides the
module path. The same adapter is used by DSH and MCP; restart both after deployment.
Windows x64 is validated; Linux GNU/macOS build targets are provided but untested.

Storage is `memory-v2.sqlite` (SQLite WAL + FTS5 for files/chunks/memories
and the audit trail) plus `vectors/<namespace>.dshvec` files written by the Rust
`CompactVectorStore` (dense SoA buffers, stable top-k, staged replacement and a
`.bak` backup). The Rust store keeps the vector file as the source of truth;
external changes cause reloads, while conflicting unflushed batches fail instead
of overwriting them. File embedding results are published as complete files;
failed reindexing keeps the previous complete snapshot, and final flush errors
reach the caller. The legacy `kv.mjs` / `kv.jsonl` / `kv.sqlite` files are
imported **read-only once** (`importLegacyKvIfNeeded`) and are never modified.

In bigram fallback mode no dense vectors are produced for workspace chunks:
FTS5 BM25 carries lexical retrieval, so no network request is made and no
stale sparse vectors need to be migrated. `status()` and `statusAsync()` report
the active storage engine, vector counts and database size. See
[validation and timings](../../docs/memory-store-rust.md).

## Hygiene guarantees

- **Successful reindexing replaces stale chunks**: indexing a changed file replaces all of its
  previous chunks after embedding succeeds (chunks are keyed by
  `file:<absPath>#<chunkIndex>`); indexing a workspace also sweeps chunks
  belonging to files that no longer exist, inside the same vector batch.
  Failed reindexing retains the last complete snapshot, and search freshness
  metadata identifies changed/deleted sources.
- **Secrets never land on disk — and never leave the machine**: `memory_save`
  runs a fail-closed sensitive-string filter (GitHub tokens, OpenAI-style
  keys, AWS access keys, bearer tokens, private-key blocks, labeled secrets).
  A hit rejects the save. The **index path is screened too**: a file whose
  content trips the filter is skipped before chunking and counted as
  `sensitiveSkipped`, so it is never embedded — and therefore never sent to
  an embedding API.

## Data & privacy

- Remote embedding requests have a 20-second default timeout (`DSH_MEMORY_EMBED_TIMEOUT_MS`), covering both response headers and JSON body reading. Error responses are cancelled without exposing their bodies.
- Embedding cache names use SHA-256 over the endpoint, model and input text. Older 32-bit cache files are ignored and retained; subsequent calls populate the new cache without changing stored vectors.
- Everything lives under `~/.dsh/memory/` (override with `DSH_MEMORY_DIR` /
  `DSH_HOME`).
- **Embedding egress**: when a MiniMax API key (`MINIMAX_CN_API_KEY`) or an
  OpenAI-compatible key (`DSH_MEMORY_EMBED_API_KEY` / `OPENAI_API_KEY`) is
  configured, indexed chunks and search queries are embedded via the **remote**
  endpoint (`api.minimax.chat` or the configured OpenAI base URL) — i.e. that
  content leaves this machine. Without a key, embeddings fall back to local
  bigram/BM25 (zero egress). `memory_status` reports the active endpoint, so the
  choice is visible, not implicit.
