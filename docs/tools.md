# Every tool, at a glance

72 tools, all generated from [`lib/tool-registry.mjs`](../lib/tool-registry.mjs) so the DSH plugin
face and the MCP face cannot drift apart. `Read` = the registry marks it read-only (safe to call with
no permission); `Write` = it can change something — a file, a process, a client window, a running
capture — and therefore carries the gate described in
[docs/ui-drive-safety-boundary.md](./ui-drive-safety-boundary.md) (UI actions additionally require
`allowSideEffects=true`).

> Two faces, one registry: the `capture_*` family is named `api_capture_*` on the DSH face (the eight
> aliases in [`lib/tool-aliases.mjs`](../lib/tool-aliases.mjs)); every other name matches. Parity is
> enforced by the shared registry, not by discipline.

## Orientation — start here

| Tool | | What it does |
| --- | --- | --- |
| `toolchain_status` | Read | Environment self-check: is the target client running, is a source root configured (that is what decides whether you get `file:line`), are the dump/trace tools present, are you admin. Every value is reported **with its source**, and things it cannot check are reported as unchecked. |
| `toolchain_job` | Write | Read a long-task status/result or request cancellation by `jobId`; accepted is not completed and unknown side effects are never replayed. |

## Developer utilities

| Tool | | What it does |
| --- | --- | --- |
| `dev_docs_search` | Write | Resolves a public Context7 library documentation ID; the query may leave the machine. |
| `dev_docs_read` | Write | Reads one focused public documentation topic by library ID; private source and credentials are excluded. |
| `dev_vision_diff` | Write | Compares two local PNGs and writes bounded diff evidence. |
| `dev_plugin_check` | Write | Checks installed plugin metadata without installing or executing package scripts. |
| `dev_status` | Read | Reports optional development backend discovery. |
| `dev_csharp` | Write | Runs the configured C# development backend when available. |
| `dev_logs` | Read | Reads bounded local development logs. |
| `dev_skills` | Read | Lists available development skills and their metadata. |
| `dev_read` | Read | Reads a bounded workspace file under the configured development root. |
| `dev_edit` | Write | Applies an explicitly authorized, hash-bound exact text edit inside a workspace. |

## Harness² — controlled improvement

| Tool | | What it does |
| --- | --- | --- |
| `harness_trial` | Write | Runs or inspects a bounded single-round Propose–Probe–Compose trial from a local JSON config; frozen machine checks decide adoption and unknown effects are never replayed. |
| `harness_experience` | Write | Queries or exports scoped Harness² lessons and records evidence-backed validate/retire transitions; proposed entries require explicit opt-in and model confidence alone cannot promote a lesson. |

## Build

| Tool | | What it does |
| --- | --- | --- |
| `build_run` | Write | Runs MSBuild or `dotnet build` and returns structured errors (`file/line/col/code/message`). Incremental by default; `Rebuild` for a clean full build; can run in the background. |
| `build_status` | Read | Last build result: target, duration, error count, log path. |
| `build_errors` | Read | Re-parses errors/warnings out of the **last** build log — and says so, because "last" is not necessarily "yours" when several agents share a machine. |
| `build_compile_check` | Read | Whether one source file is actually **in the compilation set**. Legacy projects do not auto-include new files, so "0 errors" can coexist with "your file was never compiled". Three states: in, not in, or **cannot tell** (unevaluated conditions, missing or ambiguous inputs). It reads the project files statically; it is not an MSBuild evaluation. |

## UI — observe (read-only)

| Tool | | What it does |
| --- | --- | --- |
| `ui_observe` | Read | The read-only entry point: `find` / `read` (real values of inputs) / `state` (window + focus + interactive controls) / `windows` / `waitfor` / `expectwindow` / `expecttext` / `waitany` / `shot`. |
| `ui_state` | Read | One-step snapshot of "what is on screen": focus, interactive controls with `#index`, AutomationId, enabled flag and the real value of inputs. |
| `ui_windows` | Read | All top-level windows of the target process **plus nested window elements inside the main window** — the login/modal dialogs that never appear in a top-level list but do cover your controls. |
| `ui_tree` | Read | In-process visual tree: real control types, Name, AutomationId, DataContext type. Falls back to a UIA hierarchy dump when the injector is unavailable — and says which one you got. |
| `ui_status` | Read | Process and window existence only (running / PID / title / geometry). Deliberately **not** a statement about what is inside, or whether it is responsive. |
| `ui_live` | Write | Starts a background loop that keeps capturing window frames so the agent can *see* the UI change; not foreground-stealing, does not restore a minimised window. |

## UI — act (gated)

| Tool | | What it does |
| --- | --- | --- |
| `ui_act` | Write | One real action: `click` / `setvalue` / `key` / `type` / `drag` / `pattern` (invoke the UIA pattern the element actually exposes) / `scroll` / `selecttext` / `clickat`. Requires `allowSideEffects=true`; values are read back and verified. |
| `ui_drive` | Write | The full single-step driver, same gate as `ui_act`, plus read actions and per-action waits. |
| `ui_flow` | Write | A step sequence with assertions, evidence and screenshots, executed in one process; emits `replay.json`. |
| `ui_jev` | Write | Jev-driven UI decisions: sends a **sanitized** control list to Jev, which picks one bounded candidate, then the same deterministic executor and gates perform it. Every action is guarded by `requireUnique` (exactly one match) and a drift gate (window handle + element rectangle), so a decision made a second or two ago cannot land on a screen that has since changed. It stops rather than retries on low confidence, deferral, ambiguity or drift — and reports how many controls it could not address at all. |
| `ui_replay` | Write | Replays a `ui_flow` recording, re-checking application identity and authorisation. |
| `ui_launch` | Write | Starts the target client and waits for its main window. `force=true` kills a running instance first — do that **only after** capturing the evidence you cannot get back. |

## Performance and hangs

| Tool | | What it does |
| --- | --- | --- |
| `perf_probe` | Write | Measures UI-thread message-pump latency (P50/P95/P99 + over-threshold stall events). **Only** the UI thread; each report prints what the method cannot see. |
| `perf_report` | Read | The last probe report, with its own timestamp and a staleness warning. |
| `perf_dump` | Write | Takes a full dump of the current moment and analyses it: UI-thread managed stack + top lock holders, with source mapping when a source root is configured. |
| `perf_analyze` | Read | Runs the ClrMD analysis over an existing dump. |
| `perf_heap` | Read | Managed-heap type statistics (count + bytes) for leak screening — heap only, and it says so. |
| `perf_gcroot` | Read | GC-root retention paths: **who is keeping this object alive**, layer by layer. |
| `perf_trace` | Write | ETW sampling: `start` → reproduce → `stop`/`run`. Optional parallel CLR, allocation and JIT-method sessions. |
| `perf_hotstacks` | Write | Hottest functions plus a butterfly view (callers ⟷ callees) from a trace — the answer to "what keeps calling this". |
| `perf_flame` | Write | CPU flame graph (self-contained HTML + folded stacks) from a trace. |
| `perf_allocflame` | Write | Allocation flame graph: who is creating GC pressure. |
| `perf_clrevents` | Write | GC counts/pauses, managed heap and lock contention summarised from a CLR-enabled trace. |
| `perf_uifreeze` | Write | UI-freeze view (how many freezes, how long each, which managed call chain) in the style of dotTrace/PerfView. |
| `perf_breakdown` | Write | Offline CPU samples by explicit PID/TID, time window and literal method groups; bounded summary plus timeline report. Inclusive groups overlap; counts and sample spans are not execution durations. Writes isolated analysis artifacts, never operates the target UI. |
| `perf_clean` | Write | Deletes large evidence (`.dmp`/`.etl`) after listing what would go; `confirm=true` required. |
| `hang_run` | Write | Starts hang **monitoring** (it never clicks). When the hang happens it collects an evidence pack automatically. |
| `hang_status` | Read | Is monitoring running — pid, exit code, log tail. |
| `hang_stop` | Write | Stops monitoring; collected packs are kept. |
| `hang_packs` | Read | Lists evidence packs (newest first) with dump size, screenshot presence and analysis state. |
| `hang_pack` | Read | Full contents of one pack: summary, timeline, process info, net-trace tail, tool logs. |
| `hang_analyze` | Write | Managed thread stacks from the pack's dump, mapped to project source when a source root is configured. |
| `hang_delete` | Write | Deletes evidence packs locally and irreversibly; requires `confirm=true`. |

## Network capture and HTTP

| Tool | | What it does |
| --- | --- | --- |
| `capture_start` | Write | Starts live capture by tailing the client's System.Net trace log — and says up front whether that log exists, instead of looking like it is capturing. |
| `capture_status` | Read | Whether capture is running, how big the trace log is, how many records were parsed, whether caller attribution is available, and a duplicate-write self-check. |
| `capture_stop` | Write | Stops capture (and says that subsequent queries return history, not live traffic). |
| `capture_query` | Read | Queries the capture store: method, host, status, duration, size, body, caller attribution, errors, time range. |
| `capture_append` | Write | Appends records to the store (used when importing traffic from an external tool). |
| `capture_rules` | Write | AutoResponder rules for traffic that passes through the local proxy or transparent interception: one-step mocks (`{}`, `[]`, emptied lists, the last real response, 500, 404, slow, timeout, reset, a custom body), Map Local / Map Remote and scripted rewrites, list / get / enable / disable / remove / clear, and rule-file export / import. A mock's result says whether its URL can be reached right now. |
| `capture_intercept` | Write | Transparent interception for clients that ignore proxy settings: `start` points the chosen domains at a loopback address in the system hosts file (directly when the host is elevated, otherwise through a UAC prompt) and forwards to the real servers, so rules and latency apply; a SYSTEM scheduled task removes the block on reboot or when the listener is gone. `stop` restores hosts first, then drains open connections. Windows only. |
| `capture_netsim` | Write | Global latency and weak-network simulation for traffic through the plugin: request and response delay, jitter, up/down bandwidth limits, presets (`modem`, `2g`, `3g`, `weak-4g`, `high-latency`, `slow-api`), optional host or URL filter. Values persist; the switch resets to off when the host restarts. |
| `http_request` | Write | Sends an HTTP request from the host (no browser CORS) and returns status, headers, body and duration. `{{variables}}` in the URL, headers and body are filled from the API-debug panel's active environment (or `environment`); unknown names are sent unchanged and listed. |
| `http_collection` | Write | The API-debug panel's collections, environments and collection runner: `list` / `get` saved requests, `save` a request with declarative assertions and variable extraction, read or write an environment (`env`), and `run` a collection, folder or request with iterations and data rows. Per-request assertion results come back; only `outcome=pass` means everything passed. |

## Memory (cross-session)

| Tool | | What it does |
| --- | --- | --- |
| `memory_index` | Write | Indexes a directory into SQLite FTS5 + a Rust vector store with two-level incremental skipping (mtime/config, then content sha256); deleted files are swept in the same batch and sensitive files are skipped fail-closed. |
| `memory_search` | Read | Hybrid retrieval (dense + BM25 via RRF, cognitive activation, MMR); hits carry `sourceType`, line ranges, symbol/heading metadata and `scoreBreakdown`. `mode` is `hybrid` / `vector` / `bm25`; bigram or an unavailable remote embedder degrades to BM25 with `fallbackReason`. |
| `memory_save` | Write | Stores a scoped cognitive memory (`fact` / `convention` / `decision` / `debug` / `procedural`); same key + scope forms a supersede chain, and near-duplicate different keys are reported as `potentialConflicts`. Refuses content that looks like a secret. |
| `memory_recall` | Read | Reads one active memory back, with metadata and an `expired` flag; `includeHistory=true` follows the supersede chain. |
| `memory_forget` | Write | Soft-archives the active row by default (history and audit retained); `hard=true` physically deletes every version of the key. |
| `memory_status` | Read | File/chunk/memory counts, kind/status distributions, vector store sizes, **and which embedding backend is in use** — because that decides whether content leaves the machine. |
| `memory_list` | Read | Lists memories by scope / kind / tag / status without knowing the key, with expiry metadata. |
| `memory_context` | Read | Assembles pinned/convention/procedural, query-relevant and activation-ranked memories under a strict token budget; over-budget items are omitted, never truncated. |
| `memory_vectorize_pending` | Write | Embeds already-saved semantic memories; never reads a transcript or creates memories. Remote MiniMax is opt-in, otherwise entries remain searchable through FTS5. |
| `memory_consolidate` | Write | Previews (default) or applies expiry archival, near-duplicate supersede and stale-debug pruning, recording every applied change in the audit trail. |

Saves accept optional `memoryClass`, `evidence`, `kind`, `reason`, `ttlDays`, `importance`, `confidence`, `tags`, `pinned` and
`supersedes`; debug memories default to 14 days of expiry, other kinds never expire. Status reports
per-kind/per-status and expired counts. Search hits include index time, line ranges and embedding
identity for newly indexed chunks. Indexing is `all-or-nothing` per file; the returned
`indexed`/`skipped`/`sensitiveSkipped`/`deleted` counts distinguish what actually happened.

## Optional layers

| Tool | | What it does |
| --- | --- | --- |
| `jev_decide` | Write | Optional advisory typed decision layer. Off the network unless `allowRemoteData=true`; never executes the selected action. |

---

**Reading the `Write` column correctly:** it is the registry's own classification, not a severity
scale. `perf_hotstacks` and `hang_analyze` are marked `Write` because they *produce files* (a report,
a cached analysis), not because they touch your client. The tools that actually change the world are
the destructive ones listed under Approval hints below. Of those, the `ui_act`-family, `perf_clean` /
`hang_delete` and `dev_edit` carry an explicit gate (`allowSideEffects`, `confirm`, `allowWrite` plus the
hash of the file that was read). The others, `capture_rules` and `capture_intercept` among them, have no
gate parameter; `capture_intercept` additionally needs a UAC prompt when the host is not elevated.

## Approval hints (MCP annotations)

Every tool carries MCP annotations from the same registry (`mcpAnnotations` in
[`lib/tool-registry.mjs`](../lib/tool-registry.mjs)): read-only tools send `readOnlyHint: true`; every
`Write` tool sends `readOnlyHint: false` plus an explicit `destructiveHint` and `openWorldHint`.
Clients use these for **approval**, not only for parallelism — Codex's default `auto` mode for custom
servers (upstream `requires_mcp_tool_approval`) treats a *missing* `destructiveHint` or
`openWorldHint` as `true`, so before this every `Write` tool asked for approval, and writing a flame
graph looked exactly as dangerous as deleting every evidence pack.

- **No approval needed** (local, additive — new evidence or append-only records): `ui_live`, `perf_probe`,
  `perf_dump`, `perf_trace`, `perf_hotstacks`, `perf_flame`, `perf_allocflame`, `perf_clrevents`,
  `perf_uifreeze`, `perf_breakdown`, `hang_run`, `hang_stop`, `hang_analyze`, `capture_start`,
  `capture_stop`, `capture_append`, `capture_netsim` (only slows traffic through the plugin; it resets to
  off when the host restarts), `memory_save`, `dev_csharp`, `dev_vision_diff`.
- **Approval** — destructive: `build_run` (`killClient`), `ui_launch` (`force`), the `ui_act` family
  (`ui_act`, `ui_drive`, `ui_flow`, `ui_replay`, `ui_jev`: real clicks/typing; also open-world),
  `perf_clean`, `hang_delete`, `memory_forget`, `dev_edit`, `toolchain_job` (cancellation),
  `harness_experience` (validate/retire), `harness_trial` (runs an executor; also open-world), and
  `http_request` (any method; also open-world), `http_collection` (`run` sends saved requests; also
  open-world), `capture_rules` (changes what the client receives) and `capture_intercept` (edits the
  system hosts file and registers a SYSTEM scheduled task).
- **Approval** — open-world only: `memory_vectorize_pending`, `memory_index` (chunks leave the machine when a remote embedding backend
  is configured), `jev_decide` (remote data when `allowRemoteData=true`), and `dev_docs_search` /
  `dev_docs_read` / `dev_plugin_check` (the query or package lookup leaves the machine).

These are hints, not authorisation: `allowSideEffects`, `confirm`, the kill switch and the policy table
still gate exactly the actions they gated before. For destructive tools without a gate parameter, such as
`capture_rules` and `capture_intercept`, the hint is what makes an MCP client ask first. The classification lives in `lib/tool-registry.mjs`, which encodes the upstream approval rule so a new tool is never left unclassified and a dangerous one is never auto-approved.
