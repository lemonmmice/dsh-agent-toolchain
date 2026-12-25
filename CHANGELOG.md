# Changelog

All notable changes to dsh-agent-toolchain are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Compatibility: see [docs/compatibility.md](./docs/compatibility.md).

## [Unreleased]

### Added

- **Harness Security & Loop Governance (`P0` Unicode Sanitization, `P1` Polling-Immune `StuckDetector` & Typed Event Stream, `P2` Pinned-Tool Workflow Skills)** — distills battle-tested mechanisms from `aaif-goose/goose` (`v1.64`, Operation Pale Fire + Recipes) and `OpenHands/software-agent-sdk` (`v1.73`, Event Stream + `StuckDetector`) while closing upstream blind spots:
  - **P0 Invisible Unicode Smuggling & Trojan-Source Sanitizer (`lib/unicode-safety.mjs`)**: strips Unicode Tags (`U+E0000..U+E007F`), non-IVS/chained Variation Selectors Supplement (`U+E0100..U+E01EF`), Bidi overrides/isolates (`U+202A..U+202E`, `U+2066..U+2069`, `U+061C`), non-Emoji zero-width characters (preserving legitimate `👩‍💻` ZWJ sequences and single CJK IVS ideographs), and invisible operators across `dev_skills`, `dev_read` (preserving raw disk SHA-256 for `dev_edit`), `dev_logs`, `dev_docs_read`, and `dsh-memory` (hard-rejecting hidden chars in contract identifiers `UNICODE_TAGGED_CONTRACT` and sanitizing before secret scanning so zero-width-split tokens cannot bypass credential gates).
  - **P1 Polling-Immune Two-Stage `StuckDetector` & Privacy-Safe Event Stream (`lib/stuck-detector.mjs`, `lib/tool-trace.mjs`, `lib/harness/executor.mjs`)**: upgrades `tool-trace.jsonl` with monotonic `seq`, `eventId`, `agentTurn`, key-sorted SHA-256 `argsHash`, and timestamp-scrubbed `resultDigest` (zero plaintext arg/output leakage); enforces two-stage Nudge (`loopWarning` at 3 errors / 4 identical observations / 6 alternating oscillations) followed by preflight `STUCK_LOOP_DETECTED` circuit-breaking with 60s cooldown auto-recovery and `progressToken`/`inProgress` polling immunity (preventing OpenHands `#7082` false aborts on running builds/jobs); auto-ingests tool-call event summaries into `harness_trial` trajectories.
  - **P2 Pinned-Tool Workflow Manifests & Pre-Run Visualization (`lib/workflow-skills.mjs`, `skills/*/SKILL.md`, `scripts/check.mjs`)**: adds strict `recommended_profile`, `allowed_tools`, and `side_effect_tools` frontmatter across all 5 bundled workflow skills (`dsh-hang-triage`, `dsh-perf-triage`, `dsh-ui-self-check`, `dsh-build-check`, `dsh-api-capture`), rejects unknown frontmatter keys (`UNKNOWN_SKILL_FRONTMATTER_KEY`, preventing Goose `#14471` silent drops) in `scripts/check.mjs`, renders pre-run side-effect banners in `dev_skills`, and enforces optional `DSH_WORKFLOW_SKILL` runtime tool pinning at the MCP call chokepoint without mutating `tools/list`.

## [dsh-memory-v1.4.0] — 2026-12-24

### Added

- **`@dsh-agent-toolchain/dsh-memory@1.4.0`** — distills four pure-Node, zero-dependency capabilities from `basic-memory` v1.0 and `graphiti` core 1.0.1 while immunizing against real production temporal edge cases:
  - **Section & Line-Range Recall Slicing (`section-slice.mjs`)**: `memory_recall` gains `section`, `lines` (`"10-50"`, `"50-"`), and `maxTokens` with continuation cursors (`hasMore`, `nextStartLine`, `continueHint`), code-fence immunity, literal `/` heading priority (`"CI/CD"` vs `"Parent/Child"`), `[N]` duplicate heading disambiguation, and SQLite chunk reconstruction fallback when workspace files move.
  - **Bi-Temporal Validity & Soft-Deadline Guardrails (`temporal-guard.mjs`)**: wires `validFrom` / `validTo` end-to-end on `memory_save`, keeps future `validTo > now` active, clamps `old.valid_to = min(old.valid_to, closeAt)` monotonically on supersede/archive (`#2012`), discounts future `validFrom > now` rules (`0.75x`, `[⏳待生效]`), and prevents soft task/milestone deadlines (`"by the end of Q3"`, `"周五前完成"`) from triggering accidental `ttlDays` self-expiry (`#2366`).
  - **Complete 4-Hint MCP `ToolAnnotations` & Schema-Generated `SYNOPSIS` Manuals**: emits explicit boolean `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` across all 72 registered tools (enforced by `scripts/check.mjs`), plus `/memory man [tool]` auto-generated from `lib/tool-registry.mjs`.
  - **Read-Only `memory://` MCP Resources**: registers `memory://status`, `memory://man`, `memory://man/{tool}`, `memory://context/{scope}`, `memory://export/{scope}`, and `memory://item/{scope}/{key}` on `mcp/server.mjs` with read-side credential redaction.

## [0.4.0] — 2026-12-23

### Added

- **`@dsh-agent-toolchain/dsh-memory@1.3.0` & Full-Suite Rust Native Hot-Path Acceleration** — moves CPU-bound tokenization, pairwise deduplication, XML trace parsing, and Windows UIA/screenshot paths into static-CRT (`+crt-static`) Rust binaries:
  - `dsh-memory` (`memory-store.node`): single-pass UTF-16-capped CJK/camelCase batch tokenizer (**15.3x** faster tokenization, **6.5x** faster 500-file ingestion), FxHash `u32` string-interned + 128-bit bloom-filter $O(N^2)$ Jaccard deduplication (**420.6x** faster on 2,000 memories: `3,759.9 ms -> 8.94 ms`), 8-lane unrolled `i32` SQ8 dot product, zero-copy `Float32Array` N-API reads, $O(1)$ prefix-sum chunker range scans, and precompiled sensitive-token scanners.
  - `dsh-perf` (`trace-fold.node`): zero-heap-allocation `Addr::U64(u64)` stack address fast path in `fold.rs` plus `memchr` zero-regex batch & streaming `tracerpt` CLR GC and JIT rundown XML parsers (`xml.rs`).
  - `dsh-ui-drive` (`dsh-toolchain.exe`): kernel Win32 `EnumWindows` top-level window pre-filtering (`8.88 ms` warm session vs `234.3 ms` PowerShell cold floor), native Win32 GDI `PrintWindow`/`BitBlt` PNG window screenshot (`screenshot.rs`), container scoping (`inAid`/`inName`), case-insensitive `match` regex, and in-process `waitfor` polling.

- **`@dsh-agent-toolchain/dsh-memory@1.2.0`** — adds Prefix-Cache-safe Turn-1 working-memory bootstrap via DSH Cordis `llm/stream` wrapped in an `<untrusted-memory>` prompt-injection fence with UTF-16 surrogate-safe truncation (`prompt-safety.mjs`), two-width CJK/ASCII credential detection plus read-side `redactSensitive` masking (`sensitive.mjs`), deterministic write-time relative-date `(YYYY-MM-DD)` anchoring outside code spans (`reldate.mjs`), a low-decay `pitfall` negative-memory kind with `notApplicableWhen` scope boundaries, opt-in `dedupe=true` write-time high-overlap (`>=0.92`) auto-merge reinforcement, human-readable Markdown export (`/memory export [scope]` & Web GUI export), two-stage lossless chunk/memory expansion (`id`/`chunkId` + `toFile=true`), native `/memory` slash commands with `DSH_MEMORY_TOOL_MODE=compact`, `billion-context` coexistence synergy detection, temporal supersede annotations, a DSH Web GUI sidebar panel (`exports["./client"]`), an SQLite BLOB embedding cache (`embed-cache-v1.sqlite`), and a `worker-service` `_workerRequestId` correlation fix.
- **`@dsh-agent-toolchain/dsh-memory@1.1.0`** — adds a pluggable vector backend with local `.dshvec` by default and optional `qdrant` REST v1 (UUID v5 point IDs, payload keyword pre-filtering, and automatic fingerprint reindexing when the backend changes). Embeddings now support keyless local `ollama` and loopback `openai-compatible` endpoints, with `env-fallback` resolution for user-level environment variables. `memory_status` distinguishes the pure-local deferred queue (`deferred_local`) from queued vectors, and the repository gains a Windows CI workflow on `main` plus automatic release asset attachment.
- **Standalone `@dsh-agent-toolchain/dsh-memory@1.0.0` package** — adds a self-contained DSH bundle archive and Windows x64 release workflow. It includes the native vector module, vendors its shared-module closure, registers the plugin in the web profile, and has a clean-install smoke test. Release builds remap checkout/Cargo paths and omit MSVC PDB references from the shipped binary.
- **Structured fact and semantic memory classes** — exact facts carry evidence in SQLite and never receive dense vectors; reusable semantic memories have a durable vectorization queue and are loaded alongside facts at session start. Remote embeddings default off, and `memory_vectorize_pending` only sends already-saved semantic text when the MiniMax provider is explicitly selected.
- **Semantic embedding IPC correlation fix** — process-service request IDs now use a reserved envelope field, so domain IDs such as memory IDs cannot overwrite reply correlation and leave successful vector writes waiting until timeout.

- **`dsh-memory` v1.0: structured index and cognitive memory** — SQLite WAL + FTS5 for
  files/chunks/memories/audit, plus a Rust `CompactVectorStore` (`.dshvec`, f32 or SQ8, CRC32 and
  atomic publish). Indexing is two-level incremental (mtime/config, then content sha256), deleted
  files are swept in the same vector batch, and sensitive files are skipped fail-closed. Retrieval
  is hybrid (dense + BM25 via RRF) with cognitive activation and MMR per-file capping; every hit
  carries `sourceType`, line ranges, symbol/heading metadata and an explainable `scoreBreakdown`.
  Memories gain five kinds, a supersede chain, an audit trail, write-time conflict warnings,
  `memory_list` / `memory_context` / `memory_consolidate`, strict-token-budget working-memory
  assembly and a read-only SessionStart injection. The embedding provider now supports
  OpenAI-compatible endpoints besides MiniMax, keeping `db` / `query` asymmetry in its cache.
- **Transparent interception in `dsh-api-visualizer`** — for desktop clients that ignore every proxy
  setting. `capture_intercept` points chosen domains at a loopback address through a marked block in
  the system hosts file, terminates TLS there with the plugin's local CA and forwards to the addresses
  resolved before the change, so mock rules, breakpoints and latency apply to that client. A SYSTEM
  scheduled task removes the block on reboot or when the listener is gone; stopping restores hosts
  first and drains open connections before closing the listener.
- **AutoResponder upgrades** — `capture_rules` one-step mocks (`{}`, `[]`, emptied lists, the last real
  response, 500, 404, delay, hang, connection reset), Map Local / Map Remote, scripted rewrites of real
  responses (`set data.list = []`), per-rule latency and bandwidth, rule export/import, and request /
  response breakpoints. `capture_netsim` adds global latency and weak-network presets.
- **Custom filters** — a condition builder over URL, host, status, process, headers, bodies, timing and
  more, with saved, importable presets; `capture_query` accepts `filter` / `conditions`. Proxy and
  intercept records carry the originating process (`clientProcess` / `clientPid`) looked up from the
  local TCP connection.
- **AI export** — `POST /records/export-ai` writes a Markdown digest of the matching records (summary,
  per-endpoint stats, slowest and failed requests, a timeline with bounded bodies).
- **Per-client capture stores** — with a `capture-clients.json` in the capture root, records are kept
  per desktop client and the active store follows the client the user starts (or one locked in the
  panel); rules, certificates, interception state and filters stay shared.
- **`dsh-postman` workspace on the host** — collections (with nested folders), several named
  environments, an active environment and global variables now live in `<store>/workspace.json`
  instead of browser `localStorage`, so the panel, `http_request` and the new `http_collection` tool
  share them. Writes take a cross-process lock and replace the file atomically, keeping the previous
  version as `workspace.json.bak`; a damaged file is never silently treated as empty. Data from the
  old browser storage is moved over once, on first open.
- **Variables** — `{{name}}` resolves with the precedence run-only extracted values > data row >
  environment > collection > globals, supports nesting and dynamic values (`{{$guid}}`,
  `{{$timestamp}}`, `{{$timestampMs}}`, `{{$isoTimestamp}}`, `{{$randomInt}}`); unknown names are
  sent unchanged and reported. `http_request` resolves them from the active environment (or
  `environment`).
- **Assertions and extraction** — each saved request can carry declarative assertions (status code,
  JSON path, header, body text, duration) and extraction rules (JSON path, header, body regex, status
  → variable, written to the environment, collection, globals or only the current run), so a login
  token can feed the requests after it. No user scripts run on the host.
- **Collection runner** — runs a collection, folder or single request in order with iterations,
  CSV / JSON data rows, a delay, stop-on-failure and cancellation; reports per-request assertion
  results and saves the report under `<store>/runs/`. HTTP(S) only; WebSocket / TCP / gRPC items are
  reported as skipped. Available in the panel and as `http_collection` (`list` / `get` / `run` /
  `save` / `env`) on both the DSH and MCP surfaces.

### Changed

- **`dsh-memory` storage layout changed** — data now lives in `memory-v2.sqlite` and
  `vectors/*.dshvec`; the old `kv.jsonl` / `kv.sqlite` is imported read-only once (the source files
  are never modified), and the old JSONL vector store is no longer written.
- **Sort view and table view show every field** — the `dsh-api-visualizer` sort view and the
  `dsh-postman` table view list every field of the row objects in the API's field order, instead of a
  name column plus at most four rate-like columns. The rank and name columns stay frozen while the
  table scrolls sideways. The name column comes from a name-like key (`stockName`, `strategyName`,
  `title`) or a code-like key, and is left out rather than guessed from the first short string.
  Missing fields, `null`, empty strings and nested values are shown as such, and the 150-column /
  300-row caps are stated.
- **Sort view width is adjustable** — a splitter between the response body and the sort view drags
  left and right (arrow keys, Home and End work too; double-click restores the default 42%). The
  width is saved with the panel preferences.

### Fixed

- **Every agent turn failed once `dsh-postman` was loaded** with `malformed prompt variable
  reference "{{变量}}" in section "plugin:postman"`. The DSH host renders each plugin's system-prompt
  section as a template before every turn, and the postman guidance (since the workspace release)
  mentioned its own double-brace placeholder syntax with a Chinese name, which the host rejects. All
  nine plugin sections are now registered with `interpolate: false`, the postman guidance describes
  the placeholder rule in words, and `npm run check` fails on a prompt registration without the flag.
- **Sort view and table view show numbers as the API sent them.** Any number in a rate-named field
  used to be multiplied by 100, but many APIs already send percent units (`1.25` for +1.25%), which
  came out as `+125.00%`; timestamps in such fields turned into huge percentages too.
- `scripts/deploy-plugins.mjs` no longer exits with `ReferenceError: stale is not defined` on a real
  deploy. The 2026-11-04 cleanup removed the test-copy list but left the loop that deleted those
  copies, so the script crashed after copying the shared `lib/` and before writing the deploy stamp.
  The loop is gone; deploying never deletes files from the profile.
- `npm run demo` exited with code 1 even when every step passed (`verdictValue is not defined`): the
  2026-11-04 removal of `verify_report` left the final exit check reading the deleted verdict. The exit
  code now follows the steps alone.

## [0.3.0] — 2026-11-11

Breaking for MCP clients: `verify_report` and the four `failure_*` tools are gone, and the Stop
hook no longer runs (see Removed). Repository history was rewritten on 2026-11-11 to remove private
references, so commit hashes from before that date no longer match.

### Added

- **Harness² single-round improvement loop** — `harness_trial` runs a bounded Propose–Probe–Compose
  trial after Google Research's Harness² (arXiv:2610.14224): candidates run in isolated workspaces
  and a frozen verification contract decides adoption. Candidates cannot overwrite declared
  deliverables or verifier targets, can be limited to an editable surface (the `guidance` preset
  covers skills and tool guidance), and get one retry with the rejection reason; the result records
  how similar the candidates were (line-level Jaccard, observation only). `harness_experience` keeps
  scoped lessons (`proposed` → `validated` → `retired`). A validated lesson is written as a project
  skill only after its frozen checks, and those of every lesson already applied in the same scope,
  pass again in a rebuilt workspace (fail-closed); checks that need the agent task's own runtime
  output are parked as `needs-reproduction`. Not yet evaluated on real tasks.
- **`dev_*` developer tools** (hosted by `dsh-build`) — `dev_csharp` (installed C# language server:
  definitions, references, implementations, hover), `dev_logs` (bounded local log search),
  `dev_skills` (installed .NET skills), `dev_read` / `dev_edit` (encoding-preserving read and
  hash-bound exact edit), `dev_docs_search` / `dev_docs_read` (public documentation via Context7),
  `dev_vision_diff` (PNG diff), `dev_plugin_check` (plugin metadata) and `dev_status`.
- **Background tasks** — long-running tools accept `asyncJob` and return a `jobId`; `toolchain_job`
  reads status/result or requests cancellation. Unknown outcomes are never replayed.
- **`perf_breakdown`** — offline CPU-sample breakdown of an ETLX/ETL/ETL.ZIP by explicit PID/TID,
  time window and literal method groups, with a bounded summary and timeline.
- **Optional Rust MCP runtime** (`npm run build:runtime`) — HTTP, background tasks and evidence
  publication without Node, with a lazy Node bridge for the rest of the catalog; the UIA worker
  reuses its COM session and control cache.
- **ui-drive** — warm status queries through the resident process; `waitAfter` confirms one
  post-condition after an action without a full snapshot; `targetRef` gives 30-second control
  references; `captureMode` (`print` | `screen`); coordinate steps in `ui_flow`.
- **Panels** — api-visualizer domain tree view and a plugin-deployment drift self-check; postman
  table view for list-shaped responses.
- `DSH_TOOL_PROFILE` narrows `tools/list` to selected domains (default: everything).

### Changed

- `ui_launch` no longer calls a vision model. The plugin produces screenshots only (`read_image` is the
  caller's job), the screenshot is taken by default (`includeScreenshot=false` skips it), and the
  `describe` / `allowSensitive` parameters are gone from `ui_launch`, `ui_drive` and `ui_observe` on both
  faces. `visualFallback` keeps its vision **locate** path. Measured on the real client (2026-10-14, cold
  start): the tool call went from ~49s to ~17.7s, and the tail **after** the main window appears from
  ~26s to **0.9s**.
- `ui_launch` readiness now means "the main window is **visible**", not merely "a window with the expected
  title exists": the status protocol reports `visible`, and a warm-status answer without a pid is treated
  as unknown instead of "running". Polling runs through the resident worker (~30ms per poll, 150ms
  interval) instead of one cold PowerShell per second.
- Screenshots carry `distinctColors` (24×24 sample of the captured bitmap). A frame with ≤2 colours is
  treated as *probably not rendered yet* and re-shot — this replaces the vision-model black-screen check
  that was removed with the description path.

### Removed

- The agent-callable closing verdict (2026-11-04): MCP tools `verify_report`, `failure_query`,
  `failure_stats`, `failure_record` and `failure_retract`, the Stop closing-verdict hook and the
  `dsh-closing-verdict` skill. `hooks/stop-gate.mjs` stays as a no-op so hosts with a cached
  reference do not fail. `dsh-verify` now hosts `toolchain_status`, `toolchain_job`,
  `harness_trial` and `harness_experience`. The failure corpus and the `lib/verify` engine remain
  as internal pieces: failures are still recorded automatically, and Harness² uses the engine.
- The test suite (`*.test.mjs`), smoke scripts and the CI workflow, together with the `test` /
  `smoke` / `verify` npm scripts (2026-11-04). `npm run check` remains the repo gate.

### Fixed

- `clickat` no longer fails with `window_identity_mismatch` after a login window is replaced by the
  main window in the same process.
- Trace capture teardown keeps its lease and running marker until every session is confirmed
  stopped, so an interrupted capture stays recoverable instead of leaving orphan ETW sessions.
- Remove application-specific names from public fixtures and examples. The repository reference
  scan now matches case-insensitive substrings and stores private terms as SHA-256 fingerprints,
  including the scanner itself in checks without printing the matched private text.
- `shotState` retries a **failed** screenshot (the window's first visible frame can fail) and reports the
  error instead of silently returning nothing.

## [0.2.0] — 2026-10-09

- Agent plugin packaging combines MCP, workflow skills and lifecycle hooks.
- Claude and Codex Stop hooks require a closing verification verdict.
- Tool annotations distinguish read-only, evidence-writing and destructive operations.
- Refusal filtering and recurrence tracking reduce failure-corpus noise.
- Producer versions survive host deployment and support scoped misjudgement retraction.
- Force restart keeps timeout diagnostics and current process-exit evidence.
- Memory entries gain provenance, kinds, reasons and explicit expiry.
- Optional control policies check resolved UI targets before actions and flows.
- Verification bundles retain bounded source evidence and hashes without changing verdicts.

### Added

- **Verification evidence bundles** — optional `bundle: true` writes a manifest, time-ordered
  source trace and bounded payload copies, with SHA-256 hashes, git context, explicit omissions
  and dump exclusion. Packaging errors do not change the adjudicated verdict.

- **Optional control-level UI deny policies** — validated examples, resolved-control matching,
  cold/warm executor checks, flow/replay preflight, structured refusal details and an offline
  policy checker. Policies remain disabled until explicitly configured.

- **Memory lifecycle metadata** — facts, conventions and debug findings carry reasons, producer
  provenance and optional expiry; recall stays read-only, status counts kinds and expiry, and new
  index chunks return indexing time and embedding identity. Legacy data remains readable.

- **Codex Stop adjudication** — rollout turn IDs, last-prompt fallback, literal nested patch calls
  and nested verification outputs feed the existing closing verdict; unknown formats fail open.

- **Version-scoped misjudgement retractions** — corpus hygiene accepts `--misjudge-sha` and
  `--misjudge-version`, defaults to a read-only preview, and leaves unversioned legacy records alone.

- **Deployed failure provenance identifies the toolchain** — only the toolchain package name
  supplies a checkout version; profile installs read version, commit and dirty state from the
  deployment stamp, with `source: deploy-stamp`, instead of trusting the profile package.

- **Force-restart uses the configured exit budget for asynchronous taskkill** — under load, the
  old fixed five-second timeout killed taskkill before it killed the target, and empty stderr hid
  the timeout. Native PID checks replace slow tasklist polling; final exit evidence is refreshed,
  timeout errors remain visible, and the configured wait is capped at 60 seconds.

- **The repository is now an agent plugin: MCP server + six workflow skills + three hooks in one
  install** — `.claude-plugin/plugin.json` (listed by `.claude-plugin/marketplace.json`) declares the
  MCP server through `mcp/launch.mjs` (installs the MCP SDK on first start; reads this machine's
  `DSH_*` settings from `~/.dsh-agent-toolchain/env.json`, which overrides inherited variables
  exactly like a registration's `env` block did — measured necessary: this machine's user-level
  variables target one client while the old registration overrode them with another), `skills/` holds
  six on-demand workflows (closing verdict, UI self-check, API capture, perf triage, hang triage,
  build/compile-set), and `hooks/hooks.json` wires three hooks. Validated with
  `claude plugin validate --strict`. The same layout is what upstream Codex reads as its alternate
  manifest location; that path is not verified end to end yet.

- **Closing-verdict gate (Stop hook)** — the bench pilot showed the whole evidence loop hangs on
  prompt injection: with guidance 6/6 runs closed through `verify_report`, without it 0/4.
  `lib/stop-gate.mjs` reads the turn from the Claude Code transcript; a turn that edited files and
  never called `verify_report` is stopped once (`decision: block`) with instructions; a turn whose
  verdict is not `pass` ends normally but the user sees the machine verdict, whatever the summary
  says. Fail-open by construction (unreadable transcript, unknown format, any error);
  Codex rollout support is included in this release. `DSH_STOP_GATE=warn|off` and
  `DSH_STOP_GATE_IGNORE` configure warnings and paths that do not count. A
  second stop (`stop_hook_active`) always passes.

- **Compile-set check on write (PostToolUse hook)** — writing a `.cs`/`.vb`/`.fs` that a legacy
  project provably does not compile gets an immediate warning naming the `<Compile Include>` to add
  (same judgement as `build_compile_check`; undecidable cases stay silent; once per file per session).

- **Session context (SessionStart hook)** — in a .NET repo, a few lines on what is connected and
  which process the UI/perf tools will act on, with a warning when the configured source roots do
  not contain the current directory (global config pointing at client A while the session is in
  repo B was invisible to the agent).

- **Every tool now carries explicit approval hints** — write tools used to send no annotations, and
  Codex's default `auto` mode treats a missing `destructiveHint`/`openWorldHint` as `true`, so all 32
  of them asked for approval alike. `lib/tool-registry.mjs` now classifies each one
  (`TOOL_EFFECTS`): 18 local/additive tools (new evidence, append-only records) no longer need
  approval there; `build_run`, `ui_launch`, the `ui_act` family, `perf_clean`, `hang_delete`,
  `memory_forget`, `http_request` and `verify_report` (`kind=gate` runs arbitrary commands) are
  destructive; `memory_index` and `jev_decide` are open-world. The shared registry ports
  the upstream approval rule and encodes both lists.

- **Failure records say who wrote them** — `producer` on every auto record and on
  `verify_report` reports: MCP client (clientInfo), host turn ids (Codex sends
  `_meta["x-codex-turn-metadata"]`, captured once at the dispatch chokepoint via AsyncLocalStorage),
  and toolchain version + commit sha (read from `.git` without spawning git). Bulk-retracting the
  verdicts of a verifier version later proven buggy (F-023) now has something to select on.

- **Fingerprints and recurrence counting in the failure corpus** — see Fixed below for why;
  `failure_stats.topRecurring` ranks repeated failures, `failure_query` rows carry
  `recurrences`/`lastSeenAt`. `scripts/corpus-hygiene.mjs` (dry run by default) withdraws the
  historical noise by retraction.

- **The loop is runnable as one command, against a sample app that ships in the repo** —
  every previous demo needed a private desktop client on the machine, which made the first
  five minutes unshowable: a reader could see the plugin table but never watch anything
  happen. `samples/DemoClient` is a throwaway WPF window (net10.0-windows) carrying stable
  AutomationIds, one button that blocks its UI thread for exactly 1500 ms, and one HTTP
  button, so the tools have something real to point at. `mcp/demo/run-demo.mjs` is a plain
  **MCP client** — it spawns `mcp/server.mjs` over stdio and calls the same tools Claude
  Code / Cursor / Cline call — and runs build → launch → drive → read → `verify_report`:
  `npm run demo` finishes 9/9 steps with `verdict: pass`, and `npm run demo:perf` also
  catches the deliberate freeze (`stutterCount=1, maxMs=1474`). A demo run confines every
  artifact to `.dsh-agent-toolchain/demo/` (build logs, screenshots, verify reports,
  failure records, perf/hang evidence) so it cannot pollute the real evidence dirs, and
  the path needs **no Rust and no MSVC** — verified on a checkout whose `plugins/*/bin/`
  directories are empty. `install.ps1` wraps `scripts/deploy-plugins.mjs` into a
  dry-run-first deploy plus a native-module checklist.

- **README now leads with the loop instead of the architecture** — badges, the real
  screenshot from a demo run, the real (path-shortened) transcript, a two-path Quick Start
  (the no-Rust demo path vs. the full desktop path), and the tools table moved below the
  fold. Two gate consequences were folded into the same change: `samples/**/bin|obj` had to
  be gitignored — `obj/` holds NuGet-generated absolute paths, which the repo gate would
  otherwise scan as committable text — and the README transcript is shortened because raw
  tool output carries absolute paths.

- **The repository now says what it learned from, in one place** — Codex appears in ~40 files as an
  independent reviewer, a design reference and a benchmark subject, but a reader could never see the
  borrows collected; and the plugin docs cited two review reports that cannot be produced. Added
  [docs/prior-art.md](./docs/prior-art.md): a per-file table of what was taken from
  `openai/codex` (`codex-rs`, Apache-2.0) — the Guardian approval layer, the tool-spec registry, the
  call-trace discipline, the computer-use access-control model, the truncation policy — plus what was
  deliberately *not* taken, the three cited identifiers that are absent from the local subset, and an
  honest inventory of the review reports that are not on disk. The README gained **How this was
  built** and **Prior art & acknowledgements**; the three citations that pointed at non-existent files
  now state the findings instead. No Codex source is vendored and no file was copied: what was taken
  is interface shape and policy structure, re-implemented here — evidence for that is a clean scan for
  copied-source markers and zero Codex references under `native/**/*.rs`, which is *not* a formal
  provenance audit and is written as such.

- **Native-stack unwinding is a tool capability now, not a manual adventure** —
  `DumpStack` only returns the **managed** stack, so "is a thread stuck inside the graphics
  driver?" stayed permanently unanswerable: two independent analyses of the same hang both
  stopped at "native frames still unverified". `lib/native-stacks.mjs` closes that gap by
  driving a **64-bit** `cdb` — the only debugger that can unwind the 32-bit stacks of an
  x64-format WOW64 dump (a 32-bit dbgeng rejects `.effmach x86` with `E_INVALIDARG`) — and
  parsing the result into per-thread stacks. Four traps are encoded in the module: the cdb
  shipped in the Store's WinDbg package **cannot be executed from
  `…\WindowsApps\…`** (access denied — the module copies the debugger plus its extension
  directories into a writable cache first), `!wow64exts.sw` is a **toggle** and is emitted
  exactly once per run, thread selection must be written `~~[0n<decimal>]s` because WinDbg
  parses numbers as hexadecimal, and vendor drivers ship no PDB (frames bottom out at
  `igc32+0x1a2b3`). The summary is deliberately **three-state**: "no thread inside a vendor
  driver" is never reported as "the driver is fine", and a run that parses zero frames
  reports *unknown*, not *none*, next to the resolved/unresolved frame counts. See
  [docs/native-stacks.md](./docs/native-stacks.md).

- **Correction to `--no-symbols`** (same day, caught by this feature's own verification gate):
  the fast path cannot produce **32-bit** stacks at all. x86 unwind/FPO data lives in the
  **PDB** — unlike x64, where it is in the PE's `RUNTIME_FUNCTION` — so with no symbols
  dbghelp gives up and every thread collapses to a single frame. The summary now detects that
  shape (fewer than 2 frames per thread across 5+ threads) and says so loudly, instead of
  letting a one-frame stack be read as "nothing is in the driver". Use `--no-symbols` for
  64-bit targets or as a 0.3 s "can cdb open this dump" probe; **32-bit answers require
  symbols.**

- **`tools/dumpstack`: the dump analyzer's source is now in the repository, with
  x64-format WOW64 dump support** — DumpStack (`net10.0` + ClrMD 4.0.732401) is what the
  hang/perf routes call to turn a dump into managed thread stacks, yet its source had only
  ever lived in the deployed tool directory, so it had no version history. Taking a dump of
  a **32-bit** process from a **64-bit host** (64-bit Task Manager, 64-bit procdump) yields
  an **x64-format** dump whose CLR is still 32-bit: both the minidump and the dbgeng reader
  report AMD64/8 and the x86 DAC refuses to load (`0x80131c30`,
  `CORDBG_E_UNCOMPATIBLE_PLATFORMS`). WinDbg's `.effmach x86` is not reachable from ClrMD
  here (only the effective-processor *getter* is exposed; calling the raw
  `SetEffectiveProcessorType` returns `E_INVALIDARG`), so the new `ClrMD-Minidump-Wow64X86`
  engine decorates the reader instead: `Wow64X86Reader` reports `Architecture=X86` /
  `PointerSize=4` and translates the AMD64 `CONTEXT` to x86. It is gated on the dump's CLR
  core module living under `\Framework\`, so a genuine 64-bit dump can never be read as
  WOW64. `auto` engine order: `ClrMD-Minidump` → `ClrMD-Minidump-Wow64X86` →
  `ClrMD-DbgEng`. Verify: `dotnet build -c Release -r win-x86` under `tools/dumpstack/` —
  the analyzer must run as a **32-bit host**, a 64-bit host cannot load the x86 DAC.

- **dsh-ui-drive: dynamic-UI driving primitives (login / captcha / branch-on-screen)** —
  driving a real client is not "click a few buttons": the agent must log in, then keep
  acting on what the screen shows. Two independent external reviews (Claude Code +
  Codex/GPT-6 Astra) audited the driver against that bar and named three P0 gaps;
  all three are now implemented and measured on a real client and on a local
  no-network WPF login host.
  - **Cross-window primitives** — the login window is a *different top-level window*
    from the main window, and this client shows no success dialog, so "did login
    succeed" is a window-level question the old subtree-only `waitfor` could not
    express. New read-only actions: `expectwindow` (title regex appear/gone),
    `expecttext` (scan every window's Text/Edit values, e.g. `ErrorInfo`), `waitany`
    (race several conditions at once — success / error / still-here — and return which
    branch hit, with `stableCount` confirmation against transient states), plus
    `winTitle`/`winHandle` scoping on find/read/waitfor.
  - **Input correctness — no more silent success** — the target login page's phone box
    sets `e.Handled = true` for every key except digits, so `key`'s clipboard paste is
    swallowed *while still reporting ok*. Now `setvalue` (ValuePattern, bypasses key
    filtering) is the path for restricted fields, `key`/`type`/`setvalue` read the
    control value back and fail loudly on mismatch, and `type` sends printable ASCII
    through `keybd_event`/`VkKeyScan` instead of `SendKeys` (which silently typed
    nothing on the host until this fix).
  - **Credential isolation** — `value: "${cred:name}"` is expanded inside the driver
    process from `DSH_CRED_name`, so the secret never enters the model context, the
    step file or the evidence; password/captcha controls report only `<secret:Nchars>`;
    `secret=true` (or a placeholder) masks the value in output.
  - **Hard deny (driver-level, not a prompt)** — buy/sell/order/commission/pay/withdraw
    controls are rejected by name/AutomationId match even with `allowSideEffects=true`.
  - New actions `state` (window + focused element + interactive-control snapshot,
    `#index` reusable as `index`), `windows` (all top-level windows), `type`
    (`{ENTER}`/`{TAB}` sequences), `drag` (slider captcha); `index` / `inAid` /
    `inName` targeting; `waitFor` on any action; `observe:true` on any side-effecting
    action returns the post-action snapshot; `click` dispatches by pattern
    (Invoke / Toggle / SelectionItem, then mouse) and refuses disabled controls.
  - Semantic tool split for agents: `ui_observe` (read-only) and `ui_act` (side
    effects) on both the DSH and MCP surfaces; `ui_windows` / `ui_state` exposed
    directly; `ui_drive` kept as the generic entry point.
  - Hang-inspector is now on the MCP surface too: `hang_status` / `hang_run` /
    `hang_stop` / `hang_packs` / `hang_pack` / `hang_analyze` / `hang_delete`
    (`plugins/dsh-hang-inspector/lib/hang.mjs` is the shared core; the panel routes
    are a thin transport over it).
  - Warm serve self-heals on script edits (`ScriptStamp`): a stale persistent process
    exits and the Node side respawns with the new script.

### Changed

- **dsh-perf: Rust CPU/allocation trace folding** — asynchronous native tasks
  stream xperf CSV event batches and fold selected stacks, preserving JS process
  regexes, duplicate-sample rules, byte weights, JIT mapping and output order.
  Changed input files are rejected across the two passes. Includes a frozen JS
  comparison oracle, randomized/edge-case checks, build/deploy checks and benchmarks.

- **dsh-memory: Rust vector storage and search** — caches vectors across calls,
  indexes ID prefixes, uses stable top-k similarity search and stages JSONL writes
  with previous-generation backups. Existing JSONL remains readable. Local bigram
  Maps now retain terms on disk; complete-file reindexing preserves old chunks
  when embeddings fail, and final flush errors are reported. Includes native,
  JS parity, interrupted-process, conflict and deployment checks.

- **Capture storage: shared Rust core for DSH and MCP** — a Node-API module
  maintains per-ID byte counts and retention ordering, batches JSONL appends,
  coordinates writers with file locks and rejects stale snapshot replacements.
  Existing JSONL, filtering and normalization are retained. Compaction stages
  all shards before publication, and host trimming now writes the shared
  retention marker. Includes build/deploy checks, native and multi-process checks,
  and a reproducible comparison with the previous JS implementation.

- **dsh-win-terminal-inspector: native process collection** — a Rust/Win32 helper
  replaces synchronous PowerShell/CIM startup. The JS snapshot, process-tree and
  ConPTY contracts remain in place; unreadable creation times cannot match a
  process identity. Includes a reproducible build
  and a read-only timing comparison. Build the helper before deploying the plugin.

- **dsh-ui-drive: UI driving is now real-time (3 layers)** — the old design
  spawned a fresh PowerShell per action (process start + script parse + 5 UIA
  assembly loads ≈ 900ms fixed cost per step), so a 10-step flow took ~9s and
  "click a control and see it react" was impossible.
  - `ui_flow` runs the whole step sequence inside ONE process
    (`scripts/ui-drive-batch.ps1 -StepsFile`): assemblies loaded once, main
    window resolved once, no per-step process cost. Measured on a 13-step
    read-only flow: **11.9s → 1.6s (7.6x)**.
  - `ui_drive` uses a persistent warm PowerShell in serve mode (`-Serve`,
    line-delimited JSON over stdin/stdout, ASCII-escaped protocol): startup is
    paid once, then each action costs only the UIA call. Measured p50:
    **886ms → 30ms (~30x)**. The process self-recycles on idle
    (`DSH_UI_SERVE_IDLE_MS`, default 5 min), is reclaimed on plugin unload, and
    `DSH_UI_SERVE=0` falls back to the one-shot path.
  - `ui_status` gets a UIA-free fast path (`-Status`): **~1000ms → ~400ms**.
  - Default `waitMs` 1200 → 250ms; `find`/`read`/`shot`/`expect` steps no
    longer pay a meaningless post-action sleep.
  - `find` now uses UIA native `FindAll` + `AndCondition` instead of a manual
    full-tree walk loop.
  - Fixed: `driver.status()` never passed `-ProcName`/`-WindowName` to the
    script, so `ui_status` reported "not running" for a running client and
    `ui_launch` re-launched on top of it.

### Fixed


- **scripts/check.mjs: repo gate crashed with `RangeError: Maximum call stack
  size exceeded`** — the walker recursed into `bench-runs/` (per-run repo
  clones: 100k+ files, 19k+ dirs) before the local-only filter could skip it.
  The walker is now iterative and prunes local-only trees at the directory
  level; section 4 still guards them via `git ls-files`.

### Added

- **UI-driven benchmark tasks (home turf)** — the harness now supports tasks
  whose hidden verification is a UIA probe: `verify.patch` adds a minimal WPF
  host + probe script, `verifyCommand` builds/launches/asserts the rendered
  UI, and `config.json` declares `agentEnv` (`DSH_UI_PROC_NAME`,
  `DSH_UI_WINDOW_NAME`, …) that the harness injects into both the agent
  process and the toolchain MCP server (so `ui_status` / `ui_drive` can see
  the host app the agent launches). Documented in
  [bench/README.md](./bench/README.md).
- **gate vacuous-fail detail** — `verify_report kind=gate` now names WHICH
  zero-test pattern matched (`no-test-matches (EN/CN)` / `0-of-0-tests` /
  `0/0 summary`) and keeps the full 6-line / 400-char failure tail on the
  vacuous branch instead of a bare 2-line stub — the verdict is auditable.
- **msbuild engine generalization** — the msbuild engine no longer hardcodes
  the legacy client defaults. A repo containing `WholeSolution.sln` keeps the
  old behavior byte-for-byte (default target `WholeSolution.sln`, platform
  `x86`); any other repo gets `.sln`/`.slnx` auto-detection (root, then one
  level deep, skipping bin/obj/.git/node_modules/…) and platform detection
  from the solution file itself (`Any CPU` preferred, then
  `Mixed Platforms`, then `x86`). Ambiguity is an explicit error listing the
  candidates — never a guess. Shared logic in `lib/build-resolve.mjs`;
  `repoRoot` /
  `DSH_BUILD_REPO_ROOT` / `DSH_BUILD_PLATFORM` accepted by both the DSH tool
  and the MCP tool.
- **msbuild engine always restores** — MSBuild.exe does not restore
  implicitly (unlike `dotnet build`), so SDK-style projects used to fail
  with NETSDK1004 (missing assets file); the engine now always passes
  `/restore` (a no-op for legacy packages.config projects).
- **SDK-resolution error chains parsed honestly** — six-letter code prefixes
  (`NETSDK1004`, `NETSDK1045`, …) now parse (the old regex only allowed five
  letters); the embedded-code form `file : error : MSB4276: …` is extracted
  from SDK-resolution prose chains while pure-prose lines stay out of the
  structured list (MSBuild's own summary does not count them — count parity
  holds); MSB4236/MSB4276/NETSDK1004/NETSDK1045/NU1301 now classify as
  environment errors, so a repo missing the .NET SDK or a targeting pack
  reports `blockedByEnvironment` instead of pretending it is a code bug.
- **Benchmark pilot harness** — `bench/harness/bench.mjs` runs one real coding
  task against an external agent CLI in two modes (`baseline` = built-in tools
  only, `toolchain` = built-in tools plus the dsh-agent-toolchain MCP server),
  then verifies the agent's patch in a clean checkout against the task's
  hidden verification patch. Metrics: turns / tokens / cost / verified →
  cost-per-verified-task. Task packages stay local-only (`bench/tasks/`,
  gitignored) for privacy and answer secrecy; `scripts/check.mjs` gains a
  git-tracked gate that hard-fails if they ever get committed. See
  [bench/README.md](./bench/README.md).
- **`build_run` dotnet engine + honest error parsing** — `engine=dotnet`
  (`DSH_BUILD_ENGINE`) builds SDK-style repos with `dotnet build`
  (restore-by-default, Any CPU, `NuGetAudit=false`); the parser now captures
  positionless errors (`MSBUILD : error MSB1009`, `Foo.csproj : error
  NU1301`) so `ok:false` never comes back with an empty structured list, and
  the summary line falls back to the parsed counts.
- **Shared GBK-aware output decoder** — `lib/decode.mjs` (UTF-8 first, GBK
  fallback) now backs both the build runner and the ui-drive driver, so
  PowerShell/MSBuild errors on CN-locale Windows are no longer mojibake; the
  corpus no longer stores undecodable garbage. `ui_status` reports an explicit
  `unconfigured` state.

### Changed

- **Pilot 3 — home-turf task (UI-driven verification)** — the first task whose
  hidden check is a UIA probe (WPF host + live-window assertion). First MCP
  tool usage across all pilots: the toolchain agent called `ui_status` ×2 and
  `ui_drive` ×3 to verify the rendered control text — on a task where the bug
  is only observable in a live window. baseline $1.51/31 turns vs toolchain
  $2.84/41 turns (cap hit, still verified); `build_run` still unused. See
  [bench/pilot/report.md](./bench/pilot/report.md) §13.
- **Review round 4 fixes** — fresh adversarial review returned SATISFIED with
  0 must-fix and 4 should-fix, all reproduced and fixed: `verify kind=api`
  no longer passes `expect.min ≤ 0` with zero evidence; the vacuous-gate
  catches the .NET "no test containers" / "Tests run: 0" / "OK (0 tests)"
  wordings; the bench harness gained a runtime vacuous-output guard and
  `patchedTests` now downgrades `verified`; `/source/open` rejects
  cross-drive paths and quotes its `start` targets.
- **dsh-verify boot-crash fix** — `verify_report`'s `context` parameter was
  `{ type: 'object' }` without `additionalProperties`, which makes
  `defineTool` throw at boot and crash-loops the host (watchdog relaunch
  every 3s; `Restart-DSH` cannot cure a boot-time crash). Now spreads the
  `OBJECT` const. A new static guard in `scripts/check.mjs` hard-fails the repo check on
  the same single-line pattern (`key: { type: 'object', … }` missing
  `additionalProperties`), so the class cannot regress.
- **Review round 2 must-fixes** — `build_run` no longer double-counts
  MSBuild's twice-printed errors (dedupe on file,line,col,code; errorCount now
  agrees with the summary line on both engines), and `memory_index` no longer
  wipes legacy relative-path chunks on the first post-upgrade call (eviction
  skips non-absolute stored paths) while `DSH_MEMORY_DIR` is now actually
  honored. External reviewer re-verified both and closed with SATISFIED.
- **Pilot 2 (3 tasks)** — neutral prompts (no prescribed shell commands),
  WebSearch/WebFetch hard-blocked, hardened MCP-visibility probe (3 retries +
  `--mcp-debug` evidence). Result, now replicated across 3 tasks: every run
  verified, and the toolchain MCP was connected-visible but **never called**
  (0 `mcp__*` tool uses); cost-per-verified-task baseline $1.40 vs toolchain
  $1.44. Conclusion recorded in [bench/pilot/report.md](./bench/pilot/report.md):
  task shapes must match the tool — the toolchain's home turf is desktop-client
  work, not SDK-library bugfixes.
- **gate failure detail** — `verify_report kind=gate` keeps the last 6 lines /
  400 chars on failure (was 2 lines / 120), enough to see the failing
  assertion.
- **build blocked-by-environment** — a failed build with zero code errors but
  environmental errors (targeting packs, restore, locks) now returns
  `blockedByEnvironment: true` plus an explicit `error` line instead of a bare
  `ok:false` with empty `errors[]`.
- **Honest platform scope** — [mcp/README.md](./mcp/README.md) and the root
  README now state which tools are Windows-only (UI driving, VS MSBuild
  engine) and which are cross-platform (evidence spine, `dotnet` engine).
- **`memory_recall` flat shape (MCP)** — returns `{found, key, value, scope}`;
  the DSH-side tool already did.
- **`perf` PowerShell env override** — `DSH_PERF_POWERSHELL` (falling back to
  `DSH_UI_POWERSHELL`) replaces the hard-coded path.
- **dsh-verify registered in the DSH profile** (local deploy) — closing
  adjudication goes live in DSH sessions on next host restart.

- **`verify_report kind=gate` rejects vacuous passes** — exit 0 alone no
  longer adjudicates `pass` when the output shows zero tests executed
  (a filter matching nothing exits 0); that run now fails with
  "exit 0 but no tests executed".
- **`memory_index` multi-root safety + egress disclosure** — chunk keys carry
  absolute paths and eviction judges disk existence only (indexing project B
  no longer wipes project A); the fail-closed sensitive filter now also runs
  on the index path (offending files are skipped before embedding, counted as
  `sensitiveSkipped`); `memory_status`, the MCP tool descriptions and the
  README disclose that embedding uses the remote `api.minimax.chat` endpoint
  when a MiniMax key is configured (unset the key for local-only bigram mode).

- **Failure corpus v0** — `lib/failure-corpus.mjs` (framework-free record /
  query / stats, fixed 7-class taxonomy, 20 MB rotation) + MCP tools
  `failure_record` / `failure_query` / `failure_stats` + idempotent seed
  script. Every human handoff, verification failure, or agent misjudgment now
  lands in one local JSONL line — the data flywheel behind the roadmap. See
  [docs/failure-corpus.md](./docs/failure-corpus.md).
- **dsh-memory hygiene** — real mtime-incremental indexing (unchanged files are
  skipped), stale-chunk eviction on file update or deletion, and a fail-closed
  sensitive-string filter on `memory_save` (tokens / API keys / private-key
  blocks are rejected before hitting disk). See
  [plugins/dsh-memory/README.md](./plugins/dsh-memory/README.md).
- **Self-recording failure corpus** — `build_run` code errors, `ui_flow`
  assertion failures, `ui_drive` step failures, and `http_request` connection
  failures now append records automatically (tag `auto`). The corpus is
  system-observed; manual `failure_record` is reserved for what the system
  can't see (e.g. human handoffs).
- **API-capture moat exposed to MCP** —
  `lib/capture-store.mjs` (framework-free
  reader/writer of the panel's day-shard store, shared across MCP + verify) + MCP tools `capture_query` /
  `capture_append`: caller attribution (ViewModel→API→call-chain) is now
  available to any MCP client.
- **Evidence-adjudicated verification report (v1)** — `verify_report` no
  longer records agent self-rating: each claim is adjudicated from evidence
  (`build` reads the per-run build record, `api` queries the capture store,
  `file` checks existence; `manual` is the explicit opt-out). Contradicted
  claims auto-record `agent-misjudge` — the system, not the agent, decides.
- **runId spine** — `build_run(runId)` names the log and writes
  `run-<runId>.json`; `capture_append(runId)` / `capture_query(runId)` carry
  the dimension; failure-corpus and verify-reports are keyed by runId. One id
  now ties build log + captured APIs + report together. See
  docs/verification-report.md（该文档已随收尾裁决面移除，见 Unreleased）.
- **dsh-verify shell** — the closing-summary becomes a claims list: a thin
  DSH plugin registers the same `verify_report` engine (zero logic of its
  own, guarded dynamic import) and its guidance makes "summary = claims +
  verdict" a mandatory workflow. The trigger surface is the summary action
  itself, not a remembered habit.
- **`kind=git` / `kind=gate` adjudicators** — the manual backdoor shrinks:
  git facts are checked against the authoritative source (`ls-remote`, never
  the local tracking refs that URL-token pushes leave stale — the phantom
  "ahead 5" incident); verification commands are checked by exit code. Born
  from the first external-adjudication incident, recorded in the corpus.

## [0.1.0] — 2026-09-07

First public release: the engineering-quality loop monorepo.

### Added

- **8 plugins** under `plugins/`:
  - `dsh-build` — MSBuild as an agent tool (incremental/Rebuild, structured errors)
  - `dsh-ui-drive` — Windows UIA client driver + screenshot-with-vision self-verification
  - `dsh-api-visualizer` — HTTP traffic capture panel, proxy engine, AutoResponder rules, baseline/contract regression
  - `dsh-postman` — host-side HTTP/WebSocket client with JSONL history
  - `dsh-perf` — stutter probe (SendMessageTimeout) + ClrMD dump/heap analysis
  - `dsh-hang-inspector` — hang loop + thread-stack→source mapping
  - `dsh-memory` — vector search + cross-session KV memory
  - `dsh-win-terminal-inspector` — win32 ConPTY terminal inspection
- **MCP server** (`mcp/`) — stdio server exposing 9 tools (`build_run`, `ui_status`,
  `ui_drive`, `http_request`, `memory_index/search/save/recall/status`) to any MCP
  client (Claude Code, Cursor, Cline), reusing the same framework-free `lib/` code.
- **Framework-free core extraction** — `dsh-postman/lib/http.mjs` (sendRequest),
  shared by the DSH plugin and the MCP server.
- **Repo gate** (`scripts/check.mjs`) — syntax check + forbidden-private-reference scan
  + nested-dir check; run locally before committing.
- **Public roadmap** (`ROADMAP.md`) and architecture notes (`docs/architecture.md`).
- Apache-2.0 LICENSE, CONTRIBUTING.md.

### Security

- All environment-specific values (paths, process names, evidence dirs) moved to
  `DSH_*` environment variables with sane defaults (`~/.dsh-agent-toolchain/`).
- No hard-coded machine paths, credentials, or identifiers in the repository;
  the repo gate enforces this going forward.

