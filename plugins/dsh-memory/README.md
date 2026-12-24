# dsh-memory

[![CI](https://github.com/lemonmmice/dsh-agent-toolchain/actions/workflows/ci.yml/badge.svg)](https://github.com/lemonmmice/dsh-agent-toolchain/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/@dsh-agent-toolchain/dsh-memory.svg)](https://www.npmjs.com/package/@dsh-agent-toolchain/dsh-memory) [Windows x64 v1.4.0](https://github.com/lemonmmice/dsh-agent-toolchain/releases/download/dsh-memory-v1.4.0/dsh-memory-1.4.0-win32-x64.tgz) · [SHA-256](https://github.com/lemonmmice/dsh-agent-toolchain/releases/download/dsh-memory-v1.4.0/dsh-memory-1.4.0-win32-x64.tgz.sha256) · [Architecture](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/docs/memory-architecture.md)

**Give your next coding session the evidence behind the last fix.** Save a verified fact while debugging, then keep the reusable lesson when the work is done. Search both locally without an API key.

[中文快速上手](#中文快速上手)

[Why a successful write timed out](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/docs/memory-debugging.md) · [中文排障实录](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/docs/memory-debugging.zh.md)

**Watch the demos** · [00 Real AI Session (3 days later)](#real-session-demo) · [01 Debug](#debug-demo) · [02 Search](#search-demo) · [03 History](#history-demo) · [Run the examples](#replay)

<a id="real-session-demo"></a>

### 00 · Real AI Session: Remembering a Bug Fixed 3 Days Ago / 真实双会话：AI 如何在新会话记住 3 天前修过的 Bug

Two real, independent DeepSeek Harness (`dsh 0.3.0-rc.2` + `dsh-memory 1.1.0`) sessions share only an isolated local SQLite store (`mode=bm25`, zero API key):

- **Day 1 (`Session #1`)**: The agent fixes a "write succeeded yet timed out" bug in `src/envelope.js`, verifies `npm test` passes, and calls `memory_save` to store the verified fact (with evidence `Expected 42, received "record-7"`) plus a reusable convention. Session #1 then exits and the Day 1 directory is removed.
- **Day 4 (`Session #2`, +3 days, 0 chat history)**: In a brand-new directory containing only a newly written `src/batch-envelope.js`, the developer asks if the new file hits the old timeout pitfall — without mentioning `dsh-memory` or repeating the root cause. The agent autonomously calls `memory_search` (`score=0.9761`, `activation=0.9316`), recalls the 3-day-old root cause and evidence, reproduces the failure with `(42, "record-7")`, and pinpoints lines 3 and 8 with the exact fix.

![Real two-session dsh-memory demo: Session 1 fixes and saves a bug; 3 days later in a fresh session with no chat history or old files, the AI autonomously recalls the root cause from local SQLite and catches the same bug in new code.](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/demo-real-session.gif)

*All session IDs, tool calls, diffs, retrieval scores, and AI replies come directly from a live two-session run (with Day 1 SQLite timestamps shifted back 3 days to simulate multi-day elapsed time). See the [4-panel storyboard](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/docs/media/dsh-memory-real-session.png) or reproduce with [`scripts/demo-memory-real-session.mjs`](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/scripts/demo-memory-real-session.mjs).*

<a id="debug-demo"></a>

<details>
<summary><strong>01 · Concept walkthrough: Why did the write time out? / 跨会话排障原理图解</strong></summary>

The caller expected `42` and received `record-7`. Watch the agent save the cause and lesson, then recover both in a new process.

![A payload replaces the request ID. A new process retrieves the verified cause, evidence and reusable lesson from SQLite.](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/demo.gif)

</details>

<a id="search-demo"></a>

<details>
<summary><strong>02 · Search code and memory together / 从关键词找到源码和排障记录</strong></summary>

Search for `payload` without knowing the memory key. You get lines 1–3 of `envelope.js` and the saved fact. After reindexing the edited file, only the fact matches the old term. Search for `requestId` to find the new code.

![The same query finds a file and a saved fact. Reindexing replaces stale code while preserving the fact.](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/search.gif)

</details>

<a id="history-demo"></a>

<details>
<summary><strong>03 · Which rule is current? / 规则更新、追溯与归档</strong></summary>

Two projects share the key `retry.limit`. Change the demo rule from three retries to one, inspect its previous version, then archive it. The sandbox project still allows five retries.

![Version history shows the superseded rule. Soft archiving in demo leaves the same key in sandbox intact.](https://raw.githubusercontent.com/lemonmmice/dsh-agent-toolchain/main/plugins/dsh-memory/history.gif)

</details>

<a id="replay"></a>

**Replay all three** · These animations illustrate [a runnable example](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/scripts/demo-memory.mjs) with synthetic data. After building the native module, run `node scripts/demo-memory.mjs` from the repository root. Four separate processes share a temporary SQLite database. The script checks each result and removes the demo store on exit.

## Standalone install (Windows x64)

Use **Node.js 24 x64** and DeepSeek Harness (tested on DSH `0.3.0-rc.2`). The archive includes the native vector module. No checkout, Rust toolchain or cloud account required.

Install from npm for DSH Web:

```powershell
dsh plugin --profile web add @dsh-agent-toolchain/dsh-memory
```

For the official Electron desktop app, start it once to finish initialization, quit it, then run:

```powershell
dsh plugin --profile desktop add @dsh-agent-toolchain/dsh-memory
```

Install directly from the GitHub Release `v1.4.0` archive when you do not want to wait for npm mirror sync:

```powershell
dsh plugin --profile web add https://github.com/lemonmmice/dsh-agent-toolchain/releases/download/dsh-memory-v1.4.0/dsh-memory-1.4.0-win32-x64.tgz
```

Restart the profile you installed into. Ask your agent to run `memory_status`. Expect `sqlite-fts5+dshvec` and two `local` embedding endpoints. If the profile already loads a source copy, remove the duplicate registration before installing.

<details>
<summary>Verify a manual download and install the local file</summary>

Download both links above into the same directory. Run in PowerShell from that directory.

```powershell
$file = 'dsh-memory-1.4.0-win32-x64.tgz'
$expected = (Get-Content "$file.sha256" -Raw).Split(' ')[0]
if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $expected) { throw 'Checksum mismatch' }
dsh plugin --profile web add (Resolve-Path $file).Path
```

</details>

## What's New in v1.4.0 (Section/Line Slicing, Bi-Temporal Guardrails & `memory://` MCP Resources)

- **Section-Level & Line-Range Slicing + Token-Budget Continuation Cursors (`section-slice.mjs`)**: `memory_recall` now accepts `section`, `lines`, and `maxTokens` across both indexed workspace files/chunks (`file:*#n` or `file:<path>`) and cognitive memories. Handles fenced-code-block skipping, literal `/` headings (`section="CI/CD"`) alongside nested heading paths (`section="Operations/Decisions"`), 0-based duplicate heading disambiguation (`section="Decisions[1]"`), and deterministic line-boundary pagination (`hasMore`, `nextStartLine`, `continueHint`).
- **Bi-Temporal Fact Validity & Soft-Deadline Guardrails (`temporal-guard.mjs`)**: Exposes `validFrom` and `validTo` end-to-end on `memory_save`, enforcing monotonic finite-interval clamping on supersede (`old.valid_to = min(old.valid_to, closeAt)`), keeping future `validTo > now` active until expiration, tagging upcoming `validFrom > now` rules (`[⏳待生效：YYYY-MM-DD]` with `0.75x` activation discount), and automatically preventing task/milestone soft deadlines (`"by the end of Q3"`, `"计划在周五前完成上线"`) from being misclassified as self-destructing `ttlDays`.
- **Complete 4-Hint MCP `ToolAnnotations`, Auto-Generated `SYNOPSIS` Manuals & Native `memory://` Resources**: Emits explicit `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` across all 72 toolchain tools, generates drift-free `SYNOPSIS` manuals directly from `lib/tool-registry.mjs` (`/memory man [tool]`), and exposes read-only `memory://status`, `memory://man`, `memory://man/{tool}`, `memory://context/{scope}`, `memory://export/{scope}`, and `memory://item/{scope}/{key}` MCP resources.

## What's New in v1.3.0 (Rust Native Hot-Path Acceleration)

- **Native Rust CJK & Code Batch Tokenizer (`text.rs`)**: Single-pass UTF-16-capped CJK unigram/bigram + camelCase/SCREAMING_SNAKE/error-code tokenizer (`tokenizeBatch`, `buildFtsQuery`, `tokenHashesF64`) inside `memory-store.node`, speeding up workspace FTS5 tokenization **15.3x** (`922.8 ms -> 60.2 ms` across 12,500 chunks) with 0 token diffs across 436 source files and automatic pure-JS fallback.
- **420x Faster Native $O(N^2)$ Jaccard Consolidation & MMR Lexical Similarity**: FxHash `u32` string-interned sorted token sets paired with a 128-bit bloom-filter pre-screen (`consolidateDuplicatesNative`, `lexicalSimilaritiesNative`), cutting 2,000-memory pairwise deduplication from **`3,759.9 ms` to `8.94 ms`**.
- **Unrolled SQ8 SIMD Dot Product & Zero-Copy N-API Vectors**: 8-lane unrolled `i32` SQ8 cosine scoring in `compact.rs` and zero-copy `.as_ref()` `Float32Array` reads in `lib.rs`, plus $O(1)$ prefix-sum chunker range scans (`chunker.mjs`) and precompiled literal-screened secret rules (`sensitive.mjs`).

## What's New in v1.2.0 (Cordis Lifecycle, Lossless Expansion & `billion-context` Synergy)

- **Prefix-Cache-Safe Turn-1 Auto-Bootstrap**: Automatically attaches scoped working memory once on the first user turn via DSH Cordis `llm/stream` (skipping unseeded subagents and auxiliary host calls, and keeping byte-identical prefix stability across subsequent turns). Set `DSH_MEMORY_AUTO_CONTEXT=0` to disable.
- **Two-Stage Lossless Expansion & `toFile` Bypass**: `memory_search` returns exact `id` / `chunkId` (`mem_*` or `file:*#n`). Call `memory_recall(id=...)` to expand full untruncated source chunks or evidence, or pass `toFile=true` to materialize large records to disk without polluting the conversation prefix cache.
- **Native `/memory` Slash Command & Compact Tool Mode**: Run `/memory status`, `/memory context [scope]`, `/memory list [scope]`, `/memory search <query>`, `/memory index <absPath>`, `/memory consolidate [apply]`, or `/memory vectorize` directly in DSH. Set `DSH_MEMORY_TOOL_MODE=compact` to expose only the 6 core runtime tools to the model while keeping admin ops on `/memory`.
- **`billion-context` Coexistence Synergy**: Detects `billion-context` (`BILLION_CONTEXT_NATIVE=dsh` / `compress` tool) and activates pre-fold persistence guidance so verified root causes and decisions are saved to long-term SQLite before short-term turns are folded.
- **Prompt-Injection Fence & UTF-16 Surrogate-Safe Truncation**: Wraps Turn-1 bootstrap payloads in an explicit `<untrusted-memory>` data-only boundary (neutralizing nested/fullwidth/zero-width closing tags and `{{` interpolation anchors) and strips/avoids lone UTF-16 surrogates so truncated emoji or supplementary CJK text never triggers upstream `400 INVALID_REQUEST`.
- **Two-Width CJK + ASCII Credential Guard & Read-Side Masking**: Extends write-side fail-closed secret filtering across halfwidth/fullwidth tokens, Chinese password/key labels (`密码/口令/密钥`), JWTs, and credentialed DB/Redis URIs, paired with read/export-side `redactSensitive` masking.
- **Deterministic Write-Time Relative-Date Anchoring**: Automatically annotates relative expressions (`昨天`, `3天前`, `上周五`, `下周三`) outside code spans with exact `(YYYY-MM-DD)` calendar dates at save time.
- **First-Class `pitfall` Negative Memory, Auto-Merge Gate & Markdown Export**: Adds low-decay `kind="pitfall"` with optional `notApplicableWhen` scope boundaries, opt-in `dedupe=true` high-overlap (`>=0.92`) write-time auto-merge reinforcement, and human-readable Markdown handbook export via `/memory export [scope]` and the Web GUI **「长期记忆」** panel.
- **Temporal Supersede Annotations & SQLite BLOB Embedding Cache**: `memory_context` highlights recently superseded rules; `embed-cache-v1.sqlite` replaces thousands of `emb-*.json` files with lazy migration.

## Deployment modes

| Mode | Setup | Retrieval | Data path |
| --- | --- | --- | --- |
| Pure local SQLite FTS5 | Install the plugin and keep defaults | FTS5 / BM25 for workspace code and semantic memory; semantic records stay in the opt-in queue | Everything stays on this machine |
| Local Ollama with `.dshvec` | Set `DSH_MEMORY_SEMANTIC_EMBED_PROVIDER=ollama` and optionally `DSH_MEMORY_EMBED_PROVIDER=ollama`; run a local Ollama server such as `http://127.0.0.1:11434/v1` | Hybrid dense and BM25 retrieval with vectors in local `.dshvec` | Embedding requests and vectors stay on this machine |
| Remote MiniMax or OpenAI with optional Qdrant | Set `minimax` or `openai-compatible` with an API key; optionally set `DSH_MEMORY_VECTOR_BACKEND=qdrant` and `DSH_MEMORY_QDRANT_URL` | Hybrid retrieval; vectors live in local `.dshvec` or in Qdrant | Embedding input leaves the machine; raw text remains in local SQLite |

## Try two sessions

In a demo project, give the agent these two requests.

> Save a fact in scope demo under ipc.reply. The payload ID overwrote the request ID, so the caller ignored a successful reply. Use “IPC regression test” as evidence.

> Save a semantic lesson in scope demo under ipc.envelope. Keep correlation IDs separate from application data. Use kind procedural.

Start a new chat and ask **“Use memory_context for scope demo. Why did a successful write time out, and what should we check next?”** To inspect just the supporting evidence, ask for `memory_recall` with the exact scope and key.

| Record | Written by the current agent | Retrieval |
| --- | --- | --- |
| Fact | A confirmed observation with optional evidence | Exact key or full text |
| Semantic | A reusable explanation or procedure | Full text immediately, optional vector search after indexing |
| Workspace | Selected files indexed on request | File, symbol, heading or text, with freshness warnings |

```mermaid
flowchart LR
  A[Verified result] --> F[(SQLite facts)]
  B[Agent-written lesson] --> S[(SQLite lessons)]
  S --> Q[Durable queue] --> V[Optional vector index]
  F --> C[Next session]
  S --> C
  V --> C
```

The standalone bundle registers ten tools and agent guidance. The active agent chooses when to call them. It does not record conversations. The separate [host hooks](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/hooks/hooks.json) in the full repository add read-only startup context and background vector processing on hosts that support SessionStart and SessionEnd. DSH-only users can call the same operations with `memory_context` and `memory_vectorize_pending`.

## 中文快速上手

在 Windows x64 上安装 Node.js 24 和 DSH，运行上方安装命令，重启 Web 配置。没有 API Key 也可以使用本地全文检索。用下面两段话试一下。

1. **当前会话**　“请在 demo 项目保存事实，键为 ipc.reply。写入成功却超时，是因为业务 ID 覆盖了请求 ID，依据是回归测试。再把‘通信编号和业务数据应分开存放’保存为语义经验。”
2. **新会话**　“请调用 memory_context 读取 demo 项目的记忆，分开列出上次确认的根因和可复用的经验。”

只安装独立包时，记忆由当前 Agent 调用工具读写。使用同一个项目名作为 scope，避免跨项目混用。插件不读取聊天日志，不额外调用聊天模型。开启远程向量化前，请先核对下表的数据去向。

If this plugin saves you from repeating troubleshooting across sessions, consider giving the repository a Star or opening an Issue to share your use case. 如果这个插件帮你省下了跨会话重复排障的时间，欢迎给仓库点一颗 Star 或提 Issue 反馈使用场景。

## Tools

| Goal | Calls |
| --- | --- |
| Remember and verify | `memory_save`, `memory_recall`, `memory_list` |
| Resume a task | `memory_context`, `memory_search` |
| Index a workspace or pending lessons | `memory_index`, `memory_vectorize_pending` |
| Inspect, archive or forget | `memory_status`, `memory_consolidate`, `memory_forget` |

Set `memoryClass` to `fact` or `semantic`. By default, `convention` and `procedural` use semantic memory. Other kinds use facts. Use a stable `scope` and `key`. Updates retain previous versions, available via `includeHistory=true`. Debug entries expire after 14 days by default. Use `ttlDays=0` to keep a verified fix. Consolidation previews changes by default. Forgetting archives the active record unless you explicitly request `hard=true`, which deletes every version of that key.

## What leaves the machine?

| Setting | Default | Effect and data path |
| --- | --- | --- |
| `DSH_MEMORY_EMBED_PROVIDER` | `bigram` (local BM25) | Workspace embedding provider: `bigram`, `ollama`, `minimax` or `openai-compatible`. Remote providers send workspace chunks with file metadata and workspace queries |
| `DSH_MEMORY_SEMANTIC_EMBED_PROVIDER` | `bigram` (local BM25) | Semantic-memory provider with the same choices. Remote providers send saved semantic text, including eligible older entries, and memory queries |
| `ollama` provider option | Off | Connects to a local Ollama endpoint such as `http://127.0.0.1:11434/v1` with no API key; data stays on this machine |
| `openai-compatible` provider option | Off | With an API key, sends embedding input to the configured remote endpoint. With a loopback base URL and no API key, switches to keyless local mode automatically |
| `DSH_MEMORY_SEMANTIC_EMBED_BASE_URL` / `DSH_MEMORY_SEMANTIC_EMBED_MODEL` | Shared `DSH_MEMORY_EMBED_*` values | Override the base URL and model for semantic memory independently from workspace indexing |
| `DSH_MEMORY_VECTOR_BACKEND` | `dshvec` (local file) | When set to `qdrant`, normalized vectors and chunk/memory IDs are stored in Qdrant (`DSH_MEMORY_QDRANT_URL`, optional `DSH_MEMORY_QDRANT_API_KEY` and `DSH_MEMORY_QDRANT_COLLECTION_PREFIX`); raw text remains in local SQLite |

Both provider variables accept `bigram`, `ollama`, `minimax` or `openai-compatible`. Set the corresponding credential in your environment. MiniMax uses `MINIMAX_CN_API_KEY`. OpenAI-compatible endpoints use `DSH_MEMORY_EMBED_API_KEY` or `OPENAI_API_KEY`; a loopback `openai-compatible` endpoint without a key runs locally. Base URL and model overrides are shared across providers, and the semantic variables above override them for memory independently. Check both routes before processing pending records. A combined search can send a query to both providers. Use `mode=bm25` for local search.

The SQLite database, audit trail, vectors and cache live under `~/.dsh/memory` by default. Set `DSH_MEMORY_DIR` to a private local directory to isolate a profile. Scopes organize results within a shared database. They do not enforce access permissions. The sensitive-string filter catches common credential formats but cannot detect all confidential data. Save concise, redacted observations and index only directories you intend to share with the agent.

## Troubleshooting and removal

- **Tools missing** — check `dsh --profile web --dump-config` for `@dsh-agent-toolchain/dsh-memory`, then restart the same profile.
- **Pending vectors** — local mode keeps lessons searchable with FTS5. After opting in, run `memory_vectorize_pending` and check the pending and blocked counters.
- **Remove the plugin** — run `dsh plugin --profile web remove @dsh-agent-toolchain/dsh-memory`. Your local database stays on disk.

## Build and verify

From the [repository root](https://github.com/lemonmmice/dsh-agent-toolchain) on Windows x64 with Node.js 24, stable Rust and Visual C++ build tools, run the following commands. The package test installs the tarball in a temporary directory and reopens saved records in a fresh process.

```powershell
npm ci
npm ci --prefix mcp --omit=dev
npm run build:memory-store
npm run test:memory
npm run check
npm run package:dsh-memory
npm run test:dsh-memory-package
```

For other MCP clients, see the [MCP setup guide](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/mcp/README.md). The [retrieval evaluation](https://github.com/lemonmmice/dsh-agent-toolchain/blob/main/docs/memory-architecture.md) documents the dataset, simulated embeddings and limitations.
