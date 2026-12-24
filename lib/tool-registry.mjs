/**
 * W1 —— 工具元数据**单一真源**（registry）。见 CODEX-STEAL-ANALYSIS-20260916.md「第二部分 W1」。
 *
 * 病：同一个工具在**两面**各声明一次 —— DSH 插件面（`defineTool({...})`，纯 JSON Schema）与
 * MCP 面（`server.tool(...)`，zod）。参数集/enum/描述靠 `toolface-*` 守卫**事后**兜漂移；每加一个
 * 参数都要手改两处（W4 加 `background` 就是两处各改一遍）。
 *
 * 解法（抄 Codex 的工具注册表）：把**共享元数据**收进这里一处 ——
 *   · 工具名（两面仍以**字面量**出现在各自 `server.tool('x'` / `defineTool({name:'x'})`，
 *     以满足守卫"名字必须是字面量、静态扫描要等于运行时"的硬约束）；
 *   · 参数**结构**（type / enum / default / optional / required）—— 两面由同一份生成，天然不漂移；
 *   · 描述文本：两面语言不同（DSH 中文、MCP 英文，这是既有的、守卫不校验的差异），
 *     所以**两种都存在这里、co-locate**，改一个工具时两种描述在同一处可一起审。
 *
 * 本文件**不 import zod**（DSH 插件运行在宿主里，走 @deepseek-ai/dsh-tools，不保证有 zod）。
 * MCP 侧的 zod 生成在 `mcp/registry-zod.mjs`，只在 MCP 进程里加载。
 *
 * 首个接入家族：build_*（4 个工具，非 ui、zod 简单，可用 toolface 守卫在任意平台验证）。
 * 其余家族逐个接入；ui_* 因带内联 enum 的专属守卫，接入时一并把那条守卫改成"从本表读 enum"。
 */

/**
 * 参数中性描述（neutral spec）。字段：
 *   name      参数名
 *   type      'string' | 'boolean' | 'number'（enum 也用 'string'，另给 enum 数组 —— 与 DSH 现状一致）
 *   enum      可选，取值数组
 *   mcpDefault 可选，MCP 侧 zod 的 .default(x)（DSH 侧不表达默认值，仅写在描述里）
 *   required  可选，true = 必填（DSH 写进 property.required，MCP zod 不加 .optional()）
 *   optional  既非 required 也无 mcpDefault 时应为 true（MCP zod 加 .optional()）
 *   zh / en   两面各自的描述文本（en 为空串 = MCP 侧不调 .describe()）
 */

const P = {
  target: { name: 'target', type: 'string', enum: ['Build', 'Rebuild'], mcpDefault: 'Build',
    zh: 'Build（增量，默认）或 Rebuild（全量）', en: 'Build (incremental, fast) or Rebuild (full)' },
  project: { name: 'project', type: 'string', optional: true,
    zh: '可选：定向工程/.sln（相对仓库根）；空=自动探测默认解决方案（WholeSolution.sln 优先）',
    en: 'Optional csproj/sln path relative to the repo root; empty = auto-detected default solution (both engines; dotnet falls back to the cwd default when the repo has no solution)' },
  configuration: { name: 'configuration', type: 'string', mcpDefault: 'Debug',
    zh: '默认 Debug', en: '' },
  platform: { name: 'platform', type: 'string', optional: true,
    zh: '可选：默认按布局自动解析（老布局 x86 / 从 .sln 探测，Any CPU 优先）',
    en: 'msbuild engine: default auto (legacy x86 for the WholeSolution.sln layout, otherwise detected from the solution); dotnet engine: ignored' },
  engine: { name: 'engine', type: 'string', enum: ['msbuild', 'dotnet'], optional: true,
    zh: '可选：msbuild（默认，VS MSBuild）或 dotnet（dotnet build，现代 SDK 仓库推荐）',
    en: 'Build engine; env DSH_BUILD_ENGINE sets the default' },
  repoRoot: { name: 'repoRoot', type: 'string', optional: true,
    zh: '可选：仓库根目录（默认 DSH_BUILD_REPO_ROOT / DSH_BUILD_CLIENT_ROOT）',
    en: 'Repository root dir (env DSH_BUILD_REPO_ROOT)' },
  clientRoot: { name: 'clientRoot', type: 'string', optional: true,
    zh: '可选：客户端/解决方案根目录（等价于 repoRoot，优先于环境变量 DSH_BUILD_CLIENT_ROOT）',
    en: 'Solution root dir (env DSH_BUILD_CLIENT_ROOT)' },
  killClient: { name: 'killClient', type: 'boolean', optional: true,
    zh: '客户端在运行时强制结束它再构建（会打断用户界面，需先确认）。⚠ **与 ui_launch(force=true) 同样会销毁唯一现场**：客户端卡死/卡顿要先取证（perf_dump 抓快照、hang_run 挂监测），证据到手再杀；否则 dump/线程栈/证据包都没了',
    en: 'Kill the running client process before building (breaks the user UI — confirm first). WARNING: like ui_launch(force=true) this DESTROYS the only crime scene — if the client is hung or stuttering, capture evidence first (perf_dump / hang_run), otherwise the dump, thread stacks and evidence bundle are gone.' },
  runId: { name: 'runId', type: 'string', optional: true,
    zh: '可选：任务 runId；未传时生成 UUID。run-<runId>.json 指向该任务最近尝试，固定一次尝试请使用返回的 attemptId。',
    en: 'Optional run id: the build log and the per-run record (run-<runId>.json) are named with it — the evidence-pack spine' },
  background: { name: 'background', type: 'boolean', optional: true,
    zh: '后台执行，立即返回独立 jobId；按 build_status(jobId) 查询结果。接收任务不等于构建成功。默认 false。',
    en: 'Run in a detached worker and return an independent jobId. Poll build_status(jobId); acceptance is not build success. Default false.' },
  // build_compile_check 专用
  ccFile: { name: 'file', type: 'string', required: true,
    zh: '源码文件路径（绝对路径，或相对 repoRoot/当前工作目录）。',
    en: 'Source file path (absolute, or relative to repoRoot/cwd)' },
  ccProject: { name: 'project', type: 'string', optional: true,
    zh: '可选：显式指定工程文件（*.csproj）。不给就从这个文件往上找；找到多个会**返回歧义**而不是随便挑一个。',
    en: 'Optional: the project file (*.csproj). Omitted = search upward from the file; several candidates return an ambiguity error instead of guessing' },
  ccRepoRoot: { name: 'repoRoot', type: 'string', optional: true,
    zh: '可选：向上查找工程的边界（默认 DSH_BUILD_CLIENT_ROOT / DSH_BUILD_REPO_ROOT / git 根）。',
    en: 'Optional boundary for the upward search (defaults to the build client/repo root)' },
  jevStateJson: { name: 'stateJson', type: 'string', required: true,
    zh: '要判断的 state JSON 字符串。内容会发送到 TypeSafe 远程 API；不要放入密码、token、完整客户数据或未脱敏截图。',
    en: 'JSON string for the decision state. It is sent to the remote TypeSafe API; omit passwords, tokens, raw customer data and screenshots.' },
  jevQuestionsJson: { name: 'questionsJson', type: 'string', required: true,
    zh: 'questions JSON 字符串：每项为 type=instruction/criteria 的 Choice、Score 或 Noul；建议一次批量放多个独立问题。',
    en: 'JSON string containing Choice, Score or Noul questions. Batch independent questions in one request.' },
  jevAllowRemote: { name: 'allowRemoteData', type: 'boolean', mcpDefault: false,
    zh: '明确允许把 state/questions 发到 TypeSafe。默认 false，未显式 true 时不联网。',
    en: 'Explicitly allow sending state/questions to TypeSafe. Defaults to false and never calls the network without true.' },
  jevTimeout: { name: 'timeoutMs', type: 'number', mcpDefault: 1200,
    zh: '单次请求超时（100–5000ms），默认 1200；超时只返回失败，不重试。',
    en: 'Request timeout (100-5000ms), default 1200; timeout fails open without retry.' },
  jevModel: { name: 'model', type: 'string', mcpDefault: 'jev-1.13.0',
    zh: '固定 Jev 版本，默认 jev-1.13.0；阈值依赖模型行为时不要用 latest。',
    en: 'Pinned Jev model id, default jev-1.13.0; pin a version when thresholds depend on behavior.' },
  jevUiGoal: { name: 'goal', type: 'string', required: true,
    zh: '希望客户端完成的 UI 目标；Jev 只在当前可见控件候选中做选择。',
    en: 'UI goal; Jev chooses only from the currently observed control candidates.' },
  jevUiInput: { name: 'inputValue', type: 'string', optional: true,
    zh: '可选输入值；Jev 不生成输入内容，只选择应写入的输入控件。敏感值不要放进远程 state。',
    en: 'Optional input value; Jev selects the field but never generates the value. Keep sensitive values out of remote state.' },
  jevUiMaxSteps: { name: 'maxSteps', type: 'number', mcpDefault: 8,
    zh: '最多观察/决策/动作轮数，默认 8，最大 20。',
    en: 'Maximum observe/decide/action turns, default 8, maximum 20.' },
  jevUiMaxControls: { name: 'maxControls', type: 'number', mcpDefault: 80,
    zh: '每轮发送给 Jev 的语义控件上限，默认 80，最大 120。',
    en: 'Maximum semantic controls sent per turn, default 80, maximum 120.' },
  jevUiAllowedNames: { name: 'allowedNamesJson', type: 'string', optional: true,
    zh: '可选 JSON 数组：仅允许这些精确控件名（菜单首行）或 AutomationId 进入候选集。',
    en: 'Optional JSON array restricting candidates to these exact names (first menu line) or AutomationIds.' },
  jevUiExpectSelected: { name: 'expectSelected', type: 'string', optional: true,
    zh: '用 UIA IsSelected 验证终点控件（精确 Name 或 AutomationId）；模型说 done 不等于验证通过。',
    en: 'Verify the terminal control using UIA IsSelected (exact Name or AutomationId); model done is not proof.' },
  jevUiTimeout: { name: 'timeoutMs', type: 'number', mcpDefault: 5000,
    zh: 'Jev 网络超时 100–5000ms，默认 5000；失败不重试。',
    en: 'Jev request timeout 100–5000ms, default 5000; no retries.' },
  jevUiConfidence: { name: 'confidenceThreshold', type: 'number', mcpDefault: 0.8,
    zh: '低于此置信度停止，不执行动作，默认 0.8。',
    en: 'Stop below this confidence without executing an action, default 0.8.' },
  jevUiAllowRemote: { name: 'allowRemoteData', type: 'boolean', mcpDefault: false,
    zh: '明确允许把脱敏 UI 状态发送到 TypeSafe；默认 false。',
    en: 'Explicitly allow sending sanitized UI state to TypeSafe; defaults to false.' },
  jevUiAllowEffects: { name: 'allowSideEffects', type: 'boolean', mcpDefault: false,
    zh: '明确允许执行点击/输入/滚动等真实副作用；默认 false。',
    en: 'Explicitly allow real UI side effects such as clicks, input, and scrolling; defaults to false.' },
  jevUiApproval: { name: 'approvalId', type: 'string', optional: true,
    zh: '可选：应用绑定的 UI 授权 ID。',
    en: 'Optional application-bound UI approval id.' },
  jevUiSession: { name: 'sessionId', type: 'string', optional: true,
    zh: '可选：授权所属会话 ID。',
    en: 'Optional session owning the UI approval.' },
  jevUiProcId: { name: 'procId', type: 'number', optional: true,
    zh: '可选：目标客户端 PID。',
    en: 'Optional target client PID.' },
  jevUiWinHandle: { name: 'winHandle', type: 'number', optional: true,
    zh: '可选：目标顶层窗口句柄。',
    en: 'Optional target top-level window handle.' },
  jevUiSecret: { name: 'secret', type: 'boolean', optional: true,
    zh: '输入值是否需要在本地动作证据中遮罩。',
    en: 'Mask the supplied input value in local action evidence.' },
}

/** build_* 家族（首个接入注册表的家族）。 */
import { TASK_TOOLS, TASK_PARAMETERS } from './task-tools.mjs'

export const REGISTRY = {
  dev_docs_search: {
    name: 'dev_docs_search',
    descZh: '通过 Context7 官方 MCP 查询公开库的文档 ID。query 会发送到 Context7，不要包含私有源码或凭据；返回资料不保证覆盖项目使用的旧版本。',
    descEn: 'Resolve a public library documentation ID through the official Context7 MCP service. The query is sent to Context7; omit proprietary code and credentials. Returned coverage may not include an old library version.',
    params: [
      { name: 'libraryName', type: 'string', required: true, zh: '公开库名称', en: 'Public library name' },
      { name: 'query', type: 'string', required: true, zh: '一个具体文档问题', en: 'One focused documentation question' },
    ],
  },
  dev_docs_read: {
    name: 'dev_docs_read',
    descZh: '使用 dev_docs_search 返回的 libraryId 读取 Context7 文档。按单个主题查询，核对来源版本；不上传私有源码或凭据。',
    descEn: 'Query Context7 documentation using a libraryId returned by dev_docs_search. Ask one focused question and check source versions. Do not send proprietary code or credentials.',
    params: [
      { name: 'libraryId', type: 'string', required: true, zh: '搜索返回的精确库 ID', en: 'Exact library ID returned by search' },
      { name: 'query', type: 'string', required: true, zh: '一个具体文档问题', en: 'One focused documentation question' },
      { name: 'language', type: 'string', optional: true, zh: '编程语言，例如 C#', en: 'Programming language, for example C#' },
    ],
  },
  dev_vision_diff: {
    name: 'dev_vision_diff',
    descZh: '本地比较两张 PNG，返回像素差异、区域和 HTML/差异图证据。变化不等于缺陷；最多 1600 万像素/图，64 MiB/文件；会写入新的证据目录。',
    descEn: 'Compare two local PNGs and produce pixel counts, regions, an HTML comparison and a diff image. Change is not proof of a defect. Limits: 16 million pixels and 64 MiB per input. Writes new local evidence files.',
    params: [
      { name: 'before', type: 'string', required: true, zh: '基线 PNG 绝对路径', en: 'Absolute baseline PNG path' },
      { name: 'after', type: 'string', required: true, zh: '新 PNG 绝对路径', en: 'Absolute new PNG path' },
      { name: 'threshold', type: 'integer', minimum: 0, maximum: 255, mcpDefault: 0, zh: '通道差阈值', en: 'Per-channel difference threshold' },
      { name: 'ignoreJson', type: 'string', optional: true, zh: '忽略矩形 JSON 数组，最多 100 项', en: 'JSON array of up to 100 ignored rectangles' },
      { name: 'label', type: 'string', optional: true, zh: '报告说明', en: 'Report label' },
    ],
  },
  dev_plugin_check: {
    name: 'dev_plugin_check',
    descZh: '复用安装预检插件检查 package.json 的 Node/DSH/peer 声明。spec 为本地清单/目录绝对路径或 npm 包名@版本。仅检查元数据，不安装、不执行脚本、不代表试启动通过。',
    descEn: 'Reuse the installed precheck backend to inspect Node, DSH and peer requirements. spec is an absolute manifest/directory or npm package[@version]. Metadata only: does not install or execute scripts, and does not certify trial boot.',
    params: [{ name: 'spec', type: 'string', required: true, zh: '本地清单/目录绝对路径或 npm 包名@版本', en: 'Absolute manifest/directory or npm package[@version]' }],
  },
  dev_status: {
    name: 'dev_status',
    descZh: '检查开发插件后端是否安装：编码保护、.NET 技能、C# LSP、日志查询。installed 仅证明发现包，不等于功能已运行验证。',
    descEn: 'Inspect optional development backends: encoding protection, .NET skills, C# LSP and log queries. Installed means package discovery only; call the relevant tool to verify operation.',
    params: [],
  },
  dev_csharp: {
    name: 'dev_csharp',
    descZh: '通过已安装的 C# 语言服务器查询定义、引用、实现或类型提示。行列从 1 开始，列按 UTF-16；repoRoot 必须显式给出。只查询，不改源码。',
    descEn: 'Query the installed C# language server for definitions, references, implementations or hover. Line and UTF-16 character are one-based. Supply the explicit workspace root. Does not edit source; the language server may create its normal project caches.',
    params: [
      { name: 'repoRoot', type: 'string', required: true, zh: '绝对工作区路径', en: 'Absolute workspace root' },
      { name: 'file', type: 'string', required: true, zh: '工作区内的 C# 文件', en: 'C# source inside the workspace' },
      { name: 'operation', type: 'string', required: true, enum: ['goToDefinition', 'findReferences', 'goToImplementation', 'hover'], zh: '查询类型', en: 'LSP operation' },
      { name: 'line', type: 'integer', required: true, minimum: 1, zh: '行号，从 1 开始', en: 'One-based line' },
      { name: 'character', type: 'integer', required: true, minimum: 1, zh: 'UTF-16 列号，从 1 开始', en: 'One-based UTF-16 column' },
      { name: 'timeoutMs', type: 'integer', minimum: 1000, maximum: 120000, mcpDefault: 60000, zh: '查询超时，默认 60 秒', en: 'Query timeout, default 60000 ms' },
    ],
  },
  dev_logs: {
    name: 'dev_logs',
    descZh: '使用独立安装的 LogTimeline 按中文时间描述过滤本地日志，返回时间范围、匹配行和级别统计。只读；返回的日志会进入模型上下文。',
    descEn: 'Filter a local log by a natural-language time expression using the separately installed LogTimeline CLI. Returns time range, bounded matching lines and level statistics. Read-only; returned log text enters the model context.',
    params: [
      { name: 'file', type: 'string', required: true, zh: '日志文件绝对路径', en: 'Absolute log file path' },
      { name: 'timeText', type: 'string', required: true, zh: '日期或中文时间，如昨天下午', en: 'Date or Chinese time expression' },
      { name: 'timezone', type: 'string', optional: true, zh: 'IANA 时区，建议显式给出', en: 'IANA timezone; supply explicitly when known' },
      { name: 'maxLines', type: 'integer', minimum: 0, maximum: 500, mcpDefault: 100, zh: '最多返回行数，0 表示仅统计', en: 'Maximum returned lines; 0 returns statistics only' },
    ],
  },
  dev_skills: {
    name: 'dev_skills',
    descZh: '检索已安装的微软 .NET 技能，或按 name 读取技能正文。只返回参考说明，不执行构建或升级；先核对目标框架适用范围。',
    descEn: 'Search installed Microsoft .NET skills or read one by exact name. Returns reference instructions only; does not build or upgrade projects. Check each skill against the target framework.',
    params: [
      { name: 'query', type: 'string', optional: true, zh: '名称或描述关键词', en: 'Name or description substring' },
      { name: 'name', type: 'string', optional: true, zh: '读取正文的精确技能名', en: 'Exact skill name to read' },
      { name: 'limit', type: 'integer', minimum: 1, maximum: 50, mcpDefault: 15, zh: '最多返回技能数', en: 'Maximum search results' },
    ],
  },
  dev_read: {
    name: 'dev_read',
    descZh: '按原编码读取工作区文件，返回编码、BOM、换行格式和 SHA-256。最多读取 2 MiB；非 UTF-8 无法确定时需显式 encoding。结果可用于 dev_edit 的旧内容校验。',
    descEn: 'Read a workspace file with encoding detection and return its encoding, BOM, line ending and SHA-256. Maximum file size is 2 MiB. Supply encoding when legacy bytes are ambiguous. Use the hash as dev_edit.expectedHash.',
    params: [
      { name: 'repoRoot', type: 'string', required: true, zh: '绝对工作区路径', en: 'Absolute workspace root' },
      { name: 'file', type: 'string', required: true, zh: '工作区内的文件', en: 'File inside the workspace' },
      { name: 'encoding', type: 'string', optional: true, zh: '显式编码，如 gbk', en: 'Explicit encoding, for example gbk' },
      { name: 'offset', type: 'integer', minimum: 1, mcpDefault: 1, zh: '起始行，从 1 开始', en: 'One-based starting line' },
      { name: 'limit', type: 'integer', minimum: 1, maximum: 1000, mcpDefault: 200, zh: '最多返回行数', en: 'Maximum returned lines' },
    ],
  },
  dev_edit: {
    name: 'dev_edit',
    descZh: '替换已读取文件中的精确文本，保留原编码、BOM 和换行。必须 allowWrite=true 并提供 dev_read 返回的 expectedHash；文件变化、路径越界或匹配歧义时拒绝写入。',
    descEn: 'Replace exact text in a previously read file while preserving encoding, BOM and line endings. Requires allowWrite=true and the expectedHash returned by dev_read. Rejects changed files, workspace escapes and ambiguous matches.',
    params: [
      { name: 'repoRoot', type: 'string', required: true, zh: '绝对工作区路径', en: 'Absolute workspace root' },
      { name: 'file', type: 'string', required: true, zh: '工作区内的现有文件', en: 'Existing file inside the workspace' },
      { name: 'encoding', type: 'string', optional: true, zh: '读取时使用的编码', en: 'Encoding used when reading' },
      { name: 'oldText', type: 'string', required: true, zh: '要替换的非空精确文字', en: 'Nonempty exact text to replace' },
      { name: 'newText', type: 'string', required: true, zh: '替换文字，可以为空', en: 'Replacement text; may be empty' },
      { name: 'expectedHash', type: 'string', required: true, zh: 'dev_read 返回的 SHA-256', en: 'SHA-256 returned by dev_read' },
      { name: 'replaceAll', type: 'boolean', mcpDefault: false, zh: '是否替换全部匹配', en: 'Replace all exact matches' },
      { name: 'allowWrite', type: 'boolean', mcpDefault: false, zh: '明确允许写入此文件', en: 'Explicitly authorize the file edit' },
    ],
  },
  toolchain_job: {
    name: 'toolchain_job',
    descZh: '查询长任务状态/结果或请求取消。jobId 来自原工具 asyncJob=true 的受理结果。queued/running 不代表完成；取消后的 unknown 不自动重放。result 返回已落盘产物引用。',
    descEn: 'Read task status/result or request cancellation. Use the jobId returned by an original tool called with asyncJob=true. Accepted is not completed; unknown effects are never replayed. Results reference persisted artifacts.',
    params: [
      { name: 'action', type: 'string', enum: ['status', 'result', 'cancel'], required: true, zh: 'status / result / cancel', en: 'status / result / cancel' },
      { name: 'jobId', type: 'string', required: true, zh: '受理时返回的任务 ID', en: 'Task id from the accepted response' },
    ],
  },
  harness_trial: {
    name: 'harness_trial',
    descZh: '运行或读取一个受控 Harness² 单轮试验。run 只接受绝对 JSON 配置路径；候选在隔离工作区试跑，冻结验收契约决定采用，不能把模型自报当机器证据。status/result 只读已落盘状态。长任务使用 asyncJob 与 toolchain_job 查询；取消或未知结果不得自动重放副作用。',
    descEn: 'Run or inspect a controlled Harness² single-round trial. run accepts only an absolute JSON config path; candidates execute in isolated workspaces and a frozen verification contract decides adoption. Model self-reports are not machine evidence. status/result read persisted state. Use asyncJob and toolchain_job for long runs; unknown or cancelled effects are never replayed automatically.',
    params: [
      { name: 'action', type: 'string', enum: ['run', 'status', 'result'], mcpDefault: 'run', zh: 'run 执行试验；status/result 读取已落盘状态。', en: 'run executes a trial; status/result read persisted state.' },
      { name: 'configPath', type: 'string', optional: true, zh: 'run 必填：试验 JSON 配置的绝对路径；不上传配置内容。', en: 'Required for run: absolute path to the trial JSON config; config contents stay local.' },
      { name: 'trialId', type: 'string', optional: true, zh: 'status/result 使用的安全试验 ID；run 可由配置提供。', en: 'Safe trial id for status/result; run may take it from the config.' },
      { name: 'asyncJob', type: 'boolean', optional: true, zh: 'true 返回后台任务句柄；用 toolchain_job 查询。', en: 'Return a background task handle; poll with toolchain_job.' },
      { name: 'requestKey', type: 'string', optional: true, zh: '后台任务去重键；参数变化会拒绝复用。', en: 'Background task deduplication key; changed arguments are not reused.' },
      { name: 'jobTimeoutMs', type: 'integer', minimum: 1, maximum: 86400000, optional: true, zh: '后台任务期限（含排队）。', en: 'Background task deadline including queueing.' },
    ],
  },
  harness_experience: {
    name: 'harness_experience',
    descZh: '查询、导出或有证据地管理 Harness² 经验索引。默认只返回 validated；必须显式 includeProposed=true 才能读取 proposed。只有独立支持试验才能 validate；模型不能传 validated=true。导出只写入空目录，不会自动应用 Harness 文件。',
    descEn: 'Query, export or evidence-backed manage the Harness² experience index. Queries return validated entries by default; proposed entries require explicit includeProposed=true. Only independent supporting trials can validate an entry, and export writes only to an empty directory without auto-applying files.',
    params: [
      { name: 'action', type: 'string', enum: ['query', 'get', 'validate', 'retire', 'export'], mcpDefault: 'query', zh: 'query/get/export 读取；validate/retire 记录状态转换。', en: 'query/get/export read; validate/retire record a state transition.' },
      { name: 'scopeJson', type: 'string', optional: true, zh: 'JSON 对象：project/taskType 作用域。', en: 'JSON object containing project/taskType scope.' },
      { name: 'versionsJson', type: 'string', optional: true, zh: 'JSON 对象：executor/model/tools/evaluator 版本过滤。', en: 'JSON object filtering executor/model/tools/evaluator versions.' },
      { name: 'statesJson', type: 'string', optional: true, zh: 'JSON 数组：proposed/validated/retired。', en: 'JSON array of proposed/validated/retired states.' },
      { name: 'includeProposed', type: 'boolean', optional: true, zh: '明确允许改进器读取 proposed 经验；默认只读 validated。', en: 'Explicitly allow the improver to read proposed experiences; defaults to validated only.' },
      { name: 'id', type: 'string', optional: true, zh: 'get/validate/retire 的经验 ID。', en: 'Experience id for get/validate/retire.' },
      { name: 'supportTrialIdsJson', type: 'string', optional: true, zh: 'validate 的 JSON 数组：独立支持试验 ID。', en: 'JSON array of independent supporting trial ids for validate.' },
      { name: 'reason', type: 'string', optional: true, zh: '状态转换原因；不放凭据或敏感材料。', en: 'Reason for a state transition; do not include secrets or sensitive material.' },
      { name: 'exportPath', type: 'string', optional: true, zh: 'export 的空目标目录绝对路径。', en: 'Empty absolute destination directory for export.' },
      { name: 'limit', type: 'integer', minimum: 1, maximum: 100, optional: true, zh: 'query 返回上限，默认 20，最大 100。', en: 'Query limit, default 20 and maximum 100.' },
    ],
  },
  jev_decide: {
    name: 'jev_decide',
    descZh: '调用 Jev 做**只读、建议性**的类型化判断：返回 Choice/Score/Noul 答案、概率/置信度和延迟，不执行 UI、构建、删除、重启或任何本地工具。默认不联网；必须显式 `allowRemoteData=true`，并设置 `TYPESAFE_API_KEY`。适合把多个独立的工具路由/证据筛选问题一次批量判断，不能替代现有授权门、快照新鲜度、编译结果或证据结论。Jev 主要训练语言是英文；中文、数字/日期、长无关上下文和对抗性文案必须在本地样本上校准。Triggers: Jev 判断 / 语义路由建议 / 批量筛选 / typed decision.',
    descEn: 'Make a **read-only, advisory** typed decision with Jev. Returns Choice/Score/Noul answers, probabilities/confidence and latency; it never executes UI, build, delete, restart or any local tool. Network use is disabled unless `allowRemoteData=true` and `TYPESAFE_API_KEY` is configured. Batch independent routing or evidence-selection questions in one request. It does not replace authorization gates, snapshot freshness, build results or evidence adjudication. Jev is primarily trained in English; calibrate Chinese, numeric/date, long-context and adversarial-content workloads locally. Timeouts fail open without retry. Input is JSON passed in `stateJson` and `questionsJson`.',
    params: [P.jevStateJson, P.jevQuestionsJson, P.jevAllowRemote, P.jevTimeout, P.jevModel],
  },
  ui_jev: {
    name: 'ui_jev',
    descZh: '用 Jev 对当前 UIA 控件清单做**受限、逐步的 UI 动作选择**：每轮先读取界面，再把脱敏后的窗口/控件候选发送给 Jev，Jev 只能返回候选 ID；真正的 click/setvalue/scroll 仍由 dsh-ui-drive 执行，并继续经过 allowSideEffects、snapshotId、approvalId、急停和应用策略。Jev 不读图、不生成任意输入文本，也不会绕过现有授权。默认 dry-run；必须显式 allowRemoteData=true 才发送 UI 状态，必须显式 allowSideEffects=true 才执行副作用。低置信度、歧义、**目标漂移**、超时和未知结果都会停止且不重试。每个动作都要求**恰好 1 个匹配**（requireUnique），并校验窗口句柄与元素矩形没变 —— 观察→决策→动作之间隔着几秒，界面换了就**在执行之前拒绝**（drift），而不是落到别的控件上。返回里还会如实带上"有多少控件根本没有 name/aid、因而够不到"。Triggers: 用 Jev 操作 UI / 语义点击 / typed UI action.',
    descEn: 'Use Jev for **bounded, stepwise UI action selection** over the current UIA control list. Each turn observes the UI, sends a sanitized window/control candidate set to Jev, and accepts only a candidate id; the existing dsh-ui-drive remains the executor and still enforces allowSideEffects, snapshot freshness, approvals, estop, and app policy. Jev does not see pixels, generate arbitrary input text, or bypass authorization. Dry-run is the default: allowRemoteData=true is required to send UI state, and allowSideEffects=true is required to execute effects. Low confidence, ambiguity, **target drift**, timeout, and unknown action results stop without retrying. Every action requires exactly one match (requireUnique) and verifies that the window handle and element rectangle have not changed — several seconds pass between observing, deciding and acting, so a screen that has changed since is refused **before anything executes** (drift) instead of landing on a different control. Results also report how many controls could not be addressed at all (no name and no AutomationId).',
    params: [P.jevUiGoal, P.jevUiInput, P.jevUiMaxSteps, P.jevUiMaxControls, P.jevUiConfidence, P.jevUiAllowedNames, P.jevUiExpectSelected, P.jevUiAllowRemote, P.jevUiAllowEffects, P.jevUiTimeout, P.jevModel, P.jevUiApproval, P.jevUiSession, P.jevUiProcId, P.jevUiWinHandle, P.jevUiSecret],
  },
  build_run: {
    name: 'build_run',
    descZh: '运行 MSBuild 构建并结构化解析错误。默认增量 Build（快检，秒级~2分钟）；最终结论用 Rebuild（全量，5-10分钟）；project 可定向单工程/.sln（相对仓库根），**空=自动探测默认解决方案**（可能探测到**不含你改动**的那个 .sln，而"0 错误"照旧成立 ⇒ 请核对返回的目标与日志路径）。⚠ **错误数 0 ≠ 你新加的文件进了编译**（legacy .csproj 要手工 <Compile Include>，漏加时构建通过但文件根本没编）—— 要证这件事得自己验编译项或产物，本工具不替你证。返回错误列表（file/line/col/code/message）+ 日志路径。Triggers: 编译验证 / 增量编译 / 帮我编译 / 构建验证 / build.',
    descEn: 'Run a build (incremental Build or full Rebuild) and return structured errors. ' +
      'Use after changing code to verify it compiles. WARNING: zero errors does NOT prove that a newly added file was actually compiled (a legacy .csproj needs an explicit <Compile Include>; the build passes while the file is never compiled), and an empty project argument auto-detects a solution that may not contain your change — always check the returned target / log path. Requires DSH_BUILD_CLIENT_ROOT/DSH_BUILD_REPO_ROOT (solution dir) or the clientRoot/repoRoot argument. ' +
      'Both engines auto-detect the default solution when project is empty: a repo containing WholeSolution.sln keeps the legacy client defaults (WholeSolution.sln + platform x86); otherwise the .sln/.slnx is detected (repo root, then one level deep) and the platform comes from the solution (Any CPU preferred) — ambiguity is an explicit error asking for project. engine=msbuild (default) uses VS MSBuild; engine=dotnet builds with `dotnet build` (restores by default) — prefer it for modern .NET repos. (dotnet only: a repo with no solution at all falls back to the cwd default.)',
    // 顺序沿用 DSH 面（守卫比的是集合，顺序不影响；保持可读）
    params: [P.target, P.project, P.configuration, P.platform, P.engine, P.repoRoot, P.clientRoot, P.killClient, P.runId, P.background],
  },
  build_status: {
    name: 'build_status',
    descZh: '按 jobId/runId 查构建结果；不传时兼容最近一次。Triggers: 上次编译结果 / build status.',
    descEn: 'Status of the most recent build: target, configuration, duration, error/warning counts and the ' +
      'log path. Supply jobId or runId to select a specific build; omit for the latest compatibility view.',
    params: [P.runId, { name: 'jobId', type: 'string', optional: true, zh: '按后台任务 ID 查询', en: 'Query a specific background job' }],
  },
  build_errors: {
    name: 'build_errors',
    descZh: '从**最近一次**构建日志重新解析错误/警告列表（结构化 file/line/col/code/message）。⚠ 它读的是"最近一次日志"、**不保证是本次 run**（多 agent 并发时会读到别人的）：空 ≠ 没有错误，先看返回值里的日志路径/时间是不是你要的那次（可配合 build_run 的 runId 核对）。Triggers: 解析编译错误 / 查看编译错误.',
    descEn: 'Re-parse the structured error/warning list (file / line / column / code / message) out of the ' +
      'last build log. Use after build_run reports errors, or to re-read them later without rebuilding. ' +
      'WARNING: it reads the LAST log, which is not guaranteed to be from YOUR run (a concurrent agent may have overwritten it) - an empty list is NOT proof there were no errors.',
    params: [P.runId, { name: 'jobId', type: 'string', optional: true, zh: '按后台任务 ID 查询错误', en: 'Read errors for a specific background job' }],
  },
  build_compile_check: {
    name: 'build_compile_check',
    descZh: '静态检查源码是否可能属于工程编译项，返回 evaluation=heuristic。legacy .csproj 需显式 Compile Include，SDK 默认按语言扩展名包含；注释不计入，未求值条件返回未知。此结果不证明实际 MSBuild 求值或本次进入编译器，仅作启发式参考。Triggers: 文件被编译了吗 / Compile Include.',
    descEn: 'Read-only HEURISTIC for source compile membership (evaluation=heuristic). Legacy projects require Compile Include; SDK defaults are language-specific. Comments are ignored; unevaluated conditions remain unknown. This is not MSBuild evaluation or proof of actual compiler input; treat it as a heuristic hint only. Missing or ambiguous inputs return unknown.',
    params: [P.ccFile, P.ccProject, P.ccRepoRoot],
  },
  "memory_forget": {
    "name": "memory_forget",
    "descZh": "忘记一条认知记忆：默认只软归档 active 记录（历史与 memory_audit 保留，可用 memory_list status=archived 查看），hard=true 才物理删除该 key 的全部版本。Triggers: 忘掉之前的约定 / forget memory.",
    "descEn": "Forget a cognitive memory: by default only the active row is softly archived (history and memory_audit are retained; inspect with memory_list status=archived). hard=true physically deletes every version of the key.",
    "params": [
      {
        "name": "key",
        "type": "string",
        "required": true,
        "zh": "记忆键名",
        "en": "Memory key to delete"
      },
      {
        "name": "scope",
        "type": "string",
        "zh": "作用域，默认 global",
        "en": "Scope (default global)"
      },
      {
        "name": "hard",
        "type": "boolean",
        "optional": true,
        "zh": "true 时物理删除该 key 的全部版本（含历史）；默认 false 只软归档 active 记录",
        "en": "When true, physically delete every version of the key; default false only softly archives the active row"
      }
    ]
  },
  "memory_index": {
    "name": "memory_index",
    "descZh": "把本地目录索引进长期记忆（SQLite FTS5 + Rust 向量库）。两级增量：mtime/配置未变零读盘跳过；只是 mtime 变了但内容 sha256 未变时只刷新元数据（零切块/零重嵌入）。删文件在批内一次清扫；敏感文件 fail-closed 跳过。预算到点就停并如实报剩余文件，再调一次即可续跑。工作区 embedding 默认本地 bigram/BM25；只有显式设置 DSH_MEMORY_EMBED_PROVIDER 才向远端发送文件分块。memory_status 分别显示工作区与语义记忆的数据去向。Triggers: 记住这个项目 / 索引代码库 / index the repo.",
    "descEn": "Index a local directory into long-term memory (SQLite FTS5 + Rust vector store). Two-level incremental: unchanged mtime/config is skipped without reading the file; a changed mtime with an unchanged content sha256 only refreshes metadata (no chunking, no re-embedding). Deleted files are swept inside the same vector batch, and sensitive files are skipped fail-closed. BOUNDED: each call stops at a time budget (budgetMs, default 60000) and reports the remaining files; call again to continue. A file is indexed all-or-nothing. Workspace embeddings default to local bigram/BM25. File chunks leave this machine only when DSH_MEMORY_EMBED_PROVIDER explicitly selects a remote provider. Multiple roots coexist.",
    "params": [
      {
        "name": "path",
        "type": "string",
        "required": true,
        "zh": "要索引的目录绝对路径",
        "en": "Absolute directory to index"
      },
      {
        "name": "budgetMs",
        "type": "number",
        "zh": "本次索引的时间预算（毫秒，默认 60000）。到点就停并把\"还剩多少\"如实返回；再调一次即可接着做（增量跳过已完成的文件）。",
        "en": "Time budget for this call in ms (default 60000). When it runs out the call stops and reports the remaining files; call again to continue."
      },
      {
        "name": "force",
        "type": "boolean",
        "optional": true,
        "zh": "true 时忽略 mtime/内容哈希/配置指纹的跳过判定，强制重索引（默认 false）。",
        "en": "Force a reindex even when mtime, content hash and config fingerprint are unchanged (default false)."
      },
      {
        "name": "maxFileBytes",
        "type": "number",
        "optional": true,
        "zh": "单文件字节上限（默认 2MB）；超限文件会跳过并计入 sizeSkippedFiles，不是静默忽略。",
        "en": "Per-file byte cap (default 2MB). Larger files are skipped and reported in sizeSkippedFiles, never silently ignored."
      },
      {
        "name": "concurrency",
        "type": "number",
        "optional": true,
        "zh": "并发度上界（1..16，默认 4）。",
        "en": "Concurrency bound 1..16 (default 4)."
      }
    ]
  },
  "memory_recall": {
    "name": "memory_recall",
    "descZh": "读取完整未截断的认知记忆或工作区索引分块（二阶段无损展开 + 章节/行区间按需切片）：既可按 key+scope 读 active 记忆，也可按 memory_search 返回的 id（mem_*、file:*#n 或 file:<path>）展开全文；支持 section 按 Markdown 标题/路径（含 CI/CD 字面斜杠标题与 Decisions[1] 重复章节消歧）精准读取、lines 按 1-based 行范围（如 \"10-50\"）切片、maxTokens 按预算截断并返回 nextStartLine 续读游标；toFile=true 时旁路落盘到文件并返回 filePath，保护 Prefix Cache；includeHistory=true 时沿取代链返回旧版本。Triggers: 之前说过的约定 / 展开检索片段 / 按章节读取 / recall memory.",
    "descEn": "Read an active cognitive memory or expand a workspace file/chunk: look up by key+scope or by id (mem_*, file:*#n, or file:<path>). Supports section-level slicing (handles literal '/' headings like \"CI/CD\", nested \"Parent/Child\" paths, and \"Decisions[1]\" 0-based duplicate disambiguation), 1-based lines ranges (\"10-50\", \"50-\"), and maxTokens budget caps with nextStartLine continuation cursors. toFile=true writes full content to disk to preserve prompt prefix cache; includeHistory=true follows the supersede chain.",
    "params": [
      {
        "name": "key",
        "type": "string",
        "optional": true,
        "zh": "记忆键名（与 id 二选一；传 id 时可省略 key）",
        "en": "Memory key (optional when id is supplied)"
      },
      {
        "name": "id",
        "type": "string",
        "optional": true,
        "zh": "可选：memory_search 返回的精确记录 ID（mem_* 记忆 ID 或 file:*#n 工作区分块 chunkId），用于无损展开完整正文",
        "en": "Exact record or chunk id (mem_* or file:*#n) from memory_search for lossless full-text expansion"
      },
      {
        "name": "scope",
        "type": "string",
        "mcpDefault": "global",
        "zh": "作用域，默认 global",
        "en": ""
      },
      {
        "name": "includeHistory",
        "type": "boolean",
        "optional": true,
        "zh": "true 时沿取代链返回旧版本（history），用于核对「这个约定是怎么变的」。",
        "en": "Include the supersede history chain (old versions) in the result."
      },
      {
        "name": "touch",
        "type": "boolean",
        "optional": true,
        "zh": "false 时不累加 accessCount/lastAccessedAt（只读核对场景；默认 true）。",
        "en": "When false, do not bump accessCount/lastAccessedAt (default true)."
      },
      {
        "name": "toFile",
        "type": "boolean",
        "optional": true,
        "zh": "true 时将完整未截断正文旁路写入本地 Markdown 文件并返回 filePath，避免大段证据或代码直接进入历史上下文破坏 Prefix Cache（默认 false）",
        "en": "When true, write the full untruncated record/chunk to a local Markdown file and return filePath instead of inlining large text (default false)"
      },
      {
        "name": "section",
        "type": "string",
        "optional": true,
        "zh": "可选：按 Markdown 章节标题或层级路径定位读取（如 \"CI/CD\"、\"Architecture/Decisions\"；同名重复章节支持 \"Decisions[1]\" 0-based 序号）",
        "en": "Optional Markdown heading or nested path selector (e.g. \"CI/CD\", \"Architecture/Decisions\", or \"Decisions[1]\" for 0-based duplicate headings)"
      },
      {
        "name": "lines",
        "type": "string",
        "optional": true,
        "zh": "可选：按 1-based 行范围精准切片（如 \"10-50\"、\"50-\"、\"-30\" 或 \"25\"），可与 section 组合",
        "en": "Optional 1-based line range slice (e.g. \"10-50\", \"50-\", \"-30\" or \"25\"), composable with section"
      },
      {
        "name": "maxTokens",
        "type": "number",
        "optional": true,
        "zh": "可选：本次展开的 Token 预算上限（超出时按整行截断并返回 hasMore、nextStartLine 与可直接续读的 continueHint）",
        "en": "Optional token budget cap; truncates cleanly on line boundaries and returns hasMore, nextStartLine and an actionable continueHint"
      }
    ]
  },
  "memory_save": {
    "name": "memory_save",
    "descZh": "保存一条跨会话记忆。kind 描述 fact / convention / decision / debug / procedural / pitfall（已证伪方案与永久避坑）用途；memoryClass=fact 立即写结构化 SQLite，memoryClass=semantic 保存当前 agent 已理解的可复用内容或避坑规律，并在会话结束后进入向量队列；插件不会读取或上传 transcript。支持双时态事实有效期（validFrom 生效时间 / validTo 计划失效时间，取代时单调收缩区间；自动拦截把「by the end of Q3 / 周五前完成」等项目软截止期误设为 ttlDays 的自毁误判）、写入时确定性锚定相对日期（昨天/上周五 -> YYYY-MM-DD）、notApplicableWhen 不适用边界条件以及 dedupe=true 同类高重合自动归并；value/reason/evidence 命中两宽中英敏感凭据会拒绝保存。Triggers: 记住已验证原因 / 记住这个约定 / 记住这个避坑 / 记住这个决策 / save memory.",
    "descEn": "Save a cross-session memory. kind describes use (fact / convention / decision / debug / procedural / pitfall for verified dead-ends and anti-patterns); memoryClass=fact commits to structured SQLite immediately, while memoryClass=semantic stores an insight or pitfall and queues vectorization. Supports bi-temporal fact windows (validFrom / validTo with monotonic supersede clamping and automatic protection against misclassifying soft task deadlines like 'by the end of Q3' as ttlDays), deterministic relative-date anchoring, notApplicableWhen scope guards, opt-in dedupe=true auto-merging, and fail-closed credential rejection.",
    "params": [
      {
        "name": "key",
        "type": "string",
        "required": true,
        "zh": "记忆键名，如 \"项目约定\" 或 \"用户偏好\"",
        "en": ""
      },
      {
        "name": "value",
        "type": "string",
        "required": true,
        "zh": "记忆内容",
        "en": ""
      },
      {
        "name": "scope",
        "type": "string",
        "mcpDefault": "global",
        "zh": "作用域（如项目名），默认 global",
        "en": ""
      },
      {
        "name": "kind", "type": "string",
        "zh": "记忆类型 fact / convention / decision / debug / procedural / pitfall（已证伪死路或永久避坑，长效低衰减）；默认 fact，debug 默认 14 天过期",
        "en": "fact (default), convention, decision, debug, procedural or pitfall (verified dead-end / anti-pattern with low decay); debug defaults to a 14-day expiry"
      },
      {
        "name": "memoryClass", "type": "string",
        "enum": ["fact", "semantic"],
        "optional": true,
        "zh": "记忆层：fact 立即写 SQLite；semantic 先写 SQLite，向量留待会话结束后的队列处理。默认 convention/procedural/pitfall 为 semantic，其余为 fact。",
        "en": "Memory class: fact commits to SQLite immediately; semantic stores an agent-written insight and queues vector indexing. Defaults to semantic for convention/procedural/pitfall, fact otherwise."
      },
      {
        "name": "reason", "type": "string",
        "zh": "为什么值得记住，最多 200 字",
        "en": "Why this memory is useful, at most 200 characters"
      },
      {
        "name": "evidence", "type": "string",
        "optional": true,
        "zh": "事实依据，最多 1000 字；可写用户明确陈述、源码路径:行号、接口返回或测试结果。不要粘贴 token/密钥。",
        "en": "Fact evidence, up to 1000 characters, such as an explicit user statement, source path and line, API result or test result. Never include credentials."
      },
      {
        "name": "ttlDays", "type": "number",
        "zh": "有效天数；0 表示永不过期（debug 默认 14，其余默认 0）",
        "en": "Expiry interval in days; zero means never expires (debug defaults to 14, others to 0)"
      },
      {
        "name": "importance", "type": "number",
        "optional": true,
        "zh": "重要性 0..1；不传时按类型给先验（convention .85 / decision .8 / procedural .75 / fact .5 / debug .4）",
        "en": "Importance 0..1; omitted values use a per-kind prior (convention .85 / decision .8 / procedural .75 / fact .5 / debug .4)"
      },
      {
        "name": "confidence", "type": "number",
        "optional": true,
        "zh": "置信度 0..1，默认 0.8",
        "en": "Confidence 0..1 (default 0.8)"
      },
      {
        "name": "tags", "type": "string",
        "optional": true,
        "zh": "标签，逗号分隔（如 \"部署,检查\"）；内部规范化为去重数组",
        "en": "Comma-separated tags (e.g. \"deploy,checks\"); normalized into a deduplicated array"
      },
      {
        "name": "pinned", "type": "boolean",
        "optional": true,
        "zh": "置顶：工作记忆装配第一层优先保留，且不随时间衰减",
        "en": "Pin the memory: it enters the first working-memory tier and never decays"
      },
      {
        "name": "supersedes", "type": "string",
        "optional": true,
        "zh": "被本条取代的旧记忆 ID（可选；同 key 的 active 记录本来就会自动取代）",
        "en": "Optional id of an older memory this entry supersedes (same-key active rows are superseded automatically)"
      },
      {
        "name": "notApplicableWhen", "type": "string",
        "optional": true,
        "zh": "可选：本条规则或避坑记录的不适用边界条件（最多 300 字，如「仅限开发环境，生产集群不适用」），工作记忆与检索命中时显式提示",
        "en": "Optional boundary condition where this rule or pitfall does NOT apply (max 300 chars)"
      },
      {
        "name": "dedupe", "type": "boolean",
        "optional": true,
        "zh": "可选：true 时开启写前高重合自动归并闸（同 scope+kind 下存在 >=0.92 极高重合记忆时直接强化既有条目而不新建冗余 key）",
        "en": "Optional: when true, auto-merge into an existing active memory in the same scope+kind if lexical similarity >= 0.92"
      },
      {
        "name": "anchorDates", "type": "boolean",
        "optional": true,
        "zh": "可选：是否按写入时刻把非代码段中的相对日期（如昨天、上周五）自动补注为（YYYY-MM-DD），默认 true",
        "en": "Optional: deterministically annotate relative dates (outside code spans) with (YYYY-MM-DD) anchored to write time (default true)"
      },
      {
        "name": "validFrom", "type": "string",
        "optional": true,
        "zh": "可选：双时态事实生效时间（ISO-8601 或 YYYY-MM-DD；未来时间保留在库内并标记待生效，不压过现行规则）",
        "en": "Optional bi-temporal fact start date/time (ISO-8601 or YYYY-MM-DD; future rules remain active with notYetEffective=true)"
      },
      {
        "name": "validTo", "type": "string",
        "optional": true,
        "zh": "可选：双时态事实计划失效时间（ISO-8601 或 YYYY-MM-DD；未来时间保持 active，到期自动失效，被新版本取代时单调收缩区间）",
        "en": "Optional bi-temporal fact end date/time (ISO-8601 or YYYY-MM-DD; stays active while in the future and clamps monotonically on supersede)"
      }
    ]
  },
  "memory_search": {
    "name": "memory_search",
    "descZh": "混合检索长期记忆与工作区索引：向量 + FTS5 BM25 经 RRF 融合，记忆再乘认知激活（新/常用/高置信上浮），最后做 MMR 多样性重排。返回 sourceType、行号 Lx-Ly、符号/标题路径与可解释 scoreBreakdown。mode=hybrid/vector/bm25；bigram 模式或远端不可用时自动降级为 BM25 并报 fallbackReason。Triggers: 项目里怎么做的 / 检索记忆 / 查一下之前 / search memory.",
    "descEn": "Hybrid retrieval over workspace chunks and cognitive memories: dense + FTS5 BM25 fused with RRF, memories weighted by cognitive activation, then MMR diversity reranking. Returns sourceType, Lx-Ly line ranges, symbol/heading metadata and an explainable scoreBreakdown. mode=hybrid/vector/bm25; bigram mode or an unavailable remote embedder degrades to BM25 with a fallbackReason.",
    "params": [
      {
        "name": "query",
        "type": "string",
        "required": true,
        "zh": "检索问题或关键词",
        "en": ""
      },
      {
        "name": "k",
        "type": "number",
        "mcpDefault": 5,
        "zh": "返回条数，默认 5，最大 10",
        "en": "Results count, max 10"
      },
      {
        "name": "domain",
        "type": "string",
        "enum": ["all", "workspace", "memory"],
        "mcpDefault": "all",
        "zh": "检索域：all（默认）/ workspace（只查索引文件）/ memory（只查认知记忆）",
        "en": "Search domain: all (default), workspace (indexed files) or memory (cognitive memories)"
      },
      {
        "name": "scope",
        "type": "string",
        "optional": true,
        "zh": "记忆作用域过滤（workspace 命中不受影响）",
        "en": "Memory scope filter (workspace hits are unaffected)"
      },
      {
        "name": "kind",
        "type": "string",
        "optional": true,
        "zh": "记忆类型过滤 fact / convention / decision / debug / procedural / pitfall",
        "en": "Memory kind filter: fact / convention / decision / debug / procedural / pitfall"
      },
      {
        "name": "memoryClass",
        "type": "string",
        "enum": ["fact", "semantic"],
        "optional": true,
        "zh": "只检索事实 fact 或语义记忆 semantic",
        "en": "Only search factual records or semantic memories"
      },
      {
        "name": "pathPrefix",
        "type": "string",
        "optional": true,
        "zh": "只查相对/绝对路径以该前缀开头的文件",
        "en": "Only match files whose relative or absolute path starts with this prefix"
      },
      {
        "name": "rootDir",
        "type": "string",
        "optional": true,
        "zh": "只查该索引根下的文件",
        "en": "Only match chunks indexed under this root directory"
      },
      {
        "name": "language",
        "type": "string",
        "optional": true,
        "zh": "只查该语言（markdown/csharp/javascript/typescript/python/rust/sql/config/text）",
        "en": "Only match this language (markdown/csharp/javascript/typescript/python/rust/sql/config/text)"
      },
      {
        "name": "includeExpired",
        "type": "boolean",
        "optional": true,
        "zh": "true 时连已过期记忆一起检索（默认 false）",
        "en": "Include expired memories (default false)"
      },
      {
        "name": "mode",
        "type": "string",
        "enum": ["hybrid", "vector", "bm25"],
        "mcpDefault": "hybrid",
        "zh": "检索模式：hybrid（默认）/ vector / bm25；bigram 后端会自动降级为 bm25",
        "en": "Retrieval mode: hybrid (default), vector or bm25; a bigram backend automatically degrades to bm25"
      },
      {
        "name": "maxPerFile",
        "type": "number",
        "optional": true,
        "zh": "MMR 阶段同一文件/来源最多保留几条（默认 2；不足时第二轮会放宽补足）",
        "en": "Per-file/group cap during MMR (default 2; a second pass relaxes it if fewer than k results remain)"
      },
      {
        "name": "mmrLambda",
        "type": "number",
        "optional": true,
        "zh": "MMR 相关性权重 0..1（默认 0.75；越大越偏相关、越小越偏多样）",
        "en": "MMR relevance weight 0..1 (default 0.75; higher favors relevance, lower favors diversity)"
      }
    ]
  },
  "memory_status": {
    "name": "memory_status",
    "descZh": "查看长期记忆状态（SQLite+FTS5 分块/文件数、记忆条数与类型/状态分布、向量库规模、embedding 后端与数据去向）。Triggers: 记忆状态 / memory status.",
    "descEn": "Memory store status: SQLite+FTS5 chunk/file counts, memory counts by kind/status, vector store sizes, embedding backend and where data goes.",
    "params": []
  },
  "memory_list": {
    "name": "memory_list",
    "descZh": "列出认知记忆（只读）：按 scope / kind / tag / 状态过滤，返回过期标记与 ISO expiresAt。用于查看「有哪些约定/决策」，不需要事先知道 key。Triggers: 记忆列表 / 有哪些约定 / list memories.",
    "descEn": "List cognitive memories (read-only), filtered by scope / kind / tag / status, with expired flags and ISO expiresAt. Use it to see what conventions or decisions exist without knowing a key. Triggers: list memories / what conventions are stored.",
    "params": [
      {
        "name": "scope",
        "type": "string",
        "optional": true,
        "zh": "作用域过滤（省略则列出全部 scope）",
        "en": "Scope filter (omit to list every scope)"
      },
      {
        "name": "kind",
        "type": "string",
        "optional": true,
        "zh": "类型过滤 fact / convention / decision / debug / procedural / pitfall",
        "en": "Kind filter: fact / convention / decision / debug / procedural / pitfall"
      },
      {
        "name": "memoryClass",
        "type": "string",
        "enum": ["fact", "semantic"],
        "optional": true,
        "zh": "记忆层过滤 fact / semantic",
        "en": "Filter by memory class: fact or semantic"
      },
      {
        "name": "tag",
        "type": "string",
        "optional": true,
        "zh": "标签精确过滤（JSON1 精确匹配）",
        "en": "Exact tag filter (SQLite JSON1 match)"
      },
      {
        "name": "status",
        "type": "string",
        "enum": ["active", "archived", "superseded", "all"],
        "mcpDefault": "active",
        "zh": "状态过滤：active（默认）/ archived / superseded / all",
        "en": "Status filter: active (default), archived, superseded or all"
      },
      {
        "name": "includeExpired",
        "type": "boolean",
        "optional": true,
        "zh": "true 时连已过期记忆一起列出（默认 false）",
        "en": "Include expired memories (default false)"
      },
      {
        "name": "limit",
        "type": "number",
        "mcpDefault": 20,
        "zh": "返回上限，默认 20，最大 1000",
        "en": "Result limit, default 20, maximum 1000"
      },
      {
        "name": "offset",
        "type": "number",
        "optional": true,
        "zh": "分页偏移，默认 0",
        "en": "Pagination offset, default 0"
      }
    ]
  },
  "memory_context": {
    "name": "memory_context",
    "descZh": "按 Token 预算装配工作记忆（只读），输出可直接注入 prompt 的结构化 Markdown。三层优先级：置顶/约定/流程 → query 相关（混合检索）→ 其余按认知激活降序；超出预算的条目不截断、只计入 omittedCount。Triggers: 工作记忆 / 上下文装配 / working memory context.",
    "descEn": "Assemble working memory under a strict token budget (read-only) and return structured Markdown ready to inject into a prompt. Three tiers: pinned/convention/procedural, query-relevant hybrid hits, then remaining memories by cognitive activation. Over-budget items are omitted (counted), never truncated.",
    "params": [
      {
        "name": "scope",
        "type": "string",
        "mcpDefault": "global",
        "zh": "当前作用域，默认 global；当前 scope 优先于 global",
        "en": "Current scope (default global); the current scope ranks above global"
      },
      {
        "name": "query",
        "type": "string",
        "optional": true,
        "zh": "可选：用该问题做相关性排序（混合检索；无向量时降级为 BM25）",
        "en": "Optional query used for relevance ranking (hybrid; BM25 fallback when no vectors exist)"
      },
      {
        "name": "tokenBudget",
        "type": "number",
        "mcpDefault": 1200,
        "zh": "Token 预算，范围 100..8000，默认 1200",
        "en": "Token budget, clamped to 100..8000 (default 1200)"
      },
      {
        "name": "includeGlobal",
        "type": "boolean",
        "optional": true,
        "zh": "false 时只装配当前 scope（默认 true，同时包含 global）",
        "en": "When false, only the current scope is assembled (default true, includes global)"
      }
    ]
  },
  "memory_vectorize_pending": {
    "name": "memory_vectorize_pending",
    "descZh": "处理已写入 SQLite 的 semantic 记忆向量队列。只向 embedding provider 发送已保存的短记忆，不读取会话 transcript，不调用 chat 模型，也不生成/改写记忆。默认本地模式会保留队列并返回原因；显式配置 DSH_MEMORY_SEMANTIC_EMBED_PROVIDER=minimax 后才会调用 MiniMax embo-01。建议在 agent 已经总结并保存本轮 semantic 记忆后调用。",
    "descEn": "Vectorize semantic memories already saved in SQLite. Sends only those saved short memories to the embedding provider. It never reads a session transcript, calls a chat model, or creates/rewrites memories. Local mode leaves the queue pending with a reason. MiniMax embo-01 is used only when DSH_MEMORY_SEMANTIC_EMBED_PROVIDER=minimax is explicitly configured.",
    "params": [
      { "name": "limit", "type": "number", "optional": true, "mcpDefault": 50, "zh": "最多处理多少条，默认 50，上限 100。", "en": "Maximum entries to process, default 50, maximum 100." },
      { "name": "budgetMs", "type": "number", "optional": true, "mcpDefault": 30000, "zh": "本次处理时间预算，默认 30000ms。", "en": "Processing time budget, default 30000 ms." }
    ]
  },
  "memory_consolidate": {
    "name": "memory_consolidate",
    "descZh": "认知记忆整合（默认只预览）：① 过期超过 pruneExpiredDays 天的记忆待归档；② 同 scope 近似重复（lexicalSimilarity >= duplicateThreshold）选出胜出者、其余标记被取代；③ 未置顶且从未被访问的 debug 记忆（activation < 0.15）待归档。dryRun=false 才真正写库并记录 memory_audit。Triggers: 整理记忆 / 清理过期记忆 / consolidate memories.",
    "descEn": "Consolidate cognitive memories (preview by default): (1) memories expired longer than pruneExpiredDays; (2) near-duplicates in the same scope (lexicalSimilarity >= duplicateThreshold), keeping a winner and superseding the rest; (3) unpinned, never-accessed debug memories with activation < 0.15. Only dryRun=false writes to the store and records memory_audit.",
    "params": [
      {
        "name": "scope",
        "type": "string",
        "optional": true,
        "zh": "只整合该 scope（省略则扫描全部 scope）",
        "en": "Consolidate only this scope (omit to scan every scope)"
      },
      {
        "name": "dryRun",
        "type": "boolean",
        "mcpDefault": true,
        "zh": "true（默认）只预览、不写库；false 才执行归档/取代",
        "en": "true (default) previews without writing; false archives/supersedes for real"
      },
      {
        "name": "pruneExpiredDays",
        "type": "number",
        "mcpDefault": 30,
        "zh": "过期多少天后才归档（默认 30）",
        "en": "Archive only after this many days past expiry (default 30)"
      },
      {
        "name": "duplicateThreshold",
        "type": "number",
        "mcpDefault": 0.78,
        "zh": "判定近似重复的 Jaccard 阈值（默认 0.78）",
        "en": "Jaccard threshold for near-duplicates (default 0.78)"
      }
    ]
  },
  "hang_run": {
    "name": "hang_run",
    "descZh": "启动卡死**监测**（不是\"抓一次现场\"）。分两种情形：**客户端此刻已经卡死** → 先 `perf_dump` 把现场固定下来（进程一旦被重启，现场就没了）；**卡死不定期复现** → 用本工具挂监测、让用户照常操作。只监视目标客户端**主窗口响应性，绝不自动点击** —— 让用户按平常方式操作复现卡死，检测到无响应时自动收集证据包（冻结截图/时间线/进程信息/net-trace 尾部/探针与 procdump 日志/完整 dump）。立即返回，随后用 hang_status / hang_packs 轮询。maxSeconds>0 时自动停止（0=不限，用 hang_stop 结束）。Triggers: 抓卡死 / 启动卡死监测 / hang.",
    "descEn": "Start the hang MONITOR — this does NOT capture a freeze that already happened: if the client is frozen RIGHT NOW call perf_dump first (restarting destroys the scene); this tool is for intermittent freezes you still have to reproduce. It watches the target client main-window responsiveness WITHOUT clicking anything — the user reproduces the freeze and the monitor collects an evidence pack on detection (frozen screenshot, timeline, process info, net-trace tail, probe/procdump logs, full dump). Returns immediately; poll hang_status / hang_packs. Set maxSeconds>0 to auto-stop (0 = run until hang_stop or the script exits).",
    "params": [
      {
        "name": "maxSeconds",
        "type": "number",
        "zh": "多少秒后自动停止（0=不限，最大 86400），默认 0",
        "en": "Auto-stop after N seconds (0 = unlimited, max 86400)"
      }
    ]
  },
  "hang_status": {
    "name": "hang_status",
    "descZh": "卡死监测状态（只读）：监测进程是否在跑、pid/退出码、日志尾部。证据包用 hang_packs 列。Triggers: 卡死监测在跑吗 / hang status.",
    "descEn": "Hang-inspector status (read-only): whether the hang monitor is running, its pid/exit code, and the last 150 log lines. Evidence packs live in DSH_HANG_EVIDENCE_DIR (default ~/.dsh-agent-toolchain/hang-evidence); list them with hang_packs.",
    "params": []
  },
  "hang_stop": {
    "name": "hang_stop",
    "descZh": "停止卡死监测（结束其进程树）。**已收集的证据包会保留**。Triggers: 停卡死监测 / hang stop.",
    "descEn": "Stop the hang monitor (kills its process tree). Evidence packs already collected are kept.",
    "params": []
  },
  "hang_packs": {
    "name": "hang_packs",
    "descZh": "**列表**（只给元信息，不给正文；读正文用 hang_pack）。列出已收集的卡死证据包（新的在前）：id、时间、文件清单、dump 大小、是否有冻结截图、分析状态、summary 首行。读全文证据用 hang_pack，跑分析用 hang_analyze。**注意年龄**：几小时前的包不能用来解释刚发生的卡死。Triggers: 卡死证据包 / 有哪些 dump / hang packs.",
    "descEn": "List collected hang evidence packs, newest first: id, timestamp, file list, dump size, screenshot presence, analysis status, and the first line of summary.txt / process-info.txt. Use hang_pack for the full text evidence.",
    "params": [
      {
        "name": "limit",
        "type": "number",
        "zh": "只列最新的 N 个证据包（默认全部）。排查刚发生的卡死通常只需最新几个；包很多时避免对每个都读文件清单/摘要。",
        "en": "List only the newest N evidence packs (default all). Recent freezes usually need just the latest few; avoids reading file lists/summaries for every pack when many exist."
      }
    ]
  },
  "hang_pack": {
    "name": "hang_pack",
    "descZh": "读**一个**卡死证据包的全文证据（**单体**：先 hang_packs 拿 id，再读它；本工具不吃路径、只吃 id）：summary / process-info / net-trace 尾部 / 探针与 procdump 日志（各截断 512KB）+ 文件清单 + 缓存的 analysis.json。冻结截图是包目录里的 frozen-screen.png，需要看图时把该路径交给视觉工具。Triggers: 看卡死证据 / 证据包内容 / hang pack.",
    "descEn": "Read one evidence pack in full (read-only): every text evidence file (summary / process-info / net-trace tail / probe + procdump logs, each capped at 512KB), the file list, and the cached analysis.json. The frozen screenshot is a PNG on disk inside the pack dir (frozen-screen.png) — pass that path to an image-reading tool to look at it.",
    "params": [
      {
        "name": "id",
        "type": "string",
        "required": true,
        "zh": "证据包 id（来自 hang_packs）",
        "en": "Pack id from hang_packs"
      }
    ]
  },
  "hang_analyze": {
    "name": "hang_analyze",
    "descZh": "分析证据包 frozen.dmp 的托管线程栈、嫌疑/UI 线程，并把嫌疑方法映射到源码（DSH_HANG_SRC_ROOT）。行号是方法声明位置，不代表实际阻塞语句；单次 dump 未必能确定等待对象或根因。已完成结果默认复用；仅在源码配置或证据变化时用 refresh=true 重算。wait=true 默认等待至完成或 waitMs 到期；仍在运行时会如实返回 running，wait=false 立即返回。用 hang_packs 看状态。Triggers: 分析卡死 / 托管线程栈 / 映射源码.",
    "descEn": "Analyze a pack frozen.dmp with ClrMD: managed thread stacks, suspect/UI thread and source method declarations (DSH_HANG_SRC_ROOT). Source line numbers identify declarations, not the blocking statement; one dump may not establish the wait object or root cause. Completed results are reused unless refresh=true; refresh only after source configuration or evidence changes. wait=true waits up to waitMs and may return running; wait=false returns immediately. Check hang_packs for state.",
    "params": [
      {
        "name": "id",
        "type": "string",
        "required": true,
        "zh": "证据包 id（来自 hang_packs，必须含 frozen.dmp）",
        "en": "Pack id from hang_packs (must contain frozen.dmp)"
      },
      {
        "name": "wait",
        "type": "boolean",
        "zh": "是否等分析完成，默认 true",
        "en": "Wait for the analysis to finish (default true)"
      },
      {
        "name": "waitMs",
        "type": "number",
        "zh": "wait=true 时最长等待毫秒，默认 300000",
        "en": "Max wait in ms when wait=true (default 300000)"
      },
      {
        "name": "refresh",
        "type": "boolean",
        "zh": "已缓存完成结果时是否强制重算（改了 DSH_HANG_SRC_ROOT 后用）",
        "en": "Re-run even if a finished analysis is cached (use after changing DSH_HANG_SRC_ROOT)"
      }
    ]
  },
  "hang_delete": {
    "name": "hang_delete",
    "descZh": "删除卡死证据包（**本地删除、不可恢复**；dump 有数百 MB）。**必须显式 confirm=true**。给 id 删一个，或 all=true 清空全部。Triggers: 删证据包 / 清空卡死证据 / hang delete.",
    "descEn": "Delete hang evidence packs (LOCAL, irreversible — dumps are hundreds of MB). confirm=true is required. Give id to delete one pack, or all=true to clear every pack.",
    "params": [
      {
        "name": "id",
        "type": "string",
        "zh": "要删除的证据包 id",
        "en": "Pack id to delete"
      },
      {
        "name": "all",
        "type": "boolean",
        "zh": "true = 清空证据目录里全部证据包",
        "en": "Delete every pack in the evidence dir"
      },
      {
        "name": "confirm",
        "type": "boolean",
        "required": true,
        "zh": "必须为 true —— 删除不可恢复",
        "en": "Must be true — deletion is irreversible"
      }
    ]
  },
  "perf_probe": {
    "name": "perf_probe",
    "descZh": "**UI 线程卡顿「检测器」（不出调用链）。** 要回答「**是哪串代码 / 哪个调用链**导致的卡顿」，**不要用本工具**，直接 `perf_trace` → `perf_hotstacks`。本工具只做一件事：循环测客户端主窗口消息响应耗时（空闲毫秒级、UI 忙则同步挂起），统计 P50/P95/P99、记录每次超过阈值的卡顿事件，capture=shot 时卡顿瞬间截图，capture=dump 时首次卡顿自动抓全 dump。返回报告 JSON 与证据目录。**测量口径（2026-09-11 本机标定，必读）**：只测 **UI 线程消息泵** —— ①非 UI 线程的卡顿（GC/IO/worker/后台线程）**结构性测不到**（标定：后台线程每 3s 阻塞 2000ms → 110~191 个样本命中 0 次、max 仅 8~9ms，与空闲无异）；②阻塞若完全落在两次采样之间会整段错过（120ms 阻塞在 100ms 采样下只中 1/5）；③**P50 恒为 0ms** 是常态（周期性卡顿下多数采样落在空闲期），判断卡顿看 max 与命中数；④「0 次卡顿」只说明 UI 线程没有超过阈值的阻塞，**不等于客户端流畅** —— **不要拿它下\"客户端不卡\"的结论**。调参：找 ≥500ms 卡顿用 thresholdMs 200~300（别正好取 500 —— 实测 500ms 阻塞测得 492ms 会被阈值挡掉）、intervalMs 100~150；非 UI 线程的卡顿请改用 `perf_trace`/`perf_hotstacks`（调用链）或 `perf_dump`。Triggers: 卡顿分析（**仅限 UI 线程阻塞**）/ 测卡顿 / 性能监测 / UI stutter.",
    "descEn": "**UI-thread stutter DETECTOR (produces no call chain).** To answer \"**which code / which call chain** causes the stutter\", do NOT use this tool — go straight to `perf_trace` then `perf_hotstacks`. What this tool does: loops a window-message round trip against the target client main window, reports P50/P95/P99 and every event over the threshold. capture=log (default) only records; capture=shot screenshots the stall; capture=dump grabs a full dump on the first stall (hundreds of MB). MEASUREMENT SCOPE (calibrated on this machine 2026-09-11 — read before concluding): it only measures the UI-thread message pump, so (a) non-UI-thread stalls (GC / IO / worker / background threads) are structurally invisible (calibration: background thread blocked 2000ms every 3s -> 0 hits over 110-191 samples, max 8-9ms, indistinguishable from idle); (b) a block falling entirely between two samples is missed (120ms block with 100ms sampling -> 1/5 hits); (c) P50 is normally 0ms even while stalling - judge by max and hit count; (d) \"0 stutters\" only means no UI-thread block above the threshold, NOT that the client is smooth. Tuning: to catch >=500ms stalls use thresholdMs 200-300 (a 500ms block measures ~492ms, so a 500 threshold can reject it) and intervalMs 100-150. The JSON result carries measurementScope with these limits.",
    "params": [
      {
        "name": "seconds",
        "type": "number",
        "mcpDefault": 60,
        "zh": "监测时长秒数，默认 60（建议用户操作复现卡顿的操作场景）",
        "en": "Sampling duration in seconds"
      },
      {
        "name": "thresholdMs",
        "type": "number",
        "mcpDefault": 500,
        "zh": "卡顿判定阈值毫秒，默认 500。注意：阈值取 500 时，恰好 500ms 的阻塞（实测 492~513ms）会被判不出 —— 要抓这类卡顿请用 200~300",
        "en": "Stutter threshold in ms. 500 can miss a ~500ms block (measures 492-513ms) - use 200-300 to catch those"
      },
      {
        "name": "capture",
        "type": "string",
        "enum": [
          "log",
          "shot",
          "dump"
        ],
        "mcpDefault": "log",
        "zh": "log（默认，只记录）| shot（卡顿时截图）| dump（首次卡顿抓全 dump，数百 MB）",
        "en": ""
      },
      {
        "name": "intervalMs",
        "type": "number",
        "mcpDefault": 300,
        "zh": "采样间隔毫秒，默认 300。阻塞时长与采样间隔同量级时命中率骤降（120ms 阻塞 + 100ms 采样 → 1/5），要抓短卡顿请调小",
        "en": "Sampling interval in ms. Hit rate collapses when the block is the same order as the interval (120ms block + 100ms sampling -> 1/5)"
      }
    ]
  },
  "perf_report": {
    "name": "perf_report",
    "descZh": "读**最近一次** perf_probe 的监测报告（P50/P95/P99/卡顿事件列表）。它读的是\"上一次\"、不保证是刚才 —— 返回里带报告时间与陈旧告警，**先看它再下结论**。Triggers: 上次卡顿结果 / 性能报告.",
    "descEn": "Read the most recent perf_probe report (P50/P95/P99 + stall events).",
    "params": []
  },
  "perf_dump": {
    "name": "perf_dump",
    "descZh": "抓**此刻**的现场快照（procdump -ma，会挂起进程几秒）并自动分析：UI 线程托管栈 + 锁热点线程 Top 5；**返回 dumpPath**（可直接喂 perf_analyze / perf_heap）。⚠ 它只回答\"**此刻谁在栈上**\"，**不回答**\"谁在反复调用它\" —— 间歇性卡顿/重绘风暴请用 perf_trace → perf_hotstacks；客户端已经卡死时**先用它取证**，不要先 ui_launch(force=true) 把现场杀掉。**代码级证据（行号）走这条通路**：dump 分析会顺带做**源码映射**（配了 DSH_PERF_SRC_ROOT 时给出 `← 相对路径:行号`）——\"到底哪一行\"从这里拿；而 ETW 那条（perf_hotstacks）**只到 `模块!类型.方法`，不做源码映射**，别指望它给行号。Triggers: 抓 dump / 抓内存快照 / dump 分析 / 卡死现场取证.",
    "descEn": "Capture a full memory dump of the running client (procdump -ma — this SUSPENDS the process for a few seconds, so the user sees a brief freeze) and immediately analyse it: UI thread managed stack + top lock-holding threads, and returns dumpPath (absolute dump path — feed it to perf_analyze / perf_heap). It answers only \"who is on the stack RIGHT NOW\", NOT \"who keeps calling it\": for intermittent freezes / repaint storms use perf_trace then perf_hotstacks; if the client is frozen right now, capture BEFORE ui_launch(force=true) destroys the scene. Dumps are hundreds of MB and land in the perf evidence dir; ask the user before deleting. SOURCE LINES come from THIS path: dump analysis also maps frames to source (with DSH_PERF_SRC_ROOT configured it prints \"← relative/path.cs:line\") — that is where a file:line answer comes from. The ETW path (perf_hotstacks) resolves symbols to module!type.method only and does NOT map to source lines.",
    "params": [
      { "name": "analyze", "type": "boolean", "zh": "是否采集后立即分析，默认 true；false 只等待 dump 完成，随后可调用 perf_analyze。", "en": "Default true. Set false to return once the dump is captured, then use perf_analyze separately." },
      {
        "name": "note",
        "type": "string",
        "zh": "场景备注（写入证据目录 note.txt）",
        "en": "Scenario note written alongside the evidence"
      }
    ]
  },
  "perf_analyze": {
    "name": "perf_analyze",
    "descZh": "对**已有** dump 文件跑 DumpStack(ClrMD) 分析：UI 线程栈 + 锁热点线程。dump 从哪来：perf_dump 返回的 `dumpPath`（或 perf_probe(capture=\"dump\") / hang 证据包里的 frozen.dmp）。Triggers: 分析 dump / 重新分析 dump.",
    "descEn": "Re-run the ClrMD analysis (UI thread stack + hot lock threads) on an existing dump file.",
    "params": [
      {
        "name": "dumpPath",
        "type": "string",
        "required": true,
        "zh": "dump 文件绝对路径",
        "en": "Absolute path to the .dmp file"
      }
    ]
  },
  "perf_heap": {
    "name": "perf_heap",
    "descZh": "**托管堆**类型统计 Top N（对象数/总字节），内存泄漏初筛——两次 dump 对比同一类型的对象数增长即泄漏嫌疑。⚠ **测量口径（先读再下结论）**：① 只统计**托管堆**；WPF 客户端的内存大头常常是**非托管**（位图/字体句柄/COM/native 缓冲）与**地址空间碎片**，这些**结构性测不到** —— 所以「托管堆没涨」**不能**推出「没有泄漏」；② 两次采样之间的**未回收垃圾**会被读成增长（对比时请让用户先静置/触发一次 GC，或把间隔拉长）；③ 输出只有**类型 + 字节数**，**没有保留链 / GC root 路径** ⇒ 它能告诉你「哪个类型在涨」，**答不了**「哪段代码泄漏」；④ 用户说的「内存」多半是**任务管理器的工作集**，与本工具的托管堆口径**不是一回事**，收尾时请分开报。Triggers: 堆统计 / 内存泄漏 / heap stats / 托管堆.",
    "descEn": "**Managed** heap type census (object count / total bytes per type, Top N) — the first cut of a memory leak hunt: take two dumps and compare the same type across them. MEASUREMENT SCOPE (read before concluding): (a) MANAGED heap only — a WPF client's growth is often UNMANAGED (bitmaps, font handles, COM, native buffers) or address-space fragmentation, none of which this can see, so \"the managed heap did not grow\" does NOT prove \"no leak\"; (b) garbage not yet collected between the two samples reads as growth (let the client settle / force a GC, or widen the interval); (c) the output has types and byte counts only — NO retention paths / GC roots — so it cannot answer \"which code leaks\"; (d) when the user says \"memory\", they usually mean the working set in Task Manager, which is a different measurement — report both separately.",
    "params": [
      {
        "name": "dumpPath",
        "type": "string",
        "required": true,
        "zh": "dump 文件绝对路径",
        "en": "Absolute path to the .dmp file"
      },
      {
        "name": "topN",
        "type": "number",
        "zh": "Top N 类型，默认 30",
        "en": "Top N types (default 30)"
      }
    ]
  },
  "perf_gcroot": {
    "name": "perf_gcroot",
    "descZh": "**堆 GC root / 保留链**（补 perf_heap 答不了的那半：「**谁 keep 住了这个对象**」）。走自建 ClrMD 分析器 HeapRoots：无 `type` 时给托管堆 Top 类型（同 perf_heap 口径）；给 `type`（类型名子串）时，额外对该类型的对象做 **GC root → 对象** 的最短保留链（root 种类 + 沿途每一层的类型名）——把链上的持有者断开，对象才能被回收。这正是 PerfView「!gcroot」那类能力。⚠ 口径（必须转达）：① 只看**托管堆**，非托管（位图/字体句柄/COM/native 缓冲）与工作集看不到；② **单次快照**，count/bytes 大 ≠ 泄漏（泄漏要同一类型跨时间增长，隔段时间再抓一份对比）；③ 保留链是有界 BFS 的**最短一条**，不是全部引用者。先用 perf_dump 抓 dump（或已有 dump）再喂它。Triggers: gcroot / 保留链 / 谁持有对象 / 谁 keep 住 / 引用链 / 内存泄漏定位 / retention path.",
    "descEn": "**Heap GC roots / retention chains** — the half perf_heap cannot answer: \"**what keeps this object alive**\". Uses a self-built ClrMD analyzer (HeapRoots): without `type` it gives the managed-heap Top types (same as perf_heap); with `type` (a type-name substring) it additionally finds, for objects of that type, the shortest **GC root → object** retention chain (root kind + the type name at each hop) — break a holder on that chain and the object becomes collectable. This is PerfView's `!gcroot`-style capability. SCOPE (must relay): (a) MANAGED heap only — unmanaged (bitmaps/font handles/COM/native buffers) and working set are invisible; (b) SINGLE snapshot — large count/bytes is NOT a leak (a leak is the same type growing over time; take a second dump later and compare); (c) the chain is the SHORTEST one from a bounded BFS, not every referrer. Take a dump first with perf_dump (or reuse one).",
    "params": [
      {
        "name": "dumpPath",
        "type": "string",
        "required": true,
        "zh": "dump 文件绝对路径（perf_dump 抓的，或已有的 .dmp）。",
        "en": "Absolute path to the .dmp (from perf_dump, or an existing one)."
      },
      {
        "name": "type",
        "type": "string",
        "zh": "类型名**子串**（如 `WidgetType` / `Bitmap` / `EventHandler`）。给了才算保留链；不给只出 Top 类型。",
        "en": "Type-name SUBSTRING (e.g. WidgetType / Bitmap / EventHandler). Retention chains are computed only when given; otherwise Top types only."
      },
      {
        "name": "top",
        "type": "number",
        "zh": "Top 类型数，默认 30（5~100）。",
        "en": "Top type count, default 30 (5-100)."
      },
      {
        "name": "paths",
        "type": "number",
        "zh": "最多回溯几条保留链，默认 5（1~50）。堆很大时别调太高。",
        "en": "Max retention chains to return, default 5 (1-50). Keep it modest on big heaps."
      }
    ]
  },
  "perf_trace": {
    "name": "perf_trace",
    "descZh": "ETW 采样剖析（**要\"从卡顿走到完整调用链\"就用它**，别靠猜）。action=start 起采样 → 你复现问题 → action=stop 产出 .etl（或 action=run 限时自动停）。与 dump 的分工：perf_dump 是**一个瞬间**的快照，只能回答\"此刻谁在栈上\"；本工具连续采样，能回答\"**谁在反复调用它、它又调用了谁**\"，因此对间歇性卡顿/重绘风暴才有效。采集同时启用 CPU 与 DotNet 预设（少了 DotNet 就解不出托管方法名）。要求：**DSH 需以管理员身份运行**（ETW 内核会话），且 .etl 可能数百 MB。跑完用 perf_hotstacks 出调用链。Triggers: 抓 trace / 调用链 / 重绘卡顿定位 / ETW 采样.",
    "descEn": "ETW sampling profiler — **use this to get from \"the UI stutters\" to a full call chain** instead of guessing. action=start begins sampling (you reproduce the problem), action=stop produces the .etl, action=run does start→wait seconds→stop. Difference from perf_dump: a dump is ONE instant and can only say \"who was on the stack\"; this samples continuously, so it can say **who keeps calling what** — which is what intermittent stutter / repaint storms need. Captures CPU + DotNet presets together (without DotNet, managed method names will not resolve). Requires DSH to run as ADMIN (ETW kernel session). The .etl can be hundreds of MB. Then call perf_hotstacks on the .etl to get the chains.",
    "params": [
      {
        "name": "action",
        "type": "string",
        "enum": [
          "start",
          "stop",
          "run",
          "cancel",
          "status"
        ],
        "zh": "start（起采样，等你复现）| stop（停并产出 etl）| run（默认：起→等 seconds 秒→停）| cancel（放弃）| status（**查采样在不在跑**：running / 已跑多久 / 当前 etl 大小；running 的依据是我们 start 时写的会话标记，不是查询 xperf —— 另有 samplerProcessFound 作旁证，null = 查不到）",
        "en": "start | stop | run (default) | cancel | status = is a session running (running comes from our own session marker, not from querying xperf; samplerProcessFound is corroborating and null means unknown)"
      },
      {
        "name": "seconds",
        "type": "number",
        "zh": "action=run 时的采集秒数，默认 20（建议够你复现一次问题）",
        "en": "For action=run: how long to sample (default 20)"
      },
      {
        "name": "profile",
        "type": "string",
        "enum": [
          "cpu",
          "dotnet",
          "general"
        ],
        "zh": "cpu（默认，= CPU+DotNet，能解托管名）| dotnet | general",
        "en": "cpu (default: CPU+DotNet, resolves managed names) | dotnet | general"
      },
      {
        "name": "tag",
        "type": "string",
        "zh": "证据目录后缀标签，便于归档（如 repaint-storm）",
        "en": "Evidence-dir suffix tag, e.g. repaint-storm"
      },
      {
        "name": "etlPath",
        "type": "string",
        "zh": "action=stop 时指定要停到哪个 .etl（填 start 返回的 etlPath）",
        "en": "For action=stop: which .etl to stop into (the etlPath returned by start)"
      },
      {
        "name": "engine",
        "type": "string",
        "enum": [
          "auto",
          "wpr",
          "xperf"
        ],
        "zh": "采集通道（默认 auto）：auto = 自检说\"这台机器的 WPR 收不了尾\"就自动改用 xperf，否则走 WPR；wpr = 强制 WPR；xperf = 强制 xperf。xperf 通道收尾时会自动多做一步 `xperf -merge` —— **模块归属只在合并那一步产生**（不合并的报告连模块名都是 ***unknown***）",
        "en": "Capture engine (default auto): auto = use WPR unless the pre-start self-check says WPR cannot finish a trace on this machine, in which case it switches to xperf; wpr = force WPR; xperf = force xperf. The xperf path does an extra `xperf -merge` on stop BECAUSE module attribution is only produced during that merge (an unmerged trace reports nothing but ***unknown***, not even module names)."
      },
      {
        "name": "skipPreflight",
        "type": "boolean",
        "zh": "true = 跳过\"采集前自检\"（默认 false）。自检会用 1~2 秒起一个极小 WPR 会话并立刻收尾，验证**这台机器的 WPR 能不能收尾**；engine=auto 时它同时决定走哪条通道；显式 engine=\"wpr\" 且自检不通过时，start 仍会执行但返回值带 warning（告诉你这次很可能产不出 etl）",
        "en": "Skip the pre-start self-check (default false). The check starts a tiny WPR session and immediately stops it to verify that WPR on this machine can finish a trace; with engine=auto its verdict ALSO routes the capture channel (broken WPR -> xperf); with an explicit engine=\"wpr\" start still runs but the result carries a warning (the etl will most likely never appear)."
      },
      {
        "name": "clr",
        "type": "boolean",
        "zh": "true = **并行再起一条 CLR 会话**（默认关），采 `Microsoft-Windows-DotNETRuntime`(GC 0x4001 + Loader|JIT 0x18) 与 `...Rundown`(0x18)，产出同目录的 `clr-events.etl`。它与内核会话是**两条独立会话**（本机 WPR 收不了尾，走 xperf 时那些参数是**纯内核 flag**，实测 276 MB 的 trace.etl 里连 e13c0d23 都没有 ⇒ 不额外起这条就**永远拿不到 GC 数据**）。停采样时会自动停掉它（stop 分支有 6 条早返回，漏停会留下一个**一直在写盘的孤儿会话**）。⚠ 它起不来**不会**推翻主采集 —— 主采集照常可用，返回值带 `clrWarning` 并写明「没有 GC 数据 ≠ 没有 GC 停顿」。跑完用 `perf_clrevents(clrEtlPath)` 出 GC 汇总。",
        "en": "true = also start a PARALLEL CLR session (default off), capturing Microsoft-Windows-DotNETRuntime (GC 0x4001 + Loader|JIT 0x18) and ...Rundown (0x18) into clr-events.etl next to the trace. It is a SECOND, independent session on purpose: WPR cannot finish a trace on this machine, and the xperf fallback uses kernel-only flags — a measured 276 MB trace.etl had no e13c0d23 at all, so without this session GC data is never collected. Stopping the capture stops this session too (the stop path has six early returns; a missed stop would leave an orphan session writing to disk forever). If it fails to start it does NOT invalidate the main capture — you get clrWarning saying \"no GC data\" is not \"no GC pauses\". Then run perf_clrevents(clrEtlPath)."
      },
      {
        "name": "jit",
        "type": "boolean",
        "zh": "true = **并行再起一条 CLR 方法/rundown 会话**（默认关），产出同目录的 `jit-methods.etl`，给 perf_flame 的「地址→方法」映射供数据 —— 这样火焰图里**客户端自己的方法能显真名**（不再是 [unknown]）。挂 `Microsoft-Windows-DotNETRuntimeRundown 0x118`：DCEnd 在**停止那一刻**触发、枚举当前所有已 JIT 方法（含窗口内新 JIT 的）⇒ 采样窗口内**低污染**（不含 StartRundown，几乎不产采样期事件）。停采样时自动停掉它（否则留孤儿会话）。⚠ 起不来不推翻主采集，带 `jitWarning` 写明「没采映射 ≠ 没有客户端代码」。停完 `perf_flame` 会**自动**发现并使用它。想抓客户端卡顿/热点的调用链就带上它。",
        "en": "true = also start a PARALLEL CLR method/rundown session (default off), producing jit-methods.etl next to the trace, feeding perf_flame's address->method map so the flame graph shows the CLIENT's OWN method names (not [unknown]). It enables Microsoft-Windows-DotNETRuntimeRundown 0x118: DCEnd fires at STOP and enumerates all currently-jitted methods (including those jitted during the window) => LOW pollution during the sampling window (no StartRundown, almost no events while sampling). Stopped automatically with the capture (else an orphan session). If it fails to start it does NOT invalidate the main capture (jitWarning: 'no method map' is not 'no client code'). perf_flame auto-discovers and uses it afterwards. Include it when you want a call chain for client-side stutter/hotspots."
      },
      {
        "name": "alloc",
        "type": "boolean",
        "zh": "true = **并行再起一条分配采样会话**（默认关），采 `GCAllocationTick`(每分配约 100KB 一次，带类型+字节) **并附调用栈**，产出同目录的 `alloc-events.etl`，给 perf_allocflame 出「**谁在分配/制造 GC 压力**」的分配火焰图（对标 PerfView 的 GC Heap Alloc Stacks）。这是 WPF 卡顿的一大常见成因（分配多 → GC 频繁 → UI 停顿）。用 xperf 命名用户会话（provider 串带字面量 `:'stack'`）。停采样时自动停掉并 `-merge`。⚠ 只对**能解 manifest 的 CLR** 有效——本机 .NET Framework 客户端正常；.NET Core/5+ 会落成 UnknownEvent。起不来不推翻主采集，带 allocWarning。建议与 jit=true 一起开（分配路径才有客户端方法名）。",
        "en": "true = also start a PARALLEL allocation-sampling session (default off), capturing GCAllocationTick (one sample per ~100KB allocated, with type + bytes) WITH call stacks into alloc-events.etl next to the trace, feeding perf_allocflame's 'who is allocating / making GC pressure' flame graph (PerfView's GC Heap Alloc Stacks). Allocation churn is a major cause of WPF stutter (alloc -> frequent GC -> UI pauses). Uses an xperf named user session (provider spec ends with the literal :'stack'). Stopped and -merged automatically. WARNING only works for a CLR whose manifest resolves — this box's .NET Framework client is fine; .NET Core/5+ falls to UnknownEvent. If it fails it does NOT invalidate the main capture (allocWarning). Best paired with jit=true so the allocation paths carry client method names."
      }
    ]
  },
  "perf_allocflame": {
    "name": "perf_allocflame",
    "descZh": "从**分配采样** etl（perf_trace(alloc=true) 的 alloc-events.etl）出**分配火焰图**——回答「**谁在分配内存 / 制造 GC 压力**」（对标 PerfView 的 GC Heap Alloc Stacks）。把 `GCAllocationTick` 事件（每~100KB 一次，带 TypeName+字节）按 (时间戳,线程) join 上调用栈，**按字节加权**折叠成自包含可交互 `alloc-flame.html` + `alloc-flame.folded`，并给出**分配大头类型 Top N**。自动复用同目录 `jit-methods.etl`（若 perf_trace(jit=true) 采了）把客户端分配路径解成真实方法名。⚠ 口径：AllocationTick 是**采样**（每~100KB 一次），权重是字节近似；**分配多 ≠ 泄漏**（多数很快被回收）——它答的是「谁在 churn / 造 GC 压力」（WPF 卡顿常见成因），查泄漏用 perf_gcroot。⚠ 分配会话是 xperf **用户会话**，事件里进程名多为 `\"Unknown\"(PID)` ⇒ 默认按目标进程名 live 查 PID 过滤（进程已退可传 pid）。Triggers: 分配火焰图 / 谁在分配 / GC 压力 / alloc / churn / 内存分配热点.",
    "descEn": "Turn an **allocation-sampling** etl (perf_trace(alloc=true)'s alloc-events.etl) into an **allocation flame graph** — answering \"**who allocates / makes GC pressure**\" (PerfView's GC Heap Alloc Stacks). It joins GCAllocationTick events (one per ~100KB, carrying TypeName+bytes) to call stacks by (timestamp,thread), folds them BYTE-WEIGHTED into a self-contained interactive alloc-flame.html + alloc-flame.folded, and lists the Top allocating types. Auto-reuses a sibling jit-methods.etl (if perf_trace(jit=true) captured one) to resolve client allocation paths to real method names. SCOPE: AllocationTick is SAMPLED (~1 per 100KB), weight is an approximation in bytes; allocating a lot is NOT a leak (most is collected fast) — it answers 'who churns / makes GC pressure' (a common WPF-stutter cause); for leaks use perf_gcroot. NOTE the alloc session is an xperf USER session whose event process names are mostly \"Unknown\"(PID), so it filters by resolving the target process name to PIDs live (pass pid if the process already exited).",
    "params": [
      {
        "name": "etlPath",
        "type": "string",
        "required": true,
        "zh": "perf_trace(alloc=true) 产出的 alloc-events.etl 绝对路径。",
        "en": "Absolute path to alloc-events.etl produced by perf_trace(alloc=true)."
      },
      {
        "name": "process",
        "type": "string",
        "zh": "目标进程名（默认 DSH_UI_PROC_NAME）。用来 live 查 PID 过滤（分配事件按 PID 认，见上）。",
        "en": "Target process name (default DSH_UI_PROC_NAME). Used to resolve PIDs live for filtering (alloc events are matched by PID)."
      },
      {
        "name": "pid",
        "type": "string",
        "zh": "直接指定目标 PID（逗号分隔多个）。进程**已退出**、tasklist 查不到名字时用它。",
        "en": "Target PID(s) directly (comma-separated). Use when the process has EXITED and tasklist can't resolve the name."
      },
      {
        "name": "symbols",
        "type": "boolean",
        "zh": "true = dumper 带 -symbols 解原生/框架帧函数名（慢）；默认 false 模块级。客户端 JIT 方法名靠 jit-methods.etl，与此无关。",
        "en": "true = dumper with -symbols to resolve native/framework frame names (slow); default module level. Client JIT method names come from jit-methods.etl, independent of this."
      },
      {
        "name": "noJit",
        "type": "boolean",
        "zh": "true = 即便同目录有 jit-methods.etl 也不用（客户端分配路径会聚成 [unknown]）。",
        "en": "true = don't use a sibling jit-methods.etl even if present (client alloc paths collapse to [unknown])."
      }
    ]
  },
  "perf_hotstacks": {
    "name": "perf_hotstacks",
    "descZh": "从 .etl 出**调用链**：最热函数排行（谁占 CPU）+ 蝶形视图（每个函数的**调用者 <-- 与 --> 被调用者**，带命中数）。focus 可只保留名字匹配该正则的函数（例如 focus=\"SciChart|KLine|你怀疑的那层\"），把几 MB 的报告压成一条可读的因果链。注意：**符号未解析的比例会在结果首行如实给出** —— 若显示大量未解析，先确认符号路径（DSH_PERF_SYMBOL_PATH）再看结论，否则\"没解析出来\"会被误当成\"没有这段代码\"。出报告耗时的关键是**符号**：符号缓存跨运行共享（默认 evidenceDir/symbol-cache，DSH_PERF_SYMBOL_CACHE 可覆盖），所以同一个 etl 重跑通常快很多；首次分析某台机器会从微软公网下载 pdb（实测可达 1GB+、几十分钟）。若超时，症状是 xperf 长时间 ~0% CPU 且报告 0 字节 —— 这时**别调小 timeoutMs**，改为：加 process 过滤、用 focus 收窄、或先 offline:true 只拿原生帧。Triggers: 出调用链 / 热点栈 / 谁调用了它 / hotstacks.",
    "descEn": "Turn a .etl into a **call chain**: hottest-function ranking (who burns CPU) + butterfly view (each function's **callers <-- and --> callees**, with hit counts). focus keeps only functions whose name matches the regex (e.g. \"SciChart|KLine|<your suspect layer>\"), compressing a multi-MB report into one readable causal chain. NOTE: the **unresolved-symbol ratio is reported on the first line** — if it is high, fix symbols (DSH_PERF_SYMBOL_PATH) before drawing conclusions, otherwise \"symbols did not resolve\" gets misread as \"that code was never called\".",
    "params": [
      {
        "name": "etlPath",
        "type": "string",
        "required": true,
        "zh": "perf_trace 产出的 .etl 绝对路径",
        "en": "Absolute path to the .etl produced by perf_trace"
      },
      {
        "name": "focus",
        "type": "string",
        "zh": "正则：只保留名字匹配的函数（模块名或方法名片段，如 SciChart|OnRender|你的 VM 名）",
        "en": "Regex: keep only matching functions (module or method fragment)"
      },
      {
        "name": "process",
        "type": "string",
        "zh": "进程名正则（**建议填**：默认用 DSH_UI_PROC_NAME；不填=报告含全系统栈，统计更杂）。注意：它只筛选**统计口径**，不会减少符号解码量",
        "en": "Process name regex (recommended; defaults to DSH_UI_PROC_NAME)"
      },
      {
        "name": "topN",
        "type": "number",
        "zh": "排行/链条数，默认 15",
        "en": "Ranking/chain count, default 15"
      },
      {
        "name": "minHits",
        "type": "number",
        "zh": "蝶形视图最小命中数，默认 5（调大更聚焦、调小更全）",
        "en": "Butterfly-view minimum hits, default 5"
      },
      {
        "name": "offline",
        "type": "boolean",
        "zh": "true = 不配符号服务器（快，但原生帧多为 unknown）",
        "en": "true = skip the symbol server (fast, but native frames stay unknown)"
      },
      {
        "name": "timeoutMs",
        "type": "number",
        "zh": "出报告超时毫秒，默认 900000；系统级 trace 需要调大或改用 process 过滤",
        "en": "Report timeout in ms, default 900000"
      },
      {
        "name": "debugSymbols",
        "type": "boolean",
        "zh": "true = 让 xperf 打印符号查找细节（结果在 xperfRaw，成功/失败都有）。仅当怀疑「卡在符号解码」时用：症状是 xperf 长时间 ~0% CPU 且报告一直 0 字节",
        "en": "true = let xperf print symbol-lookup details (returned in xperfRaw on success and failure alike)"
      }
    ]
  },
  "perf_clrevents": {
    "name": "perf_clrevents",
    "descZh": "从带 CLR provider 的 .etl 汇总 GC 次数/停顿、托管堆和锁争用。默认 scope=machine-wide，统计整份 ETL 的全部进程，不能归因目标客户端；传 pid 只统计单个目标进程，并返回过滤前后事件数。无 CLR provider、目标 PID 没有 runtime 事件、解码失败/超时/超限均报告未知而不是 GC 0 次；目标无事件时 state=not-captured-for-target。用 perf_trace(clr=true) 采 CLR 数据，纯内核 ETL 不含这些事件。暂停按同一 PID 与 CLR 实例的 SuspendEEStart→RestartEEStop 配对；整机模式的合计是各进程暂停之和，不是整机共同冻结时长。topPauses 与 heapProcessId 标明归属；tracerpt 绝对时刻可能有约一分钟偏移，时长差值不受影响。Triggers: GC 停顿 / GC 次数 / 托管堆 / 锁争用 / CLR 事件.",
    "descEn": "Summarize CLR GC counts/pauses, managed heap and contention from an ETL containing the CLR provider. Defaults to scope=machine-wide across ALL processes; these totals are not attributable to the target client. Pass pid to select one process; original and filtered event counts are returned. Missing CLR provider, no runtime events for the selected PID, decode failure, timeout or size limit mean unknown, not zero GC; an absent target returns state=not-captured-for-target. Capture with perf_trace(clr=true); kernel-only ETLs lack CLR events. Pause pairs require the same PID and CLR instance (SuspendEEStart to RestartEEStop). Machine-wide pause totals sum individual process pauses, not simultaneous machine suspension. topPauses and heapProcessId identify owners. Tracerpt absolute times may have a roughly one-minute offset; duration differences are unaffected.",
    "params": [
      { "name": "reuse", "type": "boolean", "zh": "显式复用有匹配输入/工具/产物指纹的 XML；默认 false。", "en": "Reuse XML only when its input, decoder and artifact manifest match; default false." },
      {
        "name": "etlPath",
        "type": "string",
        "required": true,
        "zh": ".etl 绝对路径。**内核通道采出来的 etl 会报「没采」**（里面没有 CLR provider）—— 要 GC 数据请先用 perf_trace(clr=true) 采。",
        "en": "Absolute .etl path. An etl from the kernel channel reports \"never captured\" because it has no CLR provider — capture with perf_trace(clr=true) to get GC data."
      },
      {
        "name": "pid",
        "type": "string",
        "zh": "可选，单个 Windows PID（如 32412）。不传时 scope=machine-wide，统计全部进程；传入后仅统计该 PID，没有对应 CLR runtime 事件时报告未采集到目标，不能解释为 GC 0 次。",
        "en": "Optional single Windows PID, e.g. 32412. Omit for machine-wide totals. When supplied, only that PID is summarized; no matching CLR runtime events means not captured for this target, not zero GC."
      },
      {
        "name": "xmlPath",
        "type": "string",
        "zh": "XML 输出位置，默认按 attempt 隔离；已有 XML 必须额外传 reuse=true 并通过指纹验证才复用。",
        "en": "XML output location; attempts use unique paths by default. Existing XML requires reuse=true and matching fingerprints."
      },
      {
        "name": "maxXmlMb",
        "type": "number",
        "zh": "解码体积上限（MB，默认 2048）。解码体积实测是 etl 的 4~6×，几百 MB 的系统 trace 会变成 GB 级 —— 超了**不解码**并如实报估算值与「未知，不是 0」，而不是默默生成一个 GB 文件。",
        "en": "Decoded-size ceiling in MB (default 2048). Decoding measured 4-6x the etl, so a few-hundred-MB system trace becomes gigabytes; above the ceiling it does NOT decode and reports the estimate plus \"unknown, not 0\" instead of silently writing a GB file."
      },
      {
        "name": "timeoutMs",
        "type": "number",
        "zh": "tracerpt 每步超时毫秒（默认 900000）；读摘要那步实测 79.5 MB 的 etl 约 14 秒。",
        "en": "Per-step tracerpt timeout in ms (default 900000). The summary pass measured ~14s on a 79.5 MB etl."
      }
    ]
  },
  "perf_flame": {
    "name": "perf_flame",
    "descZh": "从一个 .etl 出 **CPU 火焰图**（从根到叶的整棵 CPU 时间树）—— 补 perf_hotstacks 给不了的那半：hotstacks 是**文本**蝶形（调用者/被调用者对），本工具是**可点开、可缩放、可搜索**的图（对标 PerfView 的招牌视图）。走 `xperf -a dumper`（逐样本 + 每帧一行的 Stack 事件，按 (时间戳,线程) join 出完整栈），**流式折叠 + 按进程过滤**成 folded stacks。产物两个：`flame.html`（**自包含**、内联 SVG+JS、浏览器直接打开、无需联网）与 `flame.folded`（可直接拖进 https://speedscope.app，或喂 flamegraph.pl）。默认 **模块模式**（快）：每帧塌到模块级 —— 一眼看出 SciChart / WPF / clr / 客户端各占多少 CPU；⚠ **客户端自己的方法名解不出**（客户端程序集是 JIT 的、dbghelp 认地址认不出方法，见 docs/perfview-parity.md §3），会聚成一条 `[unknown]` 带（那多半就是客户端代码，**不是「未知开销」**；§4 的地址→方法映射接线后会显出真名）。symbols=true 才连符号服务器解**原生/框架**帧的函数名（慢）。成本：dumper 的 CSV 是 etl 的 ~7×（几百 MB etl → 1~2GB CSV），本工具流式读、按进程过滤、读完默认删（keepCsv 可留、csvPath 可复用）。Triggers: 火焰图 / flamegraph / CPU 调用树 / 谁在烧 CPU / 可视化热点 / speedscope.",
    "descEn": "Turn a .etl into a **CPU flame graph** (the whole root-to-leaf CPU-time tree) — the half perf_hotstacks cannot give: hotstacks is a TEXT butterfly (caller/callee pairs), this is a clickable / zoomable / searchable graph (PerfView's signature view). It runs `xperf -a dumper` (per-sample events + one-frame-per-row Stack events joined by (timestamp,thread) into full stacks) and folds them into collapsed stacks, STREAMING + filtered to one process. Two artifacts: flame.html (SELF-CONTAINED inline SVG+JS, opens in any browser, no network) and flame.folded (drag onto https://speedscope.app, or feed flamegraph.pl). Default MODULE mode (fast): each frame collapses to its module — you instantly see how much CPU is in SciChart vs WPF vs clr vs the client; WARNING the client's OWN methods do NOT resolve (its assemblies are JIT-compiled; dbghelp cannot name a JIT address, see docs/perfview-parity.md §3) and collapse into an `[unknown]` band (that band is mostly the client's own code, NOT 'unknown overhead'; §4's address->method map will name it). symbols=true resolves native/framework frame names via the symbol server (slow). Cost: the dumper CSV is ~7x the etl (a few-hundred-MB etl -> 1-2GB CSV); this tool stream-reads it filtered to the process and deletes it afterwards by default (keepCsv to keep, csvPath to reuse).",
    "params": [
      {
        "name": "etlPath",
        "type": "string",
        "required": true,
        "zh": "perf_trace 产出的 .etl 绝对路径（必填）。",
        "en": "Absolute path to the .etl produced by perf_trace."
      },
      {
        "name": "process",
        "type": "string",
        "zh": "只折叠该进程名（正则，默认 DSH_UI_PROC_NAME）。火焰图**必须按进程折叠**，否则整机所有进程的栈会混成一锅（dumper 是系统级的）。",
        "en": "Fold only this process (regex; defaults to DSH_UI_PROC_NAME). A flame graph MUST be per-process, otherwise all processes' stacks mix together (dumper is machine-wide)."
      },
      {
        "name": "symbols",
        "type": "boolean",
        "zh": "true = dumper 带 -symbols 解析**原生/框架**帧的函数名（慢，走符号服务器）；默认 false = 模块级（快）。⚠ 客户端自己的 JIT 方法名**两种模式都解不出**（见 §3/§4）。",
        "en": "true = run dumper with -symbols to resolve native/framework frame names (slow, hits the symbol server); default false = module level (fast). NOTE the client's own JIT'd method names resolve in NEITHER mode (see §3/§4)."
      },
      {
        "name": "csvPath",
        "type": "string",
        "zh": "复用一份已生成的 dumper CSV（跳过重新解码，省几分钟 + 省 1~2GB 重复落盘）。",
        "en": "Reuse an already-generated dumper CSV (skip re-decoding; saves minutes and 1-2GB of rewrite)."
      },
      {
        "name": "keepCsv",
        "type": "boolean",
        "zh": "true = 折叠后保留那份 GB 级 dumper CSV（默认删；folded/html 已经落好）。",
        "en": "true = keep the GB-scale dumper CSV after folding (default deletes it; folded/html are already written)."
      },
      {
        "name": "jitEtl",
        "type": "string",
        "zh": "CLR 方法/rundown 会话产出的 etl（perf_trace(jit=true) 的 jit-methods.etl）。**默认自动发现** kernel etl 同目录的 `jit-methods.etl`，无需手传；传了就用指定的那份。有它，客户端自己的 `\"Unknown\"` JIT 帧会解成**真实托管方法名**（§4，本机实测 join 成立）。",
        "en": "The etl from the CLR method/rundown session (perf_trace(jit=true)'s jit-methods.etl). AUTO-DISCOVERED next to the kernel etl by default — no need to pass it; pass to override. With it, the client's own `\"Unknown\"` JIT frames resolve to REAL managed method names (§4, join proven on this box)."
      },
      {
        "name": "noJit",
        "type": "boolean",
        "zh": "true = 即便同目录有 jit-methods.etl 也**不用**（只要模块级火焰图，省一次 tracerpt 解码）。",
        "en": "true = do NOT use a sibling jit-methods.etl even if present (module-level flame only; skips a tracerpt decode)."
      },
      {
        "name": "timeoutMs",
        "type": "number",
        "zh": "dumper 解码超时毫秒（默认 900000）。dumper 的 CSV 是 etl 的 ~7×，大 etl 很慢。",
        "en": "dumper decode timeout ms (default 900000). The dumper CSV is ~7x the etl; large etls are slow."
      }
    ]
  },
  "perf_breakdown": {
    "name": "perf_breakdown",
    "descZh": "离线细分已有ETLX/ETL/ETL.ZIP的CPU采样：显式指定PID、可选TID和相对毫秒时间窗，按方法/模块子串组统计样本占比、首末样本时间、热点方法与分桶时间线。适合比较构造、布局、SVG、GIF等路径；自定义分组通过groupsJson传入，默认使用通用WPF/SVG/GIF组。无需重新点击或采集，不自动猜UI线程。分组包含子调用且可能重叠，不能相加；样本数不是毫秒，首末样本跨度不是执行时长或屏幕首帧。缺栈/符号不足明确报告；零命中不证明未执行。返回紧凑摘要，完整分桶与示例栈写独立报告。ETLX直接读，ETL转换和ZIP解包只写本次证据目录；不下载原生符号。首次使用先npm run build:perf-analysis，宿主升级后重新连接。",
    "descEn": "Offline CPU sample breakdown of an existing ETLX/ETL/ETL.ZIP. Require an explicit PID; optionally select TID and a relative-millisecond window. Reports inclusive group counts, percentages, first/last sample timestamps, hot frames, and a bounded timeline. groupsJson accepts custom literal method/module substrings; default groups cover WPF, SVG, GIF, charts and JIT. No live process actions or UI-thread guessing. Overlapping inclusive groups must not be added; counts are NOT milliseconds and sample spans are NOT execution durations or screen-first-frame latency. Missing stacks/symbols and empty samples are explicit. Returns a compact summary plus a full report path. ETLX is read directly; ETL conversion and ZIP extraction use an isolated evidence directory. No native symbol downloads. Build the helper with npm run build:perf-analysis and reconnect upgraded hosts.",
    "params": [
      { "name": "etlPath", "type": "string", "required": true, "zh": "已完成采集的ETLX/ETL/ETL.ZIP绝对路径；已有ETLX最快。", "en": "Absolute path to a completed ETLX/ETL/ETL.ZIP. Existing ETLX is fastest." },
      { "name": "pid", "type": "integer", "required": true, "minimum": 1, "maximum": 2147483647, "zh": "记录中的目标PID，不按当前运行进程推断。", "en": "Target PID in the trace, never inferred from a live process." },
      { "name": "tid", "type": "integer", "minimum": 1, "maximum": 2147483647, "zh": "记录中的OS线程ID；省略统计该PID全部线程。", "en": "OS thread ID in the trace. Omit to include all threads of the PID." },
      { "name": "startMs", "type": "number", "minimum": 0, "zh": "相对记录起点的窗口起始毫秒，默认0（包含）。", "en": "Inclusive start in milliseconds relative to trace start; default 0." },
      { "name": "endMs", "type": "number", "minimum": 0, "zh": "窗口结束毫秒（不包含），须大于startMs；省略到记录末尾。", "en": "Exclusive window end, greater than startMs; omit for trace end." },
      { "name": "groupsJson", "type": "string", "zh": "JSON数组，每组{name,patterns:[子串]}，最多32组、每组16个子串；大小写不敏感、OR匹配；[]禁用分组。", "en": "JSON array of {name,patterns:[literal substring]}, up to 32 groups and 16 patterns each. Case-insensitive OR matching; [] disables groups." },
      { "name": "top", "type": "integer", "minimum": 1, "maximum": 50, "zh": "热点方法/线程数量，默认15，上限50。", "en": "Hot frame/thread limit, default 15, maximum 50." },
      { "name": "binMs", "type": "integer", "minimum": 1, "maximum": 60000, "zh": "分桶宽度毫秒，默认100；窗口过长时自动增大到最多1000桶。", "en": "Timeline bin width in milliseconds, default 100; enlarged for long windows to at most 1000 bins." }
    ]
  },
  "perf_uifreeze": {
    "name": "perf_uifreeze",
    "descZh": "**UI 冻结分析**——复刻 dotTrace/PerfView 的「UI Freeze」视图，回答「UI 线程冻了几次、每次多久、卡在哪条调用链」（比如同步 HTTP 卡在 `HttpUtility.HttpGet`）。后端是**真 PerfView.exe 采集**（`/threadTime` 线程时间）+ 自研 TraceEvent 提取器 `UiFreezeStacks`（PerfView 的 `ThreadTimeStackComputer` 引擎）。**判据用 dotTrace 的标准**：UI 冻结 = 主 UI 线程的**消息泵间隙 > 200ms**（「窗口消息 >200ms 没被泵」或「单条消息处理 >200ms」）——所以一直在泵消息的空闲**不算**卡顿（这点是关键，纯看线程 blocked 时长会把空闲当卡顿）。自动认主 UI 线程（取泵消息最多的那条）；WOW64 栈自动拼接、托管方法名靠 etl 里的 CLR rundown（**不连 msdl**）、内核/user32 符号只用本地缓存。**两段式**：action=start 起采集 → 你手动复现卡顿（如冷启点进那个页面/按钮）→ 页面一出来就 action=stop 停并分析。输出每次冻结的时长 + **托管主因调用链**。⚠ 采集是系统级 ETW（需管理员），窗口越短解析越快越干净——复现完尽快 stop。Triggers: UI 冻结 / 卡在等什么 / 同步接口卡 UI / wall clock / UI Freeze / 界面卡死几秒 / 为什么加载慢 / dotTrace.",
    "descEn": "**UI-freeze analysis** — replicates dotTrace/PerfView's \"UI Freeze\" view: how many times the UI thread froze, for how long each, and the call chain it was stuck in (e.g. a synchronous HTTP in HttpUtility.HttpGet). Backend is the REAL PerfView.exe capture (/threadTime) + an in-house TraceEvent extractor (UiFreezeStacks, built on PerfView's ThreadTimeStackComputer). Uses dotTrace's exact criterion: a UI freeze = a message-pump gap > 200 ms on the main UI thread (window messages not pumped for >200 ms, OR one message taking >200 ms) — so a thread that keeps pumping (idle-waiting for input) is NOT a freeze (crucial: raw blocked-time would count idle as freeze). Auto-detects the main UI thread (the one that pumps the most); WOW64 stacks auto-stitched; managed names come from the CLR rundown in the etl (no msdl); kernel/user32 symbols from local cache only. TWO-STEP: action=start begins capture → you reproduce the freeze (cold-click into the view/button) → action=stop as soon as it loads. Output: each freeze's duration + the managed root-cause chain. WARNING system-wide ETW (needs admin); shorter window = faster/cleaner — stop promptly.",
    "params": [
      {
        "name": "action",
        "type": "string",
        "enum": ["start", "stop"],
        "zh": "start = 起 PerfView /threadTime 采集（之后你去复现卡顿）；stop = 停并分析出 UI 冻结段。",
        "en": "start = begin PerfView /threadTime capture (then reproduce the freeze); stop = stop and analyze the UI-freeze spans."
      },
      {
        "name": "process",
        "type": "string",
        "zh": "目标进程名（默认 DSH_UI_PROC_NAME）。用它把分析范围锁到目标进程、并自动查 pid。",
        "en": "Target process name (default DSH_UI_PROC_NAME). Scopes analysis to it and auto-resolves its pid."
      },
      {
        "name": "tid",
        "type": "string",
        "zh": "目标 UI 线程 os id。**通常不用传**——自动取「泵消息最多」的线程为主 UI 线程。多 UI 线程想指定某条时才传。",
        "en": "Target UI-thread os id. Usually NOT needed — the thread that pumps the most is auto-picked. Pass only to override on multi-UI-thread apps."
      },
      {
        "name": "symbols",
        "type": "string",
        "enum": ["cached", "off", "full"],
        "zh": "符号模式：cached（默认，只用本地符号缓存、不连 msdl——托管帧靠 rundown 不受影响，区分空闲/卡顿要的 user32/win32u 已缓存）；off（不解 native，最快，仍出托管 HttpGet 名）；full（连 msdl 补内核/native，本机 msdl 极慢、可能超时，慎用）。",
        "en": "Symbol mode: cached (default — local cache only, no msdl; managed frames come from rundown regardless, and the user32/win32u needed to split idle-vs-freeze are cached); off (no native resolve, fastest, still gets managed HttpGet names); full (hit msdl for kernel/native — msdl is very slow on this box and may time out, use sparingly)."
      },
      {
        "name": "top",
        "type": "number",
        "zh": "最多列出几段冻结（默认 15）。",
        "en": "Max number of freeze spans to list (default 15)."
      },
      {
        "name": "keepEtl",
        "type": "boolean",
        "zh": "false = 分析完删掉 etl.zip 证据（默认 true=保留，便于复查/换符号模式重跑）。",
        "en": "false = delete the etl.zip evidence after analysis (default true = keep, for re-inspection / re-running with a different symbol mode)."
      }
    ]
  },
  "perf_clean": {
    "name": "perf_clean",
    "descZh": "清理 perf 证据中的 .dmp/.etl。默认 dry-run 返回清单、文件身份绑定的 planId；confirm=true 必须带匹配 planId，变更后重新预览。只检查根目录及一层已知运行目录；允许配置根 junction，拒绝子级链接与真实路径越界。采集或未知会话状态保留 ETL，删除前重验身份。Triggers: 清理证据 / 删 dump / 删 etl.",
    "descEn": "Preview .dmp/.etl cleanup under the configured evidence root and one level of recognized run directories. Confirm only with confirm=true and the matching dry-run planId; changed identities require a new preview. A configured root junction is allowed; nested links and realpath escapes are refused. Active or unknown capture state preserves ETL. File and root identities are rechecked before deletion; directories are never deleted.",
    "params": [
      { "name": "planId", "type": "string", "zh": "dry-run 返回的计划 ID；confirm=true 必填，文件发生变化时重新预览。", "en": "Plan ID from dry-run; required with confirm=true. Preview again if file identities changed." },
      {
        "name": "confirm",
        "type": "boolean",
        "zh": "**必须显式传 true 才会真的删**。不传（或 false）= 只列出将要删除的文件与总字节数（dry-run）。删除不可恢复。",
        "en": "REQUIRED true to actually delete. Omit/false = list only (dry run). Deletion is not recoverable"
      },
      {
        "name": "what",
        "type": "string",
        "enum": [
          "dumps",
          "etls",
          "all"
        ],
        "zh": "删哪一类：dumps=只删 .dmp；etls=只删 .etl；all=两者（默认）",
        "en": "Which files: dumps = .dmp only, etls = .etl only, all = both (default)"
      },
      {
        "name": "keepDays",
        "type": "number",
        "zh": "只删**修改时间早于** N 天的文件（默认不限 ⇒ 命中全部）。想让最近一次排查的证据留着就传它。",
        "en": "Only delete files older than N days (default: no age filter)"
      }
    ]
  },
  "capture_append": {
    "name": "capture_append",
    "descZh": "Append captured API-call records to the dsh-api-visualizer store (local records.jsonl); they appear live in the GUI 「接口捕获」 panel. Use after capturing interfaces from the client process (e.g. ETW trace, proxy log, client log parsing). Triggers: 抓接口 / 接口可视化 / 上报接口记录 / record captured APIs.",
    "descEn": "Import API-call records into the local capture store and GUI. This entry marks records imported even if a caller supplies observed; imports do not constitute independent runtime verification.",
    "params": [
      {
        "name": "runId",
        "type": "string",
        "zh": "可选：给这一批**所有**缺 runId 的记录补上同一个 runId（证据链绑定）。已有 runId 的记录不受影响。",
        "en": "Attach this run id to every appended record (evidence-pack spine)"
      }
    ]
  },
  "capture_query": {
    "name": "capture_query",
    "descZh": "Query records stored by the dsh-api-visualizer capture panel (local records store). Returns method/url/status/duration plus caller attribution (which view-model/API fired each request). Use to analyze captured client traffic: slow calls, errors, a specific host, or requests fired by one view-model. **注意新鲜度**：返回里带 freshness（最新记录年龄 + 捕获引擎是否在跑）——引擎未启动时你看到的是**历史数据**，不是当前状态。**要抓「现在正在发生」的流量：先调 api_capture_start**（它会在日志不存在时当场告诉你\"读不到任何数据\"，而不是让你以为在抓）。**空结果有两种成因**：① 真的没有；② 记录**缺**被过滤的那个字段（durationMs/bytesRes/status 都是可选的）。后者会被计入返回里的 `excludedNoField`（去掉过滤条件再查一次，两次条数之差就是它们的数量）—— 别把空结果直接读成\"没有慢接口/没有重复请求\"。**自定义过滤器**（对标 Fiddler 的过滤器面板）：filter=面板「过滤器」里保存的预设（名称或 id），conditions=直接写条件 JSON（字段 / 运算符见 conditions 参数，例如按进程名只看客户端自己发的请求）；两者与其它参数都是「并且」。返回里的 filterApplied 逐个列出实际生效的过滤器（名称 + 一句人话描述）；filter 的名称不存在时报错并列出现有的过滤器名称。Triggers: 查询接口记录 / 分析捕获 / 哪些接口慢 / 接口报错分析 / 自定义过滤器 / 按进程过滤 / query captured APIs.",
    "descEn": "Query the local API-capture store (the same day-shard JSONL the dsh-api-visualizer capture panel writes): method/url/status/duration plus caller attribution (which view-model/API fired each request). Use to analyze captured client traffic: slow calls, errors, one host, or requests fired by one view-model. ALWAYS read the accompanying honesty fields: `freshness` (captureRunning / newestAgeMs / engineNote) tells you whether the capture engine is live or you are looking at HISTORICAL data, and `callerAttribution` tells you whether caller data exists AT ALL - when it is unavailable the reason is stated there (today the client-side producer does not exist, so \"no caller\" must NOT be read as \"no caller happened\"). Both are also summarized in `freshnessNote` / `callerAttributionNote`. CUSTOM FILTERS (Fiddler-style): filter = a preset saved in the panel's 过滤器 (Filters) dialog, by name or id; conditions = an inline condition JSON (fields / ops documented on that parameter, e.g. keep only requests sent by the client process); both are AND-ed with every other parameter. The result's filterApplied lists every filter actually applied (name + one plain-language line); an unknown filter name is an error that lists the saved names.",
    "params": [
      { "name": "cursor", "type": "string", "zh": "上一页返回的 nextCursor；绑定筛选条件，新增记录不会使后续页重复。", "en": "Opaque nextCursor from the previous page, bound to the same filters; use instead of offset for stable pagination." },
      { "name": "fresh", "type": "boolean", "zh": "true 等待宿主最新状态；默认立即返回本地记录及带年龄的状态缓存。", "en": "Wait for a fresh host status; default returns local records with an aged status snapshot." },
      {
        "name": "limit",
        "type": "integer",
        "minimum": 1,
        "maximum": 500,
        "zh": "Max records to return (default 50, max 500).",
        "en": "Max records (default 50, max 500)"
      },
      {
        "name": "offset",
        "type": "integer",
        "minimum": 0,
        "zh": "Skip the newest N matching records (default 0).",
        "en": ""
      },
      {
        "name": "q",
        "type": "string",
        "zh": "Substring match against url/note.",
        "en": "Substring match against url/note"
      },
      { "name": "filter", "type": "string", "zh": "已保存的过滤器（面板「过滤器」对话框里保存的预设，如「全部客户端接口」）的名称或 id：依次按 id、名称、不区分大小写的名称查找。与 conditions、以及本工具其它过滤参数（q / host / status …）都是「并且」。名称不存在时报 FILTER_NOT_FOUND，并列出现有过滤器的名称。", "en": "Name or id of a saved filter (a preset saved in the capture panel's 过滤器 / Filters dialog); looked up by id, then exact name, then case-insensitive name. AND-ed with conditions and with every other filter parameter (q / host / status ...). An unknown name fails with FILTER_NOT_FOUND and lists the saved filter names." },
      { "name": "conditions", "type": "string", "zh": "自定义条件（Fiddler 式过滤器）的 JSON 字符串：{\"mode\":\"all\",\"conditions\":[{\"field\":\"process\",\"op\":\"regex\",\"value\":\"<客户端进程名>|CefSharp\"}]}（= 进程名匹配正则「<客户端进程名>|CefSharp」，进程名不带 .exe）；也可以是这种对象的数组（每个都要满足）。与 filter、其它过滤参数都是「并且」。mode：all=全部条件都满足（默认）/ any=满足任一条件。每个条件：field、op、value，可选 enabled（false=忽略这条）、caseSensitive（true=区分大小写，默认不区分）、header（只用于 reqHeader / resHeader：头名称；不写=所有头按「名称: 值」逐行比较）。field（文本）：url / host / path / query（查询串，不带 ?）/ method / process / channel（realtime / intercept / local-proxy / import / agent）/ contentType / reqHeader / resHeader / reqBody / resBody / note / caller / tag；field（数字）：status / durationMs / bytesRes / bytesReq / pid。process 是发出请求的进程：经本地代理 / 透明拦截的记录按连接归属到进程，实时日志的记录就是配置的客户端进程（DSH_UI_PROC_NAME）。op（文本）：contains / notContains / equals / notEquals / startsWith / endsWith / regex / notRegex（正则不加 u 标志，.NET / Fiddler 的写法可以直接贴）；op（数字字段）：eq / ne / gt / gte / lt / lte（记录缺这个值时条件不成立；文本 op 也能用在数字字段上，按文本比）；exists / notExists=有值 / 为空（不用写 value）。缺失的文本字段按空串算（notContains / notEquals / notRegex 成立）。上限：50 个条件；value ≤ 2000 字；正则 ≤ 1000 字。", "en": "Custom conditions (a Fiddler-style filter) as a JSON string: {\"mode\":\"all\",\"conditions\":[{\"field\":\"process\",\"op\":\"regex\",\"value\":\"<client process>|CefSharp\"}]} (= the process matches the regex <client process>|CefSharp; process names carry no .exe), or an array of such objects (every one must match). AND-ed with filter and with every other parameter. mode: all = every condition (default), any = at least one. Each condition: field, op, value; optional enabled (false = ignored), caseSensitive (default false), header (reqHeader / resHeader only: the header name; omitted = all headers as \"Name: value\" lines). Text fields: url, host, path, query (without ?), method, process, channel (realtime | intercept | local-proxy | import | agent), contentType, reqHeader, resHeader, reqBody, resBody, note, caller, tag. Number fields: status, durationMs, bytesRes, bytesReq, pid. process = the process that sent the request: attributed per connection for local-proxy / intercept records, the configured client process (DSH_UI_PROC_NAME) for realtime records. Text ops: contains, notContains, equals, notEquals, startsWith, endsWith, regex, notRegex (no u flag, .NET / Fiddler patterns work). Number ops: eq, ne, gt, gte, lt, lte (false when the record lacks the value; text ops also work on number fields, compared as text). exists / notExists need no value. A missing text field counts as empty (notContains / notEquals / notRegex are true). Limits: 50 conditions, value ≤ 2000 chars, regex ≤ 1000 chars." },
      {
        "name": "method",
        "type": "string",
        "zh": "HTTP method filter (GET/POST/...).",
        "en": "HTTP method filter (GET/POST/...)"
      },
      {
        "name": "source",
        "type": "string",
        "zh": "Capture source: realtime / proxy / agent / etw.",
        "en": "Capture source: realtime / proxy / agent / etw"
      },
      {
        "name": "status",
        "type": "string",
        "zh": "Status filter: exact code or 2xx/3xx/4xx/5xx.",
        "en": "Exact code or 2xx/3xx/4xx/5xx"
      },
      {
        "name": "host",
        "type": "string",
        "zh": "Hostname filter (comma-separated list).",
        "en": "Comma-separated hostnames"
      },
      {
        "name": "minDurationMs",
        "type": "number",
        "zh": "Only records at least this slow (ms).",
        "en": "Only records at least this slow (ms)"
      },
      {
        "name": "minBytes",
        "type": "number",
        "zh": "Min response bytes.",
        "en": ""
      },
      {
        "name": "maxBytes",
        "type": "number",
        "zh": "Max response bytes.",
        "en": ""
      },
      {
        "name": "fromTs",
        "type": "number",
        "zh": "Earliest record timestamp (epoch ms).",
        "en": "Earliest record ts (epoch ms)"
      },
      {
        "name": "toTs",
        "type": "number",
        "zh": "Latest record timestamp (epoch ms).",
        "en": ""
      },
      {
        "name": "sessionId",
        "type": "string",
        "zh": "Session key filter.",
        "en": ""
      },
      {
        "name": "traceId",
        "type": "string",
        "zh": "Distributed trace id filter.",
        "en": ""
      },
      {
        "name": "runId",
        "type": "string",
        "zh": "Evidence-pack run id filter（与 api_capture_append 的 runId 配套：查\"这一次 run 的流量\"）。注意：实时/代理捕获的真实流量默认没有 runId，只有显式绑过或被 append 注入过 runId 的记录才有。",
        "en": "Filter by the run id carried on records (evidence-pack spine)"
      },
      {
        "name": "errors",
        "type": "boolean",
        "zh": "Only HTTP 4xx/5xx records.",
        "en": "Only HTTP 4xx/5xx records"
      },
      {
        "name": "noNoise",
        "type": "boolean",
        "zh": "Hide static-resource/heartbeat noise. ⚠ 找\"重复请求/定时器风暴\"时**别开**它 —— 心跳/轮询正是你要看的那类请求，开了等于把证据滤掉。",
        "en": "Hide static-resource/heartbeat noise"
      },
      {
        "name": "bodyQ",
        "type": "string",
        "zh": "Substring match inside request/response bodies/headers.",
        "en": "Substring inside request/response bodies/headers"
      },
      {
        "name": "caller",
        "type": "string",
        "zh": "Match caller attribution (viewModel / apiMethod / stack frame substring).",
        "en": "Caller attribution substring (viewModel / apiMethod / stack frame)"
      },
      {
        "name": "includeBody",
        "type": "boolean",
        "zh": "Include request/response bodies (off by default to keep output small). ⚠ **body 与请求头里常常带真实 token / Cookie / 身份信息** —— 打开它意味着这些明文进入你的上下文（以及后续的报告/截图）；只在确实需要看报文时打开。",
        "en": "Include bodies (off by default). WARNING: bodies and headers routinely carry real tokens / cookies / identity data — enabling this pulls that plaintext into your context (and into anything you write afterwards)."
      }
    ]
  },
  "capture_start": {
    "name": "capture_start",
    "descZh": "启动**实时捕获**（等于面板上那个「开始实时捕获」按钮）：tail 客户端的 System.Net 跟踪日志并实时入库。**要在\"现在正在发生的流量\"上做分析，必须先起它**（否则 api_capture_query 看到的只是历史数据）。⚠ 两个前提会**当场**告诉你而不是让你以为在抓：① 跟踪日志不存在（多半是客户端没重启过、system.diagnostics 没生效）⇒ 返回里带 `warnings` 明说\"读不到任何数据\"；② 调用方归因旁路日志不存在 ⇒ 明说\"归因不可用\"，看到 caller 为空时不要读成\"没有调用方\"。③ **跟踪日志不会在运行中自动轮转，且默认落在 %TEMP%（C 盘）**（R1-02/F-056）⇒ 每次 start 都会回一条 `warnings` 说明当前大小与该怎么做（要清走 POST /capture/rotate）。Triggers: 开始实时捕获 / 起捕获 / 抓当前流量 / start capture.",
    "descEn": "Start LIVE capture (the same thing the panel's \"开始实时捕获\" button does): tail the client's System.Net trace log and ingest records into the store. Use the capture_start tool (do NOT hand-roll a POST) before analysing \"traffic happening right now\" - otherwise capture_query only sees historical data. One shared process owns the engine: DSH_CAPTURE_BACKEND=standalone automatically starts the bundled local companion without DeepSeek Harness; otherwise the existing DSH host is used. The result carries `warnings` when the trace log does not exist (capture would read nothing) or when the caller-attribution side log is missing (caller will then be empty - that does NOT mean \"no caller happened\").",
    "params": [
      {
        "name": "logPath",
        "type": "string",
        "zh": "可选：改用这个跟踪日志路径（**捕获运行中改路径会被拒绝**并给出下一步）。默认 %TEMP%\\uiprobe-net-trace.log（**在 C 盘**，且运行中不会自动轮转）。",
        "en": "Optional: switch to this trace-log path (REJECTED while capture is running, with the next step)."
      },
      {
        "name": "replay",
        "type": "boolean",
        "zh": "true = 从头重放整个日志（用于把历史日志灌进库）；默认 false = 只 tail 新增内容。",
        "en": "true = re-read the whole log from the start (to backfill history); default false = only new lines"
      }
    ]
  },
  "capture_status": {
    "name": "capture_status",
    "descZh": "查实时捕获引擎的**当前状态**（只读）：在不在跑、跟踪日志在不在/多大、本次已解析多少条、以及**调用方归因旁路日志在不在**（它不在时 caller 必然为空，但那**不等于**\"没有调用方\"）。拿不准\"现在到底能不能抓到东西\"就先查它。**重复写入自检**：返回里的 `integrity` 比较\"引擎自己数到的条数\"与\"库里同一时间段的条数\" —— 比值 ≥1.5 说明**面板里的调用次数被放大了**（\"重复请求/定时器风暴\"这类结论在修好前不能按现有倍数下）。宿主是旧版本（拿不到同区间基准）时可传 `sampleSeconds`（如 90）：本工具在**同一窗口**里采两次再比。Triggers: 捕获状态 / 抓包在跑吗 / capture status.",
    "descEn": "Read the live-capture engine state (read-only): running?, trace log present and how big, how many records parsed this session, and whether the caller-attribution side log exists (when it does not, caller is empty - that does NOT mean no caller happened). Ask this first when unsure whether capture can actually see anything right now. DOUBLE-WRITE SELF-CHECK: the returned `integrity` compares what the engine says it emitted against how many realtime rows the store gained - a ratio >= 1.5 means every call count you read in the panel is inflated (do NOT draw \"repeated request / timer storm\" conclusions from those numbers until it is fixed). Against an older host that cannot supply a same-interval basis, pass sampleSeconds (e.g. 90) to sample twice in the SAME window; it blocks for that long.",
    "params": [
      {
        "name": "sampleSeconds",
        "type": "number",
        "zh": "可选：>0 时在同一窗口里采两次（间隔这么多秒）再算比值 —— 用于旧宿主下判定重复写入；会阻塞这么久（5~600 秒）。",
        "en": "When > 0, sample twice this many seconds apart in the SAME window and compare the deltas (needed against an older host). Blocks for that long (max 600)."
      }
    ]
  },
  "capture_stop": {
    "name": "capture_stop",
    "descZh": "停止实时捕获（等于面板上的「停止」）。停止后 `api_capture_query` 看到的又变成历史数据 —— 这一点会在返回的 summary 里写明。Triggers: 停止捕获 / 停实时抓包 / stop capture.",
    "descEn": "Stop LIVE capture (the panel's stop button). After this, capture_query sees historical data again - the summary says so explicitly.",
    "params": []
  },
  "capture_rules": {
    "name": "capture_rules",
    "descZh": "管理接口捕获的 **AutoResponder 规则**（Fiddler 式 mock / 延时 / 超时 / 改写），对「本地代理」与「透明拦截」进来的流量即时生效。最常用的是 action=mock：给一个接口 URL（查询串忽略）+ 预设，就能让客户端拿到 空对象 `{}` / 空数组 `[]` / 保留外壳清空所有数组（`empty-lists`，基于该接口最近一次真实响应）/ 原响应（`original`）/ HTTP 500 / 404 / 延迟 N 毫秒后正常返回（`slow`）/ 挂起不回包直到客户端自己超时（`timeout`，默认挂 120 秒）/ 立即断开（`reset`）/ 自定义响应体（`body`）。同一接口再次 mock 会**替换**上一条一键规则。复杂规则（Map Local 本地文件、Map Remote 换环境、改写真实响应 `set data.list = []`）用 action=add + ruleJson，**必须是嵌套结构**（见 ruleJson 参数：url/type/body 写在顶层、或没写 URL/域名/方法又没声明 matchAll 的规则会被拒）。list 只回每条规则的摘要（响应体只给字节数和前 160 字预览）；要看一条规则的完整内容用 action=get id=…。**规则的搬迁**：action=export 把整张规则表写成一份 .json（默认落在捕获库目录的 exports/ 下），action=import 从这份文件（或直接给的 ruleJson 内容）导入 —— mode=merge 把导入的规则加在最前、完全相同的跳过，mode=replace 用导入的规则替换整张表；导入是**全有或全无**，回条数、告警与每条规则的 id，不回规则正文。⚠ 只有流量经过本插件时才生效：mock 返回里的 `reach` 会说清这个 URL 现在能不能被命中（域名在不在透明拦截名单里、拦截是不是在排空）；强制直连的客户端要先 `api_capture_intercept start`。典型闭环：mock → 让客户端刷新该页面 → `ui_observe shot` 截图看渲染 → `api_capture_rules remove` 还原。Triggers: mock 接口 / 返回空数据 / 模拟接口报错 / 模拟超时 / 接口延时 / 改接口返回值 / AutoResponder / 导出规则 / 导入规则.",
    "descEn": "Manage the capture panel's AutoResponder rules (Fiddler-style mock / latency / timeout / rewrite); they apply immediately to traffic entering through the local proxy or transparent interception. Most common: action=mock with an API url (query ignored) + preset: empty-object `{}`, empty-array `[]`, empty-lists (keep the wrapper, empty every array, based on the latest real response), original (the latest real response), error-500, not-found, slow (delay N ms then return the real response), timeout (hold without responding until the client's own timeout fires; 120 s by default), reset (drop the connection), body (custom). Mocking the same API again REPLACES the previous quick rule. Complex rules (Map Local file, Map Remote to another environment, rewrite the real response with `set data.list = []`) via action=add + ruleJson in the NESTED shape (see ruleJson: top-level url/type/body keys, or a rule with no url/host/method and no explicit matchAll, are rejected). list returns compact rule summaries (body size + a 160-char preview); action=get id=... returns one full rule. MOVING RULES BETWEEN MACHINES: action=export writes the whole rule set as one .json file (default: exports/ under the capture store), action=import reads such a file (or ruleJson holding its content) - mode=merge inserts the imported rules at the TOP and skips ones identical to an existing rule, mode=replace makes the imported list the whole rule set; import is all-or-nothing and returns counts, warnings and the imported rule ids, never the rule bodies. Rules only apply to traffic that passes through this plugin: the mock result's `reach` says whether the URL can be hit right now (is its host in the interception list, is interception draining); a client that forces direct connections needs capture_intercept start first. Typical loop: mock → refresh that page in the client → screenshot (ui_observe shot) → capture_rules remove.",
    "params": [
      { "name": "action", "type": "string", "enum": ["list", "get", "export", "import", "mock", "add", "remove", "enable", "disable", "clear"], "required": true, "zh": "list=列出规则（摘要：响应体只给字节数和前 160 字预览）；get=按 id 看一条规则的完整内容（响应体最多回 20000 字符）；export=把整张规则表导出成一份 .json（可给 path / overwrite）；import=从这份文件（path）或直接给的 ruleJson 导入（mode=merge 加在最前、完全相同的跳过；replace 替换整张表）；mock=一键规则（url+preset）；add=按 ruleJson 加一条（放最前、先匹配先生效）；remove/enable/disable=按 id；clear=清空全部规则。", "en": "list (compact summaries) | get (one full rule by id; body capped at 20000 chars) | export (whole rule set to one .json; path / overwrite) | import (from that file via path, or from ruleJson; mode=merge inserts first and skips identical rules, replace swaps the whole set) | mock (url+preset) | add (ruleJson; inserted first) | remove/enable/disable (id) | clear (all rules)." },
      { "name": "path", "type": "string", "zh": "action=export / import：规则文件的绝对路径（.json，**宿主所在机器**上）。export 不给 path 时导出到捕获库目录下的 exports/rules-<时间戳>.json；import 给了 path 就读那个文件（也可以不写 path、把文件内容放进 ruleJson；两者只能给一个）。", "en": "action=export / import: absolute path of the rules file (.json, on the HOST machine). export without path writes exports/rules-<timestamp>.json under the capture store; import with path reads that file (or omit path and put the file content in ruleJson; give only one of the two)." },
      { "name": "mode", "type": "string", "enum": ["merge", "replace"], "zh": "action=import：merge（默认）=把导入的规则加在最前（先匹配先生效），与现有规则完全相同的跳过；replace=用导入的规则替换整张表（原有规则全部清空）。", "en": "action=import: merge (default) = insert the imported rules at the top (first match wins) and skip ones identical to an existing rule; replace = the imported list becomes the whole rule set (everything else is cleared)." },
      { "name": "overwrite", "type": "boolean", "zh": "action=export：目标文件已存在时是否覆盖。默认 false —— 已存在会报错、不覆盖。", "en": "action=export: overwrite an existing target file. Default false - an existing file is refused, nothing is overwritten." },
      { "name": "url", "type": "string", "zh": "action=mock：接口完整地址（https://host/path，查询串忽略，按路径匹配）。", "en": "action=mock: full API URL (https://host/path); query string ignored, matched by path." },
      { "name": "method", "type": "string", "zh": "action=mock：只匹配这个 HTTP 方法（省略=任意方法）。", "en": "action=mock: only match this HTTP method (omit = any)." },
      { "name": "preset", "type": "string", "enum": ["empty-object", "empty-array", "empty-lists", "original", "error-500", "not-found", "slow", "timeout", "reset", "body"], "zh": "action=mock 的预设：empty-object={} / empty-array=[] / empty-lists=保留外壳清空数组 / original=原响应 / error-500 / not-found / slow=延迟后正常返回 / timeout=挂起直到客户端超时（默认 120 秒）/ reset=立即断开 / body=自定义响应体。", "en": "Preset for action=mock (see description)." },
      { "name": "body", "type": "string", "zh": "preset=body 时的响应体（也可覆盖 original 的正文）。", "en": "Response body for preset=body (also overrides preset=original)." },
      { "name": "status", "type": "integer", "minimum": 100, "maximum": 599, "zh": "mock 响应状态码（默认按预设）。", "en": "Mock status code (default from preset)." },
      { "name": "latencyMs", "type": "integer", "minimum": 0, "maximum": 600000, "zh": "slow/timeout 的时长（毫秒；slow 默认 3000，timeout 默认 120000）；mock 类预设给了它就是「延迟这么久再回 mock 数据」。", "en": "Duration for slow/timeout in ms (defaults 3000 / 120000); for mock presets it delays the mocked response." },
      { "name": "ruleJson", "type": "string", "zh": "action=add：一条规则的 JSON，**必须是嵌套结构**：{\"name\":\"空列表\",\"match\":{\"url\":\"/api/list\",\"urlType\":\"path\",\"method\":\"GET\",\"host\":\"api.example.com\"},\"action\":{\"type\":\"mock\",\"status\":200,\"body\":\"[]\"}}（url/method/host/type/body/status/file/target/script 写在顶层会被拒）。action.type 必填：mock（status / body / headers / charset）/ map-local（file=本地文件绝对路径）/ map-remote（target=换到的地址）/ rewrite（script）/ delay / hang（挂起 latencyMs 毫秒）/ block（断开连接）/ rewrite-status（status）。除 delay 外，match 里至少要写 url / host / method 之一；确实要匹配**全部**请求就显式写 \"matchAll\":true。urlType：path=接口路径（忽略查询串；写完整 URL 比源站+路径，只写 /path 时任意域名都算）/ contains=子串（默认）/ glob=通配 * / regex=正则。延时字段写在 action 里：latencyMs=请求延迟（转发前 / 本地回包前等待；hang 时=挂起时长）/ responseDelayMs=回包延迟（拿到响应后再等）/ jitterMs=抖动 ± / throttleKbps=下行限速 KB/s。rewrite 的 script 一行一条指令（# 开头为注释）：set data.list = []（值按 JSON 解析）/ del data.banner / replace 旧 => 新（**纯字面量**，斜杠也按字面、不当正则）/ regex /\\d+/g => 0（正则替换）/ status 500 / header X-Mock: 1（header -Name 删响应头）/ req.header Name: v / req.query k = v（req.query -k 删参数）/ req.set / req.del / req.replace / req.regex（对请求体做同样的事）。action=import 时这个参数放**整份规则文件的内容**（{\"format\":\"dsh-api-visualizer/rules\",…,\"rules\":[…]} 或规则数组），取代 path。", "en": "action=add: one rule as JSON in the NESTED shape {\"name\":\"empty list\",\"match\":{\"url\":\"/api/list\",\"urlType\":\"path\",\"method\":\"GET\",\"host\":\"api.example.com\"},\"action\":{\"type\":\"mock\",\"status\":200,\"body\":\"[]\"}} (url/method/host/type/body/status/file/target/script at the top level are rejected). action.type is required: mock (status / body / headers / charset), map-local (file = absolute local path), map-remote (target), rewrite (script), delay, hang (hold for latencyMs), block (drop the connection), rewrite-status (status). Except for delay, match needs at least one of url / host / method; to match EVERY request set \"matchAll\":true explicitly. urlType: path = API path ignoring the query (a full URL compares origin + path, a bare /path matches on any host), contains = substring (default), glob = * wildcards, regex. Latency fields go inside action: latencyMs = request delay (before forwarding / before a local response; the hold time for hang), responseDelayMs = delay after the upstream answered, jitterMs = ± jitter, throttleKbps = download limit in KB/s. rewrite script, one command per line (# = comment): set data.list = [] (value parsed as JSON) | del data.banner | replace old => new (always LITERAL; slashes are not a regex) | regex /\\d+/g => 0 (regex replace) | status 500 | header X-Mock: 1 (header -Name removes) | req.header Name: v | req.query k = v (req.query -k removes) | req.set / req.del / req.replace / req.regex (same on the request body). For action=import this parameter carries the WHOLE rules-file content ({\"format\":\"dsh-api-visualizer/rules\",…,\"rules\":[…]}, or an array of rules) instead of path." },
      { "name": "id", "type": "string", "zh": "action=get/remove/enable/disable：规则 id（从 list 拿；import 的返回里也有导入规则的 id）。", "en": "Rule id for get/remove/enable/disable (from list; an import result also lists the imported rule ids)." }
    ]
  },
  "capture_intercept": {
    "name": "capture_intercept",
    "descZh": "**透明拦截**（Fiddler「反向代理 + HOSTS」模式）：客户端在代码里强制直连、不走任何代理时，本地代理收不到它的请求、mock 规则也打不到。start 会把给定域名在系统 hosts 里指向本机回环地址（默认 127.77.0.1），由本插件在那里解密转发到真实 IP（启用前解析，不会连回自己）——**不改客户端代码、不装驱动**。之后 api_capture_rules / 断点 / 延时 / 弱网对这些域名全部生效，记录 source=proxy、process=intercept。⚠ 会修改系统 hosts（宿主已提权直接写，否则弹 UAC）；同时注册一个 SYSTEM 安全网计划任务：重启电脑时、或探测到本插件的监听已不在时，自动删掉 hosts 段落。探测会**核对身份**（TLS 端口看证书是不是本插件根证书签发的，HTTP 端口看本插件专用的响应头），别的程序占着同一个端口不会被当成本插件；安全网注册不上（或注册后查不到）时 start 直接失败并撤回 hosts 改动。hosts 里同一域名已有别的条目时该域名会被拒（Windows 只认第一条，本插件的段落会失效）。hosts 对域名的**所有端口**生效：该域名上的非 HTTP 端口（TCP 长连接、行情推送）写 tcp://host:port 原样透传（不解密、不套规则；一个 tcp 端口只能对应一个域名），否则会连不上；名单里至少要有一个 http/https 端口。stop 先还原 hosts，再排空约 150 秒后关监听（期间客户端已有连接照常透传、不套规则）。启用后**重启客户端**立即生效（否则等它的连接池/DNS 缓存自然轮换，约 2 分钟）。严格校验证书的请求需要先把根证书装进信任区（status 里 caTrusted 会说）。连真实服务器时会校验它的证书：默认校验不过也照常转发、只在 status 里给该域名记一条 upstreamTls 告警；strictUpstreamTls=true 时校验不过就拒绝转发（客户端收到 502）。status 每次都现查（根证书信任、安全网任务）。suggest 只把**客户端自己**（实时日志）访问过的域名拼成现成的 start 命令，其它进程的域名单独列出、不给命令。Triggers: 透明拦截 / 客户端不走代理 / 强制直连抓不到 / hosts 重定向 / 让 mock 对客户端生效.",
    "descEn": "Transparent interception (Fiddler's reverse-proxy + HOSTS mode) for clients that force direct connections and ignore every proxy setting. start points the given domains at a loopback address (default 127.77.0.1) in the system hosts file; this plugin terminates TLS there and forwards to the real IPs (resolved before the change, so no loop) — no client code changes, no driver. capture_rules / breakpoints / latency / netsim then apply to those domains (records: source=proxy, process=intercept). Modifies the system hosts file (directly if the host is elevated, otherwise via a UAC prompt) and registers a SYSTEM safety-net task that removes the hosts block on reboot or when this plugin's listener is gone. The liveness probe checks IDENTITY (TLS ports: the certificate must be issued by this plugin's root CA; HTTP ports: this plugin's marker response header), so another program on the same port does not keep the block alive; if the safety net cannot be registered (or verified afterwards), start fails and the hosts change is rolled back. A domain that already has another hosts entry is refused (Windows uses the first match, so our block would not take effect). The hosts entry affects EVERY port of a domain: list non-HTTP ports (raw TCP feeds) as tcp://host:port for byte-for-byte passthrough (no decryption, no rules; one tcp port maps to one domain), or they fail to connect; the list needs at least one http/https port. stop restores hosts first, then drains ~150 s before closing the listener (existing connections pass through without rules). Restart the client after start for an immediate switch. Requests that validate certificates strictly need the root CA trusted (status reports caTrusted). The real server's certificate is verified: by default a failure only adds a per-host upstreamTls warning to status and traffic is still forwarded; strictUpstreamTls=true refuses to forward instead (the client gets a 502). status always re-checks CA trust and the safety-net task. suggest builds a ready-to-run start command only from domains the client itself was captured calling (realtime log); domains seen from other processes are listed separately without a command.",
    "params": [
      { "name": "action", "type": "string", "enum": ["status", "suggest", "start", "stop"], "required": true, "zh": "status=当前状态（每次现查根证书信任与安全网任务）；suggest=候选域名；start=启用/更新名单（hosts 写**完整名单**，会替换旧名单）；stop=停用（还原 hosts）。", "en": "status (always re-checked) | suggest | start (the FULL list; replaces the previous one) | stop." },
      { "name": "hosts", "type": "string", "zh": "action=start：要拦截的域名，空格/逗号分隔。裸域名=443(https)+80(http)；非默认端口写 https://host:8443 或 http://host:8090（只写 host:port 时按 https 处理，80 端口除外）；⚠ hosts 对域名的所有端口生效，域名上还有非 HTTP 端口（TCP 长连接）时加 tcp://host:port 原样透传，否则会连不上。", "en": "action=start: domains to intercept, space/comma separated. Bare domain = 443(https)+80(http); other ports as https://host:8443 or http://host:8090 (a bare host:port is treated as https unless the port is 80). The hosts entry affects EVERY port of the domain: add tcp://host:port for non-HTTP ports (raw passthrough) or they will fail to connect." },
      { "name": "strictUpstreamTls", "type": "boolean", "zh": "action=start：真实服务器的证书校验不过（证书链或域名对不上）时怎么办：true=拒绝转发（客户端收到 502）；默认 false=照常转发，只在 status 里给该域名记 upstreamTls 告警（自签名证书的测试环境用默认）。", "en": "action=start: what to do when the real server's certificate fails verification (chain or hostname): true = refuse to forward (the client gets a 502); default false = forward anyway and record a per-host upstreamTls warning in status (keep the default for self-signed test servers)." },
      { "name": "graceSeconds", "type": "number", "minimum": 0, "maximum": 600, "zh": "action=stop：排空期秒数（默认 150；0=立即关监听，客户端已有连接会断）。", "en": "action=stop: drain period in seconds (default 150; 0 closes the listener immediately)." }
    ]
  },
  "capture_netsim": {
    "name": "capture_netsim",
    "descZh": "**全局接口延时 / 弱网**（对标 Fiddler「Rules → Performance → Simulate Modem Speeds」）：不用写规则，对经过本插件的全部（或按域名 / URL 过滤的）请求统一加 请求延迟 + 回包延迟 + 抖动 + 上下行限速。预设：modem（Fiddler 调制解调器：上行 300ms/KB、下行 150ms/KB）/ 2g / 3g / weak-4g / high-latency（2s±0.5s）/ slow-api（回包前等 3s）/ off。action 可以不写：给了任何设置字段（enabled / preset / 延迟 / 限速 / hosts / urlFilter / scope）就按 set，什么都没给就按 get；显式 action=get 又带了设置字段会报错，不会悄悄忽略。参数会保存，但**开关在宿主重启后一律回到关**（忘了关会让抓到的接口全变慢）。单个接口的延时用 api_capture_rules（preset=slow / timeout，或规则里的 latencyMs / responseDelayMs）。Triggers: 弱网 / 模拟慢网速 / 接口延时 / 全局延迟 / 限速 / simulate modem.",
    "descEn": "Global API latency / weak-network simulation (Fiddler's Simulate Modem Speeds): no rules needed — adds request delay + response delay + jitter + up/down bandwidth limits to all (or host/URL-filtered) traffic passing through this plugin. Presets: modem (Fiddler: up 300 ms/KB, down 150 ms/KB), 2g, 3g, weak-4g, high-latency (2 s ± 0.5 s), slow-api (3 s before responding), off. action may be omitted: it is set when any setting field (enabled / preset / delays / limits / hosts / urlFilter / scope) is given, otherwise get; an explicit get together with setting fields is an error, never silently ignored. Values persist, but the switch always resets to off when the host restarts. For one API use capture_rules (preset slow / timeout, or latencyMs / responseDelayMs in a rule).",
    "params": [
      { "name": "action", "type": "string", "enum": ["get", "set"], "zh": "get=查看当前设置与预设；set=修改。可以不写：给了任何设置字段就按 set，否则按 get。", "en": "get | set. Optional: inferred as set when any setting field is given, otherwise get." },
      { "name": "enabled", "type": "boolean", "zh": "开/关全局弱网。", "en": "Turn the global simulation on/off." },
      { "name": "preset", "type": "string", "enum": ["off", "modem", "2g", "3g", "weak-4g", "high-latency", "slow-api"], "zh": "套用预设（未显式给 enabled 时：off 以外的预设会顺带打开）。", "en": "Apply a preset (turns the simulation on unless preset=off or enabled is given)." },
      { "name": "requestDelayMs", "type": "number", "minimum": 0, "maximum": 600000, "zh": "请求延迟：转发前等待（ms）。", "en": "Request delay before forwarding (ms)." },
      { "name": "responseDelayMs", "type": "number", "minimum": 0, "maximum": 600000, "zh": "回包延迟：拿到响应后再等（ms）。", "en": "Response delay after the upstream answered (ms)." },
      { "name": "jitterMs", "type": "number", "minimum": 0, "maximum": 600000, "zh": "抖动：请求延迟 ± 这么多（ms）。", "en": "Jitter applied to the request delay (± ms)." },
      { "name": "downKbps", "type": "number", "minimum": 0, "zh": "下行限速 KB/s（0=不限）。", "en": "Download limit KB/s (0 = unlimited)." },
      { "name": "upKbps", "type": "number", "minimum": 0, "zh": "上行限速 KB/s（0=不限）。", "en": "Upload limit KB/s (0 = unlimited)." },
      { "name": "hosts", "type": "string", "zh": "只对这些域名生效（空格/逗号分隔，支持 *.example.com；空=全部）。", "en": "Only these hosts (space/comma separated, *.example.com allowed; empty = all)." },
      { "name": "urlFilter", "type": "string", "zh": "只对 URL 包含该子串的请求生效（空=全部）。", "en": "Only URLs containing this substring (empty = all)." },
      { "name": "scope", "type": "string", "enum": ["all", "intercept", "proxy"], "zh": "作用范围：all / 只透明拦截 / 只本地代理。", "en": "Scope: all | intercept only | proxy only." }
    ]
  },
  "toolchain_status": {
    "name": "toolchain_status",
    "descZh": "**先跑这个**：一次问清「现在到底能不能拿到代码级证据」，以及每个前置条件缺什么、下一步怎么补。检查项：目标客户端是否在跑（pid）/ 源码根（`DSH_HANG_SRC_ROOT`、`DSH_PERF_SRC_ROOT` —— 决定能不能给到 `文件:行号`）/ dump 三件套（procdump + DumpStack + DAC —— 决定\"卡死能不能拿到线程栈\"）/ 符号路径 / **管理员权限**（ETW 采样前提）/ 证据目录。每个值都带**来源**（进程环境 / 用户级注册表 / 未配置）—— 所以\"配了但没继承\"与\"没配过\"是**两句话**，不会混为一谈；检查不到的项会**明说检查不到**，不假装通过。⚠ 典型用途：`hang_analyze` 只给了方法名、给不出行号时，先跑它看是不是源码根没配 —— **不要靠反复试错去猜**。Triggers: 环境自检 / 前置条件 / 为什么拿不到行号 / doctor / toolchain status.",
    "descEn": "**Run this first.** One call that answers \"can I actually get code-level evidence right now?\", and tells you what each missing precondition is and how to fix it. Checks: is the target client running (pid) / source roots (DSH_HANG_SRC_ROOT, DSH_PERF_SRC_ROOT — these decide whether you get `file:line`) / the dump trio (procdump + DumpStack + DAC — decides whether a hang yields a thread stack) / symbol path / **admin rights** (required for ETW sampling) / evidence dirs. Every value carries its **source** (process env / user registry / not configured), so \"configured but not inherited\" and \"never configured\" are two different statements; anything that cannot be checked says so instead of pretending to pass. Typical use: when hang_analyze gives you a method name but no line number, check here for a missing source root — do not guess by trial and error.",
    "params": [
      { "name": "fresh", "type": "boolean", "zh": "跳过两秒状态缓存，等待新诊断；返回 observedAt/ageMs/source。", "en": "Bypass the two-second diagnostic snapshot cache. Results include observedAt, ageMs and source." },
      {
        "name": "deep",
        "type": "boolean",
        "zh": "true 额外统计源码和证据目录。诊断在独立 worker 执行；缓存读取快，冷诊断需等待实际检查。",
        "en": "Include source/evidence counts. Diagnostics run in a separate worker; cached reads are fast, cold diagnostics still wait for actual checks."
      }
    ]
  },
  "http_request": {
    "name": "http_request",
    "descZh": "从宿主发 HTTP/HTTPS 请求，返回状态码、响应头、受限响应体和耗时。非2xx仍表示收到响应；ok:false表示未成功发起或被拒。重定向逐跳检查，返回 requestedUrl/finalUrl/redirected；UI 审批、撤销和急停复位写端点禁止通过此入口调用。写请求不自动重试。此限制不能替代同账号 shell 之外的独立授权边界。Triggers: 发请求 / 调接口 / 接口测试.",
    "descEn": "Send an HTTP/HTTPS request from the host and return status, headers, bounded body and duration. Non-2xx is a received response; ok:false means refusal or transport failure. Redirects are checked at every hop; inspect requestedUrl/finalUrl/redirected. UI approval, revoke and emergency-stop reset mutations are forbidden through this tool. Writes are never retried automatically. This tool guard is not an independent authorization boundary against same-account shell access.",
    "params": [
      {
        "name": "method",
        "type": "string",
        "mcpDefault": "GET",
        "zh": "HTTP method（省略时按 GET 发，与实现一致）, e.g. GET/POST/PUT/DELETE/PATCH.",
        "en": "HTTP method"
      },
      {
        "name": "url",
        "type": "string",
        "required": true,
        "zh": "Absolute request URL (http/https).",
        "en": "Absolute http(s) URL"
      },
      {
        "name": "body",
        "type": "string",
        "zh": "Request body (ignored for GET/HEAD). For JSON, set content-type and pass a JSON string.",
        "en": "Request body (ignored for GET/HEAD)"
      },
      {
        "name": "timeoutMs",
        "type": "number",
        "zh": "Timeout in ms (default 30000, max 120000).",
        "en": ""
      },
      {
        "name": "environment",
        "type": "string",
        "zh": "URL/请求头/请求体里的 {{变量}} 用哪个环境替换：省略 = 接口调试面板当前选中的环境；写环境名或 id；none = 不用环境（只用全局变量和 {{$guid}} 这类动态变量）。没有占位符时不读环境。",
        "en": "Which environment fills {{variables}} in the url/headers/body: omitted = the environment currently active in the API-debug panel; an environment name or id; none = no environment (globals and dynamic variables like {{$guid}} only). Unknown variables are sent as-is and listed in variables.unresolved."
      }
    ]
  },
  "http_collection": {
    "name": "http_collection",
    "descZh": "接口调试面板的集合 / 环境 / 集合运行器（与面板共用宿主侧 workspace.json）。action=list 列集合、文件夹、请求和环境；get 读一个已保存请求的完整模板、断言和提取；run 按顺序跑整个集合、一个文件夹或一个请求（可多轮迭代、用 CSV/JSON 数据驱动、失败即停），返回每个请求的断言通过/失败与提取到的变量，报告另存到 runs/；save 把请求存进集合（集合/文件夹不存在就新建，同名请求覆盖）并可附断言和提取；env 读环境变量，带 variables 时写入（environment=globals 表示全局变量，activate=true 设为当前环境）。只跑 HTTP(S)。outcome=pass 才表示全部通过；unchecked 是没有断言。Triggers: 跑一遍接口 / 回归接口 / 集合运行 / 环境变量 / 保存请求.",
    "descEn": "Collections, environments and the collection runner of the API-debug panel (shares the host-side workspace.json with the panel). action=list shows collections, folders, requests and environments; get returns one saved request (template, assertions, extractions); run executes a whole collection, one folder or one request in order (iterations, CSV/JSON data rows, stopOnFailure) and reports per-request assertion pass/fail plus extracted variables (full report saved under runs/); save stores a request into a collection (creates the collection/folder if missing, same-name request is overwritten) with optional asserts/extract; env reads an environment, writes when variables is given (environment=globals targets global variables, activate=true makes it the active environment). HTTP(S) only. Only outcome=pass means everything passed; unchecked means no assertions ran. Assertions: {source: status|json|header|body|duration, path, op, value}; extract: {var, source: json|header|body|status, path, scope: environment|collection|globals|runtime}.",
    "params": [
      { "name": "action", "type": "string", "enum": ["list", "get", "run", "save", "env"], "required": true, "zh": "list / get / run / save / env", "en": "list | get | run | save | env" },
      { "name": "collection", "type": "string", "zh": "集合名或 id（get / run / save 必填；list 时只列这个集合；save 时不存在就新建）", "en": "Collection name or id (required for get/run/save; list filters to it; save creates it when missing)" },
      { "name": "folder", "type": "string", "zh": "run：只跑这个文件夹（名字、路径「a/b」或 id）；save：存进这个文件夹路径（不存在就建）", "en": "run: only this folder (name, path a/b, or id); save: target folder path (created when missing)" },
      { "name": "request", "type": "string", "zh": "get：要读的请求；run：只跑这一个请求（名字、路径或 id）", "en": "get: the saved request to read; run: run just this request (name, path, or id)" },
      { "name": "environment", "type": "string", "zh": "run / env：环境名或 id；省略 = 当前环境；run 时 none = 不用环境；env 时 globals = 全局变量（写入时环境不存在会新建）", "en": "run/env: environment name or id; omitted = the active environment; run: none = no environment; env: globals = global variables (env creates the environment when writing to a missing one)" },
      { "name": "iterations", "type": "integer", "minimum": 1, "maximum": 100, "zh": "run：迭代轮数（默认 1；给了数据时默认等于数据行数）", "en": "run: number of iterations (default 1, or the number of data rows)" },
      { "name": "data", "type": "string", "zh": "run：数据驱动——CSV 文本（首行表头）或 JSON 对象数组；第 i 轮用第 i 行，列名就是 {{变量}} 名", "en": "run: data rows as CSV text (header row first) or a JSON array of objects; iteration i uses row i, column names become {{variables}}" },
      { "name": "delayMs", "type": "integer", "minimum": 0, "maximum": 60000, "zh": "run：相邻两个请求之间等多少毫秒（默认 0）", "en": "run: delay between requests in ms (default 0)" },
      { "name": "stopOnFailure", "type": "boolean", "zh": "run：遇到断言失败或请求出错就停（默认 false）", "en": "run: stop at the first failed assertion or transport error (default false)" },
      { "name": "timeoutMs", "type": "integer", "minimum": 1, "maximum": 120000, "zh": "run：每个请求的超时（默认 30000）", "en": "run: per-request timeout in ms (default 30000)" },
      { "name": "persistVariables", "type": "boolean", "zh": "run：提取到的变量是否写回环境/集合/全局（默认 true；false 只在本次运行内有效）", "en": "run: write extracted variables back to the workspace (default true; false keeps them for this run only)" },
      { "name": "name", "type": "string", "zh": "save：请求名（同一文件夹里同名就覆盖）", "en": "save: request name (overwrites a same-name request in that folder)" },
      { "name": "method", "type": "string", "zh": "save：HTTP 方法（默认 GET）", "en": "save: HTTP method (default GET)" },
      { "name": "url", "type": "string", "zh": "save：URL，可含 {{变量}}", "en": "save: URL, may contain {{variables}}" },
      { "name": "body", "type": "string", "zh": "save：请求体，可含 {{变量}}", "en": "save: request body, may contain {{variables}}" },
      { "name": "activate", "type": "boolean", "zh": "env：设为当前环境", "en": "env: make this the active environment" }
    ]
  },
  "ui_status": {
    "name": "ui_status",
    "descZh": "只报**进程与窗口的存在性**（是否运行/PID/窗口标题/位置大小）——**它不反映界面里有什么、也不反映是否卡死**；要看界面内容/焦点请用 ui_state 或 ui_observe(action=\"state\")。只读。未运行时用 ui_launch 拉起。Triggers: 客户端状态 / 客户端开着吗 / client status.",
    "descEn": "Report ONLY the existence/geometry of the target client process and main window (running? PID? title? bounds?) — read-only. It does NOT show what is on screen and does NOT tell whether the client is hung; for content/focus use ui_state or ui_observe(action=\"state\"). Configure the client via DSH_UI_PROC_NAME / DSH_UI_WINDOW_NAME / DSH_UI_CLIENT_EXE.",
    "params": [
      {
        "name": "procId",
        "type": "number",
        "zh": "指定进程 PID（多实例消歧；默认自动找）",
        "en": "Target process PID (disambiguate when several instances are running)"
      }
    ]
  },
  "ui_windows": {
    "name": "ui_windows",
    "descZh": "列出目标客户端进程的所有顶层窗口（类型/标题/handle/位置/是否离屏），**以及主窗口内部的嵌套窗口元素**（登录窗/许可协议/模态对话框常常是这种形态，它们不出现在顶层清单里却会遮住下面的控件）。只读。动态界面（登录、切页、弹窗）第一步先看这个，再决定在哪操作。Triggers: 有哪些窗口 / 登录窗口 / 弹窗在哪 / list windows.",
    "descEn": "List every top-level window of the target client process (type / title / handle / position / offscreen) **plus nested window elements inside the main window** (a login pane / licence dialog / modal is usually nested and does NOT show up as a top-level window). Read-only. Check this first when driving a dynamic UI, then decide where to act.",
    "params": [
      {
        "name": "procId",
        "type": "number",
        "zh": "指定进程 PID（多实例消歧；默认自动找）",
        "en": "Target process PID (disambiguate when several instances are running)"
      }
    ]
  },
  "ui_state": {
    "name": "ui_state",
    "descZh": "界面快照（只读，一步看清「现在是什么状态」）：当前主窗口名 + 当前焦点元素 + 交互型控件清单（按钮/输入框/页签/勾选/列表项，带 #序号、aid、enabled、真实输入值）。动态界面每做一步之后先看它，比反复 read 省上下文（read 会连文本一起返回几百行）。match 可按控件名正则过滤，max 限制条数（默认 40）。结果恒带 skipped=N：本次枚举里读不到状态而被跳过的元素数，>0 时附 warn 明说「清单不完整」。Triggers: 现在什么界面 / 界面状态 / 焦点在哪 / ui state.",
    "descEn": "UI snapshot (read-only, one step to see \"what is on screen right now\"): current main window + focused element + the interactive control list (buttons/edits/tabs/checkboxes/list items with #index, aid, enabled and the real input value). Prefer this over repeated read (which returns hundreds of text lines). match filters by control name regex; max caps the list (default 40).",
    "params": [
      {
        "name": "match",
        "type": "string",
        "zh": "按控件名正则过滤（如 登录|验证码）",
        "en": "Regex filter on control names (e.g. 登录|验证码)"
      },
      {
        "name": "max",
        "type": "number",
        "zh": "最多返回几条，默认 40",
        "en": "Max controls returned, default 40"
      },
      {
        "name": "procId",
        "type": "number",
        "zh": "指定进程 PID（多实例消歧；默认自动找）",
        "en": "Target process PID (disambiguate when several instances are running)"
      },
      {
        "name": "winHandle",
        "type": "number",
        "zh": "按顶层窗口 handle 定位（ui_windows 返回的 handle 直接用）——跨窗口读状态时比 winTitle 稳",
        "en": "Target a specific top-level window by handle (from ui_windows)"
      }
    ]
  },
  "ui_tree": {
    "name": "ui_tree",
    "descZh": "进程内视觉树 dump：注入只读探针进客户端进程，输出真实控件类型 + Name + AutomationId + DataContext 类型（比 UIA 信息全，深度定位绑定/模板问题）。只读，不弹窗。**注入不可用时自动降级为 UIA 层级树**（本机实测：Snoop 注入器不存在/DSH_SNOOP_DIR 未配置时就是这条路），此时返回 `source:'uia'` 且只有 类型/Name/aid/enabled/offscreen/位置尺寸/层级 —— **没有** DataContext 与 WPF 真实类型，别把它当成最全的那份树；要 DataContext 需配置 DSH_SNOOP_DIR 指向 Snoop 安装目录。两个隐性上限（maxDepth 切断、节点数上限）与正文截断**都会如实回报**（truncated/depthLimited/nodeCapHit）。Triggers: 视觉树 / 控件结构 / dump-tree.",
    "descEn": "Dump the in-process visual tree: a read-only probe is injected into the target client and reports real control types + Name + AutomationId + DataContext type. Richer than UIA, for diagnosing bindings / templates. Read-only, no popups. Prefer ui_observe for ordinary interaction - use this only when UIA detail is insufficient. When the injector is unavailable (no Snoop / DSH_SNOOP_DIR unset) it AUTOMATICALLY FALLS BACK to a UIA hierarchy tree and returns source:\"uia\" - that one has types/Name/AutomationId/enabled/offscreen/bounds/hierarchy but NO DataContext and NO real WPF type names, so do not treat it as the richest tree. Both hidden caps (maxDepth cut-off, node-count cap) and body truncation are reported explicitly (truncated/depthLimited/nodeCapHit) - a maxDepth value does NOT mean you got the whole tree.",
    "params": [
      {
        "name": "maxDepth",
        "type": "number",
        "zh": "最大深度，默认 8，上限 20。被它切断时会返回 depthLimited=true（**不是完整的树**）",
        "en": "Maximum depth (default 8, capped at 20). When it cuts the tree off the result carries depthLimited=true - that is NOT a complete tree"
      },
      {
        "name": "inAid",
        "type": "string",
        "zh": "限定到某个容器（AutomationId），只 dump 它内部的子树。**大树的正文会撞 14000 字符上限** —— 先 ui_observe(read/state) 找到容器 aid，再带 inAid 深挖，是拿到完整子树的唯一办法（树会回报 narrowed/scope）。注意：指定范围时走 UIA 路径（注入探针不支持范围限定）。",
        "en": "Scope the dump to one container (AutomationId): only its subtree is returned. The whole-window tree blows past the 14000-char body cap - narrowing first (ui_observe read/state to find a container aid, then ui_tree inAid=...) is the only way to get a COMPLETE subtree. The result reports narrowed/scope. Note: with a scope the UIA path is used (the injector cannot scope)."
      },
      {
        "name": "inName",
        "type": "string",
        "zh": "限定到某个容器（Name），同 inAid",
        "en": "Scope the dump to one container by Name (same as inAid)"
      }
    ]
  },
  "ui_launch": {
    "name": "ui_launch",
    "descZh": "启动目标桌面客户端（构建产物（DSH_UI_CLIENT_EXE 指定））并等待主窗口出现；已运行则直接返回现有进程。**就绪后默认截一张图**（includeScreenshot=false 跳过）并返回 PNG 路径 —— 看界面请自己读那张图（本插件不调用任何视觉模型、不产出文字描述）。⚠ **客户端刚卡死时先别用 force**：`force=true` 会**杀掉进程、销毁唯一现场**（dump / 线程栈 / 证据包都没了）。正确顺序是先取证（`perf_dump` 抓快照，或 `hang_run` 挂监测等复现）→ 证据到手 → 再 `force=true` 重启。extraArgs 可传额外启动参数（如 --remote-debugging-port=9222 --remote-allow-origins=* 用于 CEF 内嵌页调试）。**force=true 是唯一的\"重启\"通道**：先结束正在运行的目标进程再启动，会如实回报杀了哪些 PID、等了多久；同名进程有多个且未配 DSH_UI_CLIENT_EXE 时**拒绝执行**（不误杀）。Triggers: 启动客户端 / 重启客户端 / launch client.",
    "descEn": "Start the target desktop client (the exe named by DSH_UI_CLIENT_EXE) and wait for its main window; if it is already running the existing process is returned. A screenshot is taken by DEFAULT once the window is ready (includeScreenshot=false skips it) and its PNG path is returned — read that image yourself; this plugin calls no vision model and produces no text description. extraArgs passes extra command-line arguments (e.g. --remote-debugging-port=9222 for CEF debugging). WARNING: if the client has just hung, do NOT reach for force first - force=true kills the process and destroys the only crime scene (no dump / no thread stacks / no evidence bundle). Capture evidence FIRST (perf_dump for a snapshot, or hang_run to watch for a recurrence), then force=true to restart. force=true is the ONLY restart path: it kills the running target process first and reports exactly which PIDs were killed and how long it waited; it REFUSES when several same-named processes exist and DSH_UI_CLIENT_EXE does not disambiguate (never kills the wrong session). Use this when ui_status reports the client is not running - every other ui_* tool needs a live window.",
    "params": [
      { "name": "includeScreenshot", "type": "boolean", "zh": "就绪后截图，**默认开启**；传 false 可跳过（省一次截图，约 1 秒）。返回的是 PNG 路径，看界面靠调用方自己读图。", "en": "Capture a screenshot after readiness (ON by default); pass false to skip it. Returns a PNG path — reading the image is the caller's job." },
      {
        "name": "extraArgs",
        "type": "string",
        "zh": "额外启动参数（空格分隔），可为空",
        "en": "Extra command-line arguments, space separated"
      },
      {
        "name": "waitMs",
        "type": "number",
        "zh": "等待主窗口超时毫秒，默认 60000",
        "en": "How long to wait for the main window (default 60000)"
      },
      {
        "name": "force",
        "type": "boolean",
        "zh": "true = 先结束正在运行的目标客户端再启动（卡死重启用）。破坏性操作：会真的杀掉客户端进程，先跟用户确认。",
        "en": "DESTRUCTIVE: kill the running target client first, then start it (restart a hung client). Confirm with the user before using."
      }
    ]
  },
  "ui_live": {
    "name": "ui_live",
    "descZh": "agent 实时看见客户端界面：后台循环持续抓「窗口内容」帧（不抢前台、不恢复最小化），随时取最新一帧截图 + 控件状态摘要 + 帧变化感知。action：start（启动后台循环，intervalMs 默认 1500ms；幂等）/ stop / status（当前快照）/ frame（取最新帧信息，fresh=true 强制新抓一帧；未启动时退化为一次性捕获）/ wait（阻塞到帧变化，fromHash 为基线 hash，timeoutMs 默认 30000）。拿到 frame 后 read_image(frame.pathAbs) 即「看见」客户端当前画面（**pathAbs 才是绝对路径**；frame.path 只是文件名，直接喂给 read_image 会在当前工作目录里找、必然失败。截图只在 E 盘证据目录）。wait 返回 changed=true 时 hash 变了=画面变了（行情动画也会触发，多看一眼无害；要语义结论时对 pathAbs 按需做视觉描述——循环内绝不自动调视觉模型）。敏感帧：焦点在密码/验证码/token 控件时 frame.secretFocused=true，默认不返回任何路径（path 与 pathAbs 都为 null，像素无法脱敏），需显式 allowSensitive=true 才给。图形/脚本消费：/api/dsh-ui-drive/live/start|stop|status|frame|frame.png（回环）。Triggers: 实时看见 / 实时视图 / 看现在的界面 / 等界面变化 / live view.",
    "descEn": "Watch the running client continuously: a background loop grabs \"window content\" frames without stealing the foreground or restoring a minimized window. action=start (idempotent; intervalMs default 1500) / stop / status (current snapshot, no new capture) / frame (latest frame info: path + hash + control summary; fresh=true forces a new capture; degrades to a one-shot capture when not started) / wait (block until the frame hash changes; fromHash is the baseline, timeoutMs default 30000). Read the returned path with a vision-capable model to actually see the screen. Frames whose focus is a password/captcha/token control do NOT return a path unless allowSensitive=true - pixels cannot be redacted. Only start the loop when you need to watch changes over time; for a single look use frame.",
    "params": [
      {
        "name": "action",
        "type": "string",
        "enum": [
          "start",
          "stop",
          "status",
          "frame",
          "wait"
        ],
        "required": true,
        "zh": "start | stop | status | frame | wait",
        "en": ""
      },
      {
        "name": "intervalMs",
        "type": "number",
        "zh": "截图间隔毫秒，默认 1500",
        "en": "Frame interval ms (default 1500)"
      },
      {
        "name": "stateIntervalMs",
        "type": "number",
        "zh": "控件状态采集间隔毫秒，默认 3000",
        "en": "Control-state sampling interval ms (default 3000)"
      },
      {
        "name": "maxControls",
        "type": "number",
        "zh": "state 最多返回控件数，默认 40",
        "en": "Max controls in the state summary (default 40)"
      },
      {
        "name": "fresh",
        "type": "boolean",
        "zh": "frame 时强制新抓一帧",
        "en": "frame: force a new capture"
      },
      {
        "name": "fromHash",
        "type": "string",
        "zh": "wait：基线帧 hash（区间的起点）",
        "en": "wait: baseline frame hash"
      },
      {
        "name": "timeoutMs",
        "type": "number",
        "zh": "wait：最大等待毫秒，默认 30000",
        "en": "wait: max wait ms (default 30000)"
      },
      {
        "name": "allowSensitive",
        "type": "boolean",
        "zh": "敏感帧（焦点=密码/验证码）也返回 path（默认拒出）",
        "en": "Return a frame path even when a password/captcha control has focus"
      }
    ]
  },
  "ui_drive": {
    "name": "ui_drive",
    "descZh": "对正在运行的目标客户端执行单步 UIA 操作（实时、有状态）。动作：find 定位控件；read 读可见控件（含输入框真实 value 与 #序号，序号可当 index 复用）；windows 列出该进程所有顶层窗口（**顶层窗口**各自一行；⚠ 登录窗/许可协议/模态框常常是主窗口**内部的嵌套窗口元素**、**不在顶层清单里** —— 那种情况用 ui_windows，它会额外列出来）；shot 截主窗口 PNG（**只出图**，自己 read_image）；waitfor 等条件成立（state=appear|gone|enabled|disabled）；click 点击；setvalue ValuePattern 写值；key 键盘输入（中文走剪贴板粘贴）；type 键盘序列（{ENTER}/{TAB}/{ESC}/{DOWN}/^a 等，用于回车提交、Tab 跳转、下拉选择）；drag 鼠标拖拽（滑块验证码）。read/state 结果恒带 skipped=N（读不到状态被跳过的元素数），>0 时附 warn 提示「清单不完整」。动态界面三件套：waitFor={ms,interval,state,match,index} 让 click/setvalue/key/type/find/expect/read/state 先等条件成立再动手（不再靠猜 sleep）；index 取同名控件的第 N 个；inAid/inName 把查找限定在某个容器内（read/state 同样生效，结果会标 范围=…，**没标就是整个窗口**）。。注意：点击/输入是真实副作用操作（可能落库），必须先报按钮名给用户确认再执行；「按名硬拒」名单默认为空（未配 DSH_UI_DENY_RE 时什么都不拦），别拿它当兜底；运维若配了急停（DSH_UI_ESTOP_FILE）或策略表（DSH_UI_APP_POLICY），被拦时返回带 policyCode，复位走运维路径 /api/dsh-ui-drive/estop/reset。click/setvalue/key/type/drag/clickat/doubleclick 必须传 allowSideEffects=true 才执行。截图一律写入证据目录（DSH_UI_EVIDENCE_DIR），不写仓库；**本插件不调用任何视觉模型**（没有 describe 参数）——看界面就自己 read_image 那张 PNG（宿主没有 read_image 时把路径交给能读图的人）。Triggers: 驱动客户端 / 点一下 / 输入 / 截图验证 / UI self-verify.",
    "descEn": "Drive the running desktop client via Windows UIA (real-time, stateful). Actions: find (locate a control) / read (visible controls, with the real input value and a #index reusable as `index`) / windows (all top-level windows) / shot (PNG path only; read the image yourself — no vision model is called) / waitfor (block until a condition holds: state=appear|gone|enabled|disabled) / click / setvalue (ValuePattern) / key (clipboard paste for CJK) / type (SendKeys sequence: {ENTER} {TAB} {ESC} {DOWN} ^a …) / drag (mouse drag, e.g. a slider captcha). For dynamic UIs: pass waitFor={ms,interval,state,match,index} on click/setvalue/key/type/find to wait for the condition BEFORE acting (no more guessing sleeps); use index for the Nth same-named control and inAid/inName to scope the search to a container. read/state also honour inAid/inName (container scope), winTitle (cross-window) and waitFor (wait for the list to render before reading); a scoped listing is labelled narrowed+scope — an unlabelled listing covers the whole window. find / read / windows / shot / waitfor are read-only; click / setvalue / key / type / drag are real side effects and REQUIRE allowSideEffects=true.",
    "params": []
  },
  "ui_observe": {
    "name": "ui_observe",
    "descZh": "只读观察（推荐入口，无需 allowSideEffects）：find 定位 / read 读控件与真实输入值 / state 界面快照（窗口+焦点+交互控件）/ windows 顶层窗口 / waitfor 等条件成立 / expectwindow 窗口出现或消失 / expecttext 文本出现 / waitany 多条件竞速 / shot 截图。read/state 结果恒带 skipped=N（本次枚举里读不到状态被跳过的元素数），>0 时附 warn 明说「清单不完整」——「没读到」不等于「界面上没有」。动态界面（登录、验证码、按界面情况分支）的循环就是：ui_observe 看现状 → 决定 → ui_act 动手 → 再 ui_observe 确认。范围与等待（UD-04）：read/state 也认 inAid/inName（限定容器）与 winTitle（跨窗口），以及 waitFor（等条件成立再读，最常用于「等列表刷出来再读」）；被限定过的清单会标 narrowed+scope，**没标就是整个窗口**。waitany 是判定登录结果的关键：一次同时押注「主窗口出现」「错误文本出现」「登录窗口还在」三支，返回命中的那支。Triggers: 看界面 / 等条件 / 判断登录结果 / observe.",
    "descEn": "Read-only UI observation (recommended entry point; no allowSideEffects needed). Actions: find / read (controls + real input values) / state (snapshot: window + focus + interactive controls) / windows / waitfor / expectwindow / expecttext / waitany / shot. The dynamic-UI loop is: ui_observe -> decide -> ui_act -> ui_observe. read/state also honour inAid/inName (container scope), winTitle (cross-window) and waitFor (e.g. wait for a list to render before reading); a scoped listing is labelled narrowed+scope — an unlabelled listing covers the whole window. waitany is how you adjudicate a login: bet on \"main window appeared\", \"error text appeared\" and \"login window still there\" at once and get back which one hit (with stableCount confirmation to avoid transient states).",
    "params": []
  },
  "ui_act": {
    "name": "ui_act",
    "descZh": "真实操作客户端（副作用，必须 allowSideEffects=true）：click 点击 / setvalue 写值（受限输入框如手机号框走它，绕开按键过滤）/ key 键盘输入（中文走剪贴板）/ type 键盘序列（{ENTER}/{TAB}/{ESC}，回车提交、Tab 跳转）/ drag 鼠标拖拽（滑块验证码）。写输入后驱动会回读校验，值没进去直接报错（不再假成功）；密码/验证码类控件的值不回显、不落证据；「按名硬拒」名单**只在运维显式配置 DSH_UI_DENY_RE 后才生效**——默认为空（什么都不拦），所以\"能点得动\"不等于\"该点\"，别把它当护栏。observe=true 时动作后直接附带界面快照（窗口+焦点+交互控件），省一次往返。凭据用 ${cred:name} 占位符（驱动进程从环境变量 DSH_CRED_name 展开，模型看不到明文）。。注意：点击/输入是真实副作用操作（可能落库），必须先报按钮名给用户确认再执行；「按名硬拒」名单默认为空（未配 DSH_UI_DENY_RE 时什么都不拦），别拿它当兜底；运维若配了急停（DSH_UI_ESTOP_FILE）或策略表（DSH_UI_APP_POLICY），被拦时返回带 policyCode，复位走运维路径 /api/dsh-ui-drive/estop/reset。Triggers: 点一下 / 输入 / 登录 / 拖滑块 / ui act.",
    "descEn": "Real UI action (side effects; allowSideEffects=true required): click / setvalue (use this for key-filtered fields such as a phone box) / key / type ({ENTER} {TAB} sequences) / drag (slider captcha) / clickat (client-area coordinates, for table rows or chart points where UIA cannot give a stable element - fragile, invalidated when the window moves) / doubleclick (element-level) / pattern (invoke a UIA pattern the element actually exposes; put the action name in value, e.g. Expand|Collapse|Increment|Decrement|Select|AddToSelection|RemoveFromSelection|ScrollIntoView|Toggle|Invoke|Focus|Close|Minimize|Maximize|Restore; unsupported patterns report an error instead of falling back to a click) / scroll (semantic ScrollPattern: direction in value, pages in count) / selecttext (TextPattern selection: text in value, prefix in match, suffix in expectValue, selectionType in state). Input is read back and verified — a value that did not land is ok:false, never a silent success. Password/captcha fields are never echoed. A name-based hard-deny list is enforced in the driver and allowSideEffects cannot unlock it: any control whose name/AutomationId matches DSH_UI_DENY_RE is refused. The list is EMPTY by default (nothing is denied unless the operator configures it), so the refusal always names the control, prints the active list, and says how to fix a false positive. observe=true attaches a UI snapshot after the action. Credentials: pass ${cred:name}; the driver expands DSH_CRED_name from its own environment, so the secret never enters the model context or the evidence files.",
    "params": []
  },
  "ui_replay": {
    "name": "ui_replay",
    "descZh": "执行 ui_flow 生成的 replay.json，复用同一套动作/观测协议与证据目录；含副作用时仍需 allowSideEffects=true，并可传 approvalId 绑定应用身份和授权生命周期。",
    "descEn": "Replay a replay.json produced by ui_flow using the same action/observation protocol and evidence ledger. Side-effect steps still require allowSideEffects=true and may be bound to an approvalId.",
    "params": [
      { name: 'replayPath', type: 'string', required: true, zh: 'ui_flow 生成的 replay.json 绝对路径', en: 'Absolute path to replay.json produced by ui_flow' },
      { name: 'allowSideEffects', type: 'boolean', zh: '回放含副作用步骤时必须显式传 true', en: 'REQUIRED true when replay contains side-effect steps' },
      { name: 'failFast', type: 'boolean', zh: '失败后停止，默认 true', en: 'Stop after the first failure; default true' },
      { name: 'tag', type: 'string', zh: '本次回放证据标签', en: 'Evidence label for this replay' },
      { name: 'approvalId', type: 'string', zh: '回放授权 ID', en: 'Application-bound approval ID for this replay' },
      { name: 'sessionId', type: 'string', zh: '授权会话 ID', en: 'Session owning the approval' },
    ]
  },
  "ui_flow": {
    "name": "ui_flow",
    "descZh": "按步骤序列驱动客户端并收集自验证据：steps 数组每步 {action: find|click|setvalue|key|type|drag|read|windows|shot|wait|waitfor|expect, name?, aid?, value?, keys?, ascii?, match?, index?, inAid?, inName?, waitFor?, state?, fromX?/fromY?/toX?/toY?, waitMs?, label?, expectEnabled?, expectMatch?}；expect/waitfor 步做断言并计入 passed/failed（waitfor 等条件成立：state=appear|gone|enabled|disabled）；waitFor 可挂在任意动作上（先等再动，替代固定 sleep）；index 取同名控件第 N 个，inAid/inName 限定容器。每步输出+截图写入证据目录 steps.json，返回 transcript。默认只读（find/read/windows/shot/wait/waitfor/expect），含 click/setvalue/key/type/drag 必须传 allowSideEffects=true。failFast=true 时断言失败即停。整段序列在一个 PowerShell 进程里批量执行（步间无进程启动开销），waitMs 只在动作需要静默时传（默认 250ms，find/read/shot/expect/windows 不等待）。需要「看一步再做下一步」的复杂流程（登录、验证码、按界面情况分支）用 ui_drive 逐步走，别用 ui_flow 预排。Triggers: UI 自验 / 自动验证流程 / 端到端验证 / ui flow.",
    "descEn": "Run a UI verification sequence and collect steps.json/replay.json evidence. find/read/windows/shot/wait/waitfor/expect are read-only; effect actions require allowSideEffects=true. Steps support selectors, index/container scope, waitFor conditions and coordinate endpoints. expect/waitfor contribute to passed/failed counts. Ordinary flows batch in one PowerShell process; approval-bound and visual-fallback flows reauthorize each step. Runtime depends on waits, identity checks and the target UI. Use ui_drive stepwise when later actions depend on observing earlier results.",
    "params": []
  },
}

/**
 * DSH 插件面参数（纯 JSON Schema 的"裸 map"，与 defineTool 现状一致）：
 *   { paramName: { type, enum?, required?, description(zh) } }
 */
for (const name of TASK_TOOLS) {
  const existing = new Set(REGISTRY[name].params.map(parameter => parameter.name))
  REGISTRY[name].params.push(...TASK_PARAMETERS.filter(parameter => !existing.has(parameter.name)))
}

export function dshParameters(toolName) {
  const entry = REGISTRY[toolName]
  if (!entry) throw new Error('tool-registry: 未知工具 ' + toolName)
  const out = {}
  for (const p of entry.params) {
    out[p.name] = {
      type: p.type,
      ...(p.enum ? { enum: p.enum } : {}),
      ...(p.required ? { required: true } : {}),
      description: p.zh,
    }
  }
  return out
}

/** DSH 面描述（中文）。 */
export function dshDescription(toolName) {
  const entry = REGISTRY[toolName]
  if (!entry) throw new Error('tool-registry: 未知工具 ' + toolName)
  return entry.descZh
}

/** MCP 面描述（英文）。 */
export function mcpDescription(toolName) {
  const entry = REGISTRY[toolName]
  if (!entry) throw new Error('tool-registry: 未知工具 ' + toolName)
  return entry.descEn
}

/**
 * P1-1c（并发标记）单一真源。**纯只读**工具集 —— 不起子进程、不写状态、不冻结/删除。
 * 判据（严格 deny-first，拿不准就当**非**只读）：
 *   · 只读现状/读既有产物：build_status/errors/compile_check、ui_status/state/windows/tree/observe、
 *     perf_report/heap/analyze/gcroot（读已存在的 dump；gcroot 起 HeapRoots.exe 只读、不落盘）、hang_status/packs/pack、memory_search/recall/status/list/context、
 *     capture_query/status（sampleSeconds 只轮询、不改库）、toolchain_status。
 *   · **不**列入（有副作用/起进程/改状态）：build_run、ui_act/drive/flow/launch/live、
 *     perf_probe/dump/trace/hotstacks/flame/clean（起采样器/冻屏/删证据；flame 起 xperf dumper + 落 folded/html/CSV）、
 *     **perf_clrevents（起 tracerpt 子进程 + 落一份 XML 到盘上 —— 按"拿不准就当非只读"归此）**、
 *     hang_run/stop/analyze/delete
 *     （analyze 起 DumpStack；run/stop 改监测状态）、memory_index/save/forget/vectorize_pending、
 *     capture_start/stop/append、http_request（openWorld 外部副作用）。
 * 两面各取所需：MCP 面 → `readOnlyHint`（客户端可并行分发只读工具）；DSH 面 → `isConcurrencySafe`
 * （宿主 executionMode 缺省即串行，见 @deepseek-ai/dsh-tools）。同一份集合驱动，不漂移。
 */
const READ_ONLY = new Set([
  'dev_status', 'dev_logs', 'dev_skills', 'dev_read',
  'build_status', 'build_errors', 'build_compile_check',
  'ui_status', 'ui_state', 'ui_windows', 'ui_tree', 'ui_observe',
  'perf_report', 'perf_heap', 'perf_analyze', 'perf_gcroot',
  'hang_status', 'hang_packs', 'hang_pack',
  'memory_search', 'memory_recall', 'memory_status', 'memory_list', 'memory_context',
  'capture_query', 'capture_status',
  'toolchain_status',
])

/** 该工具是否**纯只读**（可并行/无副作用）。未知工具按**非**只读处理（fail-closed）。 */
export function isReadOnly(toolName) {
  return READ_ONLY.has(toolName)
}

/**
 * 写侧工具的审批提示（MCP `destructiveHint` / `openWorldHint`）—— 单一真源，覆盖**每一个**非只读工具。
 *
 * 为什么要有（2026-10）：MCP 客户端拿注解做的不只是并发，还有**审批决策**。openai/codex
 * （`codex-rs/core/src/mcp_tool_call.rs` 的 `requires_mcp_tool_approval`，自定义 server 默认 Auto 模式）的规则：
 *   destructiveHint=true → 必须审批；readOnlyHint=true → 免审批；
 *   其余情况 destructiveHint **缺省按 true**、openWorldHint **缺省按 true**，任一为真即审批。
 * 以前这里只给只读工具标 readOnlyHint，写工具一律不标 ⇒ 32 个写工具在 Codex 里全被当成
 * "可能破坏 + 开放世界"：落盘一张火焰图和删光证据包弹的是同一种审批框，审批失去了区分度。
 *
 * 判据（仍是 deny-first：拿不准就往"要审批"那边归）：
 *   destructive —— 可能结束进程、删除用户数据、在目标应用里产生真实动作，或执行任意命令；
 *   openWorld   —— 数据可能离开本机，或动作可能经目标应用作用到外部世界。
 * 两者都为 false = "只在本机追加记录 / 产出新证据"，Codex Auto 模式下免审批。
 * 这是**提示**不是授权：真正的闸门（allowSideEffects / confirm / 急停 / 策略表）一个都没放松。
 */
const TOOL_EFFECTS = Object.freeze({
  dev_docs_search: { destructive: false, idempotent: true, openWorld: true },
  dev_docs_read: { destructive: false, idempotent: true, openWorld: true },
  dev_vision_diff: { destructive: false, idempotent: true, openWorld: false },
  dev_plugin_check: { destructive: false, idempotent: true, openWorld: true },
  dev_csharp: { destructive: false, idempotent: true, openWorld: false },
  dev_edit: { destructive: true, idempotent: false, openWorld: false },
  toolchain_job: { destructive: true, idempotent: false, openWorld: false },
  harness_trial: { destructive: true, idempotent: false, openWorld: true },
  harness_experience: { destructive: true, idempotent: false, openWorld: false },
  // ---- 只在本机产出新证据 / 追加记录（免审批）----
  ui_live: { destructive: false, idempotent: false, openWorld: false }, // 后台抓帧落盘：不抢前台、不点、不输入
  perf_probe: { destructive: false, idempotent: false, openWorld: false }, // 往 UI 线程发消息量延迟
  perf_dump: { destructive: false, idempotent: false, openWorld: false }, // 写一个新 dump（会短暂挂起目标进程，不丢数据）
  perf_trace: { destructive: false, idempotent: false, openWorld: false }, // 起停 ETW 会话、写新 ETL
  perf_hotstacks: { destructive: false, idempotent: false, openWorld: false }, // 读 ETL、写报告
  perf_flame: { destructive: false, idempotent: false, openWorld: false },
  perf_allocflame: { destructive: false, idempotent: false, openWorld: false },
  perf_clrevents: { destructive: false, idempotent: false, openWorld: false },
  perf_uifreeze: { destructive: false, idempotent: false, openWorld: false },
  perf_breakdown: { destructive: false, idempotent: false, openWorld: false },
  hang_run: { destructive: false, idempotent: false, openWorld: false }, // 只监测、卡死时自动收证据包，从不点
  hang_stop: { destructive: false, idempotent: true, openWorld: false }, // 停监测，已收的包保留
  hang_analyze: { destructive: false, idempotent: true, openWorld: false }, // 分析 dump、缓存结果
  capture_start: { destructive: false, idempotent: false, openWorld: false }, // 只 tail 客户端自己写的 trace 日志
  capture_stop: { destructive: false, idempotent: true, openWorld: false },
  capture_append: { destructive: false, idempotent: false, openWorld: false }, // 只追加
  capture_netsim: { destructive: false, idempotent: true, openWorld: false }, // 只让经过本插件的流量变慢；参数可随时关掉
  memory_save: { destructive: false, idempotent: true, openWorld: false }, // 同 (scope,key) 确定性收敛到最新 active 版本，纯本地
  memory_vectorize_pending: { destructive: false, idempotent: true, openWorld: true }, // 只消费待向量化队列，重复调用幂等收敛
  // ---- 要审批 ----
  build_run: { destructive: true, idempotent: false, openWorld: false }, // killClient=true 会结束正在运行的客户端
  ui_launch: { destructive: true, idempotent: false, openWorld: false }, // force=true 先结束现有实例（会丢掉它的界面状态）
  ui_act: { destructive: true, idempotent: false, openWorld: true }, // 真实点击/输入：经客户端作用到外部（提交、下单）
  ui_drive: { destructive: true, idempotent: false, openWorld: true },
  ui_flow: { destructive: true, idempotent: false, openWorld: true },
  ui_replay: { destructive: true, idempotent: false, openWorld: true },
  ui_jev: { destructive: true, idempotent: false, openWorld: true }, // 同上，另把脱敏控件表发给远端 Jev
  perf_clean: { destructive: true, idempotent: true, openWorld: false }, // 删 .dmp/.etl，不可恢复（重复清理已删目标收敛为空操作）
  hang_delete: { destructive: true, idempotent: true, openWorld: false }, // 删证据包，不可恢复
  memory_forget: { destructive: true, idempotent: true, openWorld: false }, // 归档/删除指定 key，重复执行幂等返回 deleted=0
  memory_index: { destructive: false, idempotent: true, openWorld: true }, // mtime/hash 两级增量使重复调用幂等；配了远端 embedding 时分块会出本机
  memory_consolidate: { destructive: false, idempotent: true, openWorld: false }, // 只在本机归档/标记取代，重复执行收敛
  http_request: { destructive: true, idempotent: false, openWorld: true }, // 任意方法：POST/PUT/DELETE 会改远端状态
  http_collection: { destructive: true, idempotent: false, openWorld: true }, // run 会按集合发任意请求；save/env 改本机工作区
  capture_rules: { destructive: true, idempotent: false, openWorld: false }, // 改客户端收到的数据（mock/改写）：客户端可能据此做出真实动作
  capture_intercept: { destructive: true, idempotent: false, openWorld: false }, // 改系统 hosts + 注册 SYSTEM 安全网计划任务
  jev_decide: { destructive: false, idempotent: true, openWorld: true }, // allowRemoteData=true 时数据出本机；只给建议、不执行
})

/** 写侧工具的效果分类；只读工具与未知工具返回 null。 */
export function toolEffects(toolName) {
  return Object.hasOwn(TOOL_EFFECTS, toolName) ? TOOL_EFFECTS[toolName] : null
}

/** 已分类的写侧工具名（文档用）。 */
export function effectToolNames() {
  return Object.keys(TOOL_EFFECTS)
}

/** 注册表中全部已声明工具名（供守卫与自动手册遍历）。 */
export function registryToolNames() {
  return Object.keys(REGISTRY)
}

/**
 * MCP 面完整四维工具注解（readOnlyHint / destructiveHint / idempotentHint / openWorldHint）：
 *   · 只读工具显式返回 `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`；
 *   · 写侧工具显式返回 `{ readOnlyHint: false, destructiveHint, idempotentHint, openWorldHint }`；
 *   · 未分类的工具返回 undefined（客户端按最保守的"破坏 + 非幂等 + 开放世界"处理 —— fail-closed）。
 * 供 server.tool 作第 4 个实参插入；SDK 已验证支持 tool(name,desc,shape,annotations,cb) 且注解原样进 tools/list。
 */
export function mcpAnnotations(toolName) {
  if (isReadOnly(toolName)) {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  }
  const e = toolEffects(toolName)
  if (e === null) return undefined
  return {
    readOnlyHint: false,
    destructiveHint: Boolean(e.destructive),
    idempotentHint: Boolean(e.idempotent),
    openWorldHint: Boolean(e.openWorld),
  }
}

function formatParamTypeSpec(param) {
  if (Array.isArray(param.enum) && param.enum.length > 0) {
    return param.enum.map((v) => JSON.stringify(v)).join('|')
  }
  return param.type || 'string'
}

/**
 * 从单一真源 REGISTRY 自动生成单行工具调用签名（吸收 basic-memory #1393 Schema 驱动 SYNOPSIS，零手写漂移）。
 * 必填参数写作 `name: type`，可选参数写作 `[name?: type = default]`。
 */
export function renderToolSynopsis(toolName) {
  const entry = REGISTRY[toolName]
  if (!entry) throw new Error('tool-registry: 未知工具 ' + toolName)
  const parts = entry.params.map((p) => {
    const typeSpec = formatParamTypeSpec(p)
    if (p.required) return `${p.name}: ${typeSpec}`
    const def = p.mcpDefault !== undefined ? ` = ${JSON.stringify(p.mcpDefault)}` : ''
    return `[${p.name}?: ${typeSpec}${def}]`
  })
  return `${entry.name}(${parts.join(', ')})`
}

/**
 * 从单一真源 REGISTRY + 四维安全注解自动生成结构化 Markdown 工具手册（供 `/memory man` 与 `memory://man/{tool}` 暴露）。
 */
export function renderToolManual(toolName, { lang = 'zh' } = {}) {
  const entry = REGISTRY[toolName]
  if (!entry) throw new Error('tool-registry: 未知工具 ' + toolName)
  const ann = mcpAnnotations(toolName) || {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  }
  const useEn = lang === 'en'
  const badges = [
    ann.readOnlyHint ? (useEn ? 'read-only' : '只读/可并发') : (useEn ? 'mutating' : '写状态'),
    ann.idempotentHint ? (useEn ? 'idempotent' : '幂等') : (useEn ? 'non-idempotent' : '非幂等'),
    ann.destructiveHint ? (useEn ? 'destructive' : '破坏性/需确认') : (useEn ? 'non-destructive' : '非破坏'),
    ann.openWorldHint ? (useEn ? 'open-world' : '可能出本机/外部交互') : (useEn ? 'local-only' : '纯本机'),
  ]
  const lines = [
    `## \`${entry.name}\``,
    `- **${useEn ? 'Safety Hints' : '安全与行为提示'}**: ${badges.map((b) => '`' + b + '`').join(' · ')} (\`readOnly=${ann.readOnlyHint}, destructive=${ann.destructiveHint}, idempotent=${ann.idempotentHint}, openWorld=${ann.openWorldHint}\`)`,
    `- **SYNOPSIS**: \`${renderToolSynopsis(toolName)}\``,
    '',
    useEn ? (entry.descEn || entry.descZh) : (entry.descZh || entry.descEn),
  ]
  if (entry.params.length > 0) {
    lines.push('', `### ${useEn ? 'Parameters' : '参数清单'}`)
    for (const p of entry.params) {
      const reqTag = p.required
        ? (useEn ? 'required' : '必填')
        : (p.mcpDefault !== undefined
            ? (useEn ? `optional, default=${JSON.stringify(p.mcpDefault)}` : `可选，默认=${JSON.stringify(p.mcpDefault)}`)
            : (useEn ? 'optional' : '可选'))
      const desc = (useEn ? (p.en || p.zh) : (p.zh || p.en)) || ''
      lines.push(`- \`${p.name}\` (\`${formatParamTypeSpec(p)}\`, ${reqTag})${desc ? ': ' + desc : ''}`)
    }
  } else {
    lines.push('', useEn ? '_No parameters._' : '_无入参。_')
  }
  return lines.join('\n')
}

/**
 * 批量生成指定前缀（如 `memory_`）的工具手册总览。
 */
export function renderDomainManual({ prefix = 'memory_', lang = 'zh' } = {}) {
  const names = Object.keys(REGISTRY).filter((n) => !prefix || n.startsWith(prefix))
  const header = lang === 'en'
    ? `# Auto-Generated Tool Reference (${prefix || 'all'} — ${names.length} tools)`
    : `# 注册表自动生成工具手册（${prefix || 'all'} · 共 ${names.length} 个工具）`
  const toc = names.map((n) => {
    const ann = mcpAnnotations(n)
    const tag = ann?.readOnlyHint ? 'RO' : (ann?.destructiveHint ? 'DESTRUCTIVE' : 'RW')
    return `- [\`${n}\`] \`[${tag}${ann?.idempotentHint ? '/IDEM' : ''}]\` \`${renderToolSynopsis(n)}\``
  })
  const sections = names.map((n) => renderToolManual(n, { lang }))
  return [header, '', ...toc, '', ...sections].join('\n\n')
}
