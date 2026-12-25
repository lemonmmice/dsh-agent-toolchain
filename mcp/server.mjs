/**
 * dsh-agent-toolchain MCP server — stdio transport.
 *
 * Exposes the engineering-quality tools of the toolchain (build / ui-drive /
 * http_request / memory / failure corpus) to any MCP client:
 * Claude Code, Cursor, Cline, ...
 *
 * Env config follows the toolchain convention (DSH_* variables), e.g.:
 *   DSH_UI_PROC_NAME / DSH_UI_WINDOW_NAME / DSH_UI_CLIENT_EXE  (ui tools)
 *   DSH_BUILD_CLIENT_ROOT / DSH_BUILD_REPO_ROOT / DSH_BUILD_MSBUILD / DSH_BUILD_LOGS_DIR / DSH_BUILD_PLATFORM (build)
 *   DSH_MEMORY_DIR (memory data dir, default ~/.dsh/memory)
 *   DSH_FAILURE_CORPUS_DIR (failure corpus, default ~/.dsh-agent-toolchain/failure-corpus)
 */
import { envOr } from '../lib/env-fallback.mjs'
import { parseProfile, toolAllowed } from '../lib/tool-profiles.mjs'
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'

import { makeBuilder } from '../plugins/dsh-build/lib/builder.mjs'
import { checkCompileMembership } from '../lib/compile-membership.mjs'
import { makeDriver } from '../plugins/dsh-ui-drive/lib/driver.mjs'
import { makeLive } from '../plugins/dsh-ui-drive/lib/live.mjs'
import { shotState } from '../plugins/dsh-ui-drive/lib/shot-state.mjs'
import { sanitizeLive } from '../plugins/dsh-ui-drive/lib/render.mjs'
import { makePerf } from '../plugins/dsh-perf/lib/perf.mjs'
import { makeTrace } from '../plugins/dsh-perf/lib/trace.mjs'
import { cleanEvidence } from '../plugins/dsh-perf/lib/evidence-clean.mjs'
import { makeHangInspector } from '../plugins/dsh-hang-inspector/lib/hang.mjs'
import { sendRequest } from '../plugins/dsh-postman/lib/http.mjs'
// 接口调试面板的集合 / 环境 / 运行器：**与 DSH 面共用同一份实现**（collection-tool.mjs），两面行为不漂移。
import { collectionTool, prepareAdhocRequest } from '../plugins/dsh-postman/lib/collection-tool.mjs'
import { ASSERT_OPS, ASSERT_SOURCES, EXTRACT_SCOPES, EXTRACT_SOURCES, WorkspaceError } from '../plugins/dsh-postman/lib/workspace.mjs'
import { DshMemory } from '../plugins/dsh-memory/lib/memory.mjs'
import { redactSensitive } from '../plugins/dsh-memory/lib/sensitive.mjs'
import { stripLoneSurrogates } from '../plugins/dsh-memory/lib/prompt-safety.mjs'
import { makeFailureCorpus } from '../lib/failure-corpus.mjs'
import { buildProducer, agentTurnFromMeta } from '../lib/failure-provenance.mjs'
import { isExpectedRefusal } from '../plugins/dsh-ui-drive/lib/refusal.mjs'
// 捕获控制面的"人话总结"：**与 DSH 工具 / 面板路由共用同一份实现**（本仓第 38 类：同一逻辑许两份必然漂移）。
// 之所以要在这里算而不是只信路由返回：**运行中的宿主不会热加载**，旧宿主的路由里没有 summary 字段，
// 于是"新工具 + 旧宿主"这个组合下 MCP 面会拿不到那句关键提示（实测过：summary=undefined）。
import { captureStatusSummary as summarizeCapture, doubleWriteVerdict, sampleDeltaVerdict } from '../plugins/dsh-api-visualizer/lib/capture-control.mjs'
import { runInterceptTool } from '../plugins/dsh-api-visualizer/lib/intercept-control.mjs'
// E3 / F-042：环境自检（toolchain_status）—— **与 DSH 面共用同一条实现**（lib/），
// 不在这里再写一份（第 24 类缺陷：同一件事不许有第二份实现）。
import { toolchainStatusAsync } from '../lib/toolchain-status.mjs'
import { createCaptureStatusCache } from './capture-status-cache.mjs'
import { captureHostRequest } from '../lib/capture-host.mjs'
import { appendRecords, readAll, stateDir, captureClientInfo, sameDir } from '../lib/capture-store.mjs'
import { queryCaptureAsync } from '../lib/capture-query-service.mjs'
// 自定义过滤器（面板「过滤器」的预设 + 条件 JSON）：解析 / 校验 / 进程名只有一份实现，宿主路由与 DSH 工具共用。
import { resolveQueryConditions, realtimeProcessName } from '../lib/capture-filters.mjs'
import { buildQueryView, freshnessNote, callerAttributionNote, retentionNote } from '../plugins/dsh-api-visualizer/lib/query-view.mjs'
import { attachInlineImage } from './inline-image.mjs'
import { makeToolTrace, wrapToolArgs } from '../lib/tool-trace.mjs'
import { makeStuckDetector } from '../lib/stuck-detector.mjs'
import { createWorkflowToolGuard } from '../lib/workflow-skills.mjs'
import { makeOutputBudget, outputMaxTokens } from '../lib/output-budget.mjs'
import { createJevClient, parseJevArguments } from '../lib/jev-client.mjs'
import { makeJevUiController } from '../lib/jev-ui.mjs'
// W1：工具描述/参数结构收进单一真源（lib/tool-registry.mjs）；MCP 侧的 zod shape 由 mcp/registry-zod.mjs 生成。
// 工具名仍以字面量出现在下面各 server.tool 调用的第一个实参（守卫要求名字是字面量、静态扫描须等于运行时）。
import { mcpDescription, mcpAnnotations, renderToolManual, renderDomainManual, registryToolNames } from '../lib/tool-registry.mjs'
import { mcpShape } from './registry-zod.mjs'
import { makeToolProgress } from './tool-progress.mjs'
import { runTaskTool, taskControl } from '../lib/task-tool-support.mjs'
import { TASK_TOOLS, TASK_PARAMETERS } from '../lib/task-tools.mjs'
import { withTaskContext } from '../lib/task-context.mjs'
import { makeDevelopmentTools } from '../lib/development-tools.mjs'
import { makeRecommendedTools } from '../lib/recommended-tools.mjs'
import { makeHarnessTools } from '../lib/harness/tools.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const development = makeDevelopmentTools()
const recommended = makeRecommendedTools()
const harnessTools = makeHarnessTools()

const server = new McpServer({
  name: 'dsh-agent-toolchain',
  version: '0.4.0',
})

const _callCtx = new AsyncLocalStorage()
const _stuckDetector = makeStuckDetector({
  enabled: !/^(0|false|no|off)$/i.test(String(envOr('DSH_STUCK_DETECTION') ?? '1').trim()),
})
const _workflowGuard = createWorkflowToolGuard(envOr('DSH_WORKFLOW_SKILL'))

// W2 —— 工具调用追踪 + P1 轮询免疫两阶段死循环熔断（见 lib/tool-trace.mjs 与 lib/stuck-detector.mjs）。
// 单一 chokepoint：包住 server.tool 的 handler，记录 {v, seq, eventId, agentTurn, tool, argsHash, resultDigest, runId, 起止时间, ms, ok, errorCode}
// 到 tool-trace.jsonl（**不记参数/输出原文**，隐私安全，对齐 Codex call_trace）。
// 轨迹落盘默认关（DSH_TOOL_TRACE 未开不写盘）；内存态 StuckDetector 默认开（DSH_STUCK_DETECTION=0 可关）。
const _toolTrace = makeToolTrace({
  enabled: /^(1|true|yes|on)$/i.test(process.env.DSH_TOOL_TRACE || ''),
  dir: process.env.DSH_TOOL_TRACE_DIR || join(homedir(), '.dsh-agent-toolchain', 'tool-trace'),
  stuckDetector: _stuckDetector,
  getContext: (extra) => _callCtx.getStore() || { agentTurn: agentTurnFromMeta(extra?._meta) },
})
// W2（第二块）—— 统一输出预算信封（token-budget，见 lib/output-budget.mjs）：同一 chokepoint 上把 handler
// 的返回结果过一遍 token 预算，超了就截并追加 originalTokenCount 说明块。默认关（DSH_OUTPUT_MAX_TOKENS 未设/<=0
// → 恒等，零回归）。与追踪 compose：预算改结果、追踪观测——两者都关时净身份，注册的仍是原 handler。
const _outputBudget = makeOutputBudget({ maxTokens: outputMaxTokens({}, process.env) })
const _toolProgress = makeToolProgress()
const _origTool = server.tool.bind(server)
function injectTaskParameters(args) {
  if (!TASK_TOOLS.has(args[0])) return args
  const shape = mcpShape(args[0])
  args[2] = { ...args[2], ...Object.fromEntries(TASK_PARAMETERS.map(parameter => [parameter.name, shape[parameter.name]])) }
  return args
}
// P1-1c —— 只读工具注解（readOnlyHint）。单一 chokepoint 同处注入：从注册表读该工具是否只读，
// 是则在 handler 前插入 { readOnlyHint: true } 作 annotations 实参（SDK 支持 tool(name,desc,shape,annotations,cb)
// 且注解原样进 tools/list，已实证；非只读工具不注解）。客户端据此可对只读工具并行分发。名字仍取自第一个字面量实参。
// 注入在 wrapToolArgs 之前：wrapToolArgs 只包**最后一个函数**参数，注解对象在其之前，互不影响。
function injectAnnotations(args) {
  const name = typeof args[0] === 'string' ? args[0] : null
  const ann = name ? mcpAnnotations(name) : undefined
  if (!ann) return args
  const last = args.length - 1
  if (last >= 0 && typeof args[last] === 'function') {
    // 在 handler 之前插入 annotations（若调用方已自带 annotations 对象则不重复插）
    const prev = args[last - 1]
    const hasAnn = prev && typeof prev === 'object' && ('readOnlyHint' in prev || 'destructiveHint' in prev || 'idempotentHint' in prev || 'openWorldHint' in prev)
    if (!hasAnn) args.splice(last, 0, ann)
  }
  return args
}
const withCallContext = (name, handler) => (args, extra) =>
  _callCtx.run({ tool: name, agentTurn: agentTurnFromMeta(extra?._meta) }, async () => {
    try {
      if (_workflowGuard.active) {
        const denied = _workflowGuard.check(name)
        if (denied) return jtext(denied)
      }
      const result = await (process.env.DSH_RUNTIME_BRIDGE === '1'
        ? withTaskContext({ signal: extra?.signal }, () => runTaskTool(name, args, handler, extra))
        : runTaskTool(name, args, handler, extra))
      return result?.taskJob === true ? jtext(result) : result
    }
    catch (error) {
      if (error.code === 'UI_LOCK_BUSY' || error.code === 'FILE_TRANSACTION_BUSY' || error.code === 'WORKER_BUSY' || error.code === 'TASK_BUSY') {
        return jtext({ ok: false, state: 'busy', errorCode: error.code, retryable: true, retryAfterMs: error.retryAfterMs, writesApplied: false })
      }
      if (error.incomplete === true || String(error.code || '').startsWith('HARNESS_')) return jtext({ ok: false, incomplete: error.incomplete === true, errorCode: error.code || 'ERROR', error: error.message })
      throw error
    }
  })
/** 当前调用的来源描述（失败记录 / 验证报告共用）。 */
function producerNow(runtime = 'mcp') {
  let client = null
  try { client = server.server.getClientVersion?.() ?? null } catch { client = null }
  return buildProducer({ runtime, client, agentTurn: _callCtx.getStore()?.agentTurn ?? null })
}
// 工具 profile（见 lib/tool-profiles.mjs）：设 DSH_TOOL_PROFILE 时只注册选中域 + core，精简 tools/list 的 token；
// 默认（未设）全开 —— 不支持动态发现的客户端零影响。
const _toolProfile = parseProfile(envOr('DSH_TOOL_PROFILE'))
server.tool = (...args) => {
  const toolName = typeof args[0] === 'string' ? args[0] : null
  if (toolName && !toolAllowed(toolName, _toolProfile)) return undefined
  // F04：输出预算放在**最外层**（任务层之外）。任务作业的执行闭包只包 progress/trace（不含预算），
  //   于是落盘与完整性裁决用的是**未截断**的原始结果；预算只裁剪**展示层**——同步调用裁剪最终结果，
  //   异步作业裁剪的是受理回执（jtext(taskJob) 很小）。这样"原始结果先判定并落盘，再只裁展示"。
  return _origTool(...wrapToolArgs(injectAnnotations(injectTaskParameters(args)), (name, handler) => _outputBudget.wrap(name, _toolTrace.wrap(name, withCallContext(name, _toolProgress.wrap(name, handler))))))
}

server.tool(
  'toolchain_job',
  mcpDescription('toolchain_job'),
  mcpShape('toolchain_job'),
  async args => jtext(await taskControl({ action: args.action, jobId: args.jobId }))
)

server.tool(
  'harness_trial',
  mcpDescription('harness_trial'),
  mcpShape('harness_trial'),
  async (args, extra) => {
    const action = args.action
    const configPath = args.configPath
    const trialId = args.trialId
    return jtext(await harnessTools.trial({ action, configPath, trialId }, extra))
  },
)

server.tool(
  'harness_experience',
  mcpDescription('harness_experience'),
  mcpShape('harness_experience'),
  async args => {
    const action = args.action
    const scopeJson = args.scopeJson
    const versionsJson = args.versionsJson
    const statesJson = args.statesJson
    const id = args.id
    const supportTrialIdsJson = args.supportTrialIdsJson
    const reason = args.reason
    const limit = args.limit
    const exportPath = args.exportPath
    const includeProposed = args.includeProposed
    return jtext(await harnessTools.experience({ action, scopeJson, versionsJson, statesJson, id, supportTrialIdsJson, reason, limit, exportPath, includeProposed }))
  },
)

// ---------------------------------------------------------------- shared

const text = (s) => ({ content: [{ type: 'text', text: s }] })

/**
 * Serialize a tool result AND set the protocol-level isError flag when the
 * payload itself says the call failed. Without this an MCP client sees
 * `isError: false` for `{ok:false}` / `{verdict:"fail"}` payloads and scores a
 * failed call as success — the system knows it failed, the agent does not.
 * (Reported by two independent external agents during the toolchain loop.)
 */
const jtext = (o) => {
  const isError = o !== null && typeof o === 'object' && (o.ok === false || o.verdict === 'fail' || String(o.errorCode || '').startsWith('HARNESS_'))
  const r = text(JSON.stringify(o, null, 1))
  if (isError) r.isError = true
  return r
}
const failure = (error, errorCode) => jtext({ ok: false, errorCode, error })

// W5 —— 截图内联（见 CODEX-STEAL-ANALYSIS-20260916.md / mcp/inline-image.mjs）。
// UI 只读/动作结果的统一出口：文本 JSON（含截图 path，零回归）之上，按需（env DSH_UI_INLINE_IMAGE，
// 默认关）追加一个 MCP image 块，让有视觉能力的客户端一步看到界面，省掉「回路径→再开读图工具」两轮往返。
const uiJtext = (r) => attachInlineImage(jtext(withHint(r)), r)

let driver = null
function drv() {
  if (!driver) {
    driver = makeDriver({
      scriptsDir: join(root, 'plugins', 'dsh-ui-drive', 'scripts'),
      procName: envOr('DSH_UI_PROC_NAME'),
      windowName: envOr('DSH_UI_WINDOW_NAME'),
      clientExe: envOr('DSH_UI_CLIENT_EXE'),
      evidenceDir: envOr('DSH_UI_EVIDENCE_DIR'),
    })
  }
  return driver
}

/**
 * Does this action require allowSideEffects? Single source of truth: the driver's
 * classifyAction owns the one action→kind table (read / effect / coord-effect /
 * input; unknown verbs default to 'effect'). We reuse it instead of re-listing
 * actions on the MCP surface — the previous pre-check hard-coded
 * ['click','setvalue','key'] and DRIFTED, silently missing type/drag (and drag is
 * a coordinate side effect, which is *more* dangerous, not less). By keying off
 * classifyAction the MCP pre-check can never miss a verb the driver already treats
 * as a side effect. We only name which *kinds* need auth here — a tiny, stable
 * predicate — not the action list. Applies to the ui_drive/ui_act vocabularies;
 * ui_flow adds read-only pseudo-actions (wait/expect) that classifyAction does not
 * know, so it keeps its own list (see the note there).
 */
const needsSideEffectAuth = (action) => ['effect', 'coord-effect'].includes(drv().classifyAction(action))

/**
 * Attach a machine-readable `hint` to a failed driver result, at the MCP boundary.
 *
 * Why here and not only in the plugin's render layer: `renderDrive`/`renderState` are consumed
 * exclusively by the DSH plugin's `output.render`, so the "next step" text they add never reaches
 * an MCP client. This server returns the driver's object verbatim via jtext(), so without this the
 * most common call path (an agent calling ui_drive over MCP) gets a bare failure and has to guess.
 *
 * The hint goes in a FIELD rather than being wrapped around the JSON: these results are parsed
 * programmatically (and my own probes rely on that), so prose must not break the contract. Adding a
 * field is the same shape the repo already uses for completeness reporting (`skipped`, `warn`,
 * `observationWarning`) - a bare error is an incomplete observation, and this says so explicitly.
 *
 * Keyed on shapes the driver actually produces (verified against driver.mjs), not on guesses:
 * `staleSnapshot`/`expiredSnapshot` flags, the gate's allowSideEffects message, and the two
 * not-found messages. Anything unrecognised still gets a generic pointer, so no failure is silent.
 */
function withHint(r) {
  if (!r || typeof r !== 'object') return r
  // find-not-found is a "failure" the driver reports as ok:true + found:false; treat it as one.
  const failed = r.ok === false || r.found === false
  if (!failed) return r
  if (r.hint) return r // the driver already gave one
  const err = String(r.error || '')
  let hint
  if (r.expiredSnapshot) {
    hint = '客户端或常驻进程已重启，旧 snapshotId 全部失效：重新 ui_observe(state/read) 取一个新 snapshotId 再动作。'
  } else if (r.staleSnapshot) {
    hint = '界面在你上次读取之后已刷新（' + r.staleSnapshot + '），旧 snapshotId 已过期：重新 ui_observe(state/read) 拿最新快照再动作。'
  } else if (r.unknownSnapshot) {
    hint = '这个 snapshotId 无法解析（可能来自别的进程或已被清理）：省掉 snapshotId 直接重发，或重新 ui_observe(state/read) 取一个新的。'
  } else if (/allowSideEffects/.test(err)) {
    hint = '这是真实副作用动作，驱动要求显式授权：确认目标无误后重发并带 allowSideEffects=true。'
  } else if (r.notFound || /未找到目标控件/.test(err) || r.found === false) {
    hint = '控件没找到，别用同一个写法反复试：先 ui_observe(action=state) 看当前界面上实际有哪些控件与准确 Name，再放宽 match 正则或去掉 inAid/inName 容器限定后重试；连续三次定位失败就停下报告。'
  } else if (/未找到主窗口/.test(err)) {
    hint = '目标进程当前没有可取的主窗口：先 ui_status，若客户端没在运行就 ui_launch；也确认 procId 指对了进程。'
  } else if (/客户端 exe 不存在|未配置目标进程/.test(err)) {
    hint = '客户端可执行文件/目标进程没有配置好：设置 DSH_UI_CLIENT_EXE（或 DSH_UI_PROC_NAME / DSH_UI_WINDOW_NAME）后重试。'
  } else if (r.timedOut || r.timeout) {
    hint = '这次调用超时。副作用动作超时后驱动**不做任何重试**（避免重复致效）：先用 find/read 复核控件状态，再决定是否重发。'
  } else if (/无输出|批量脚本不存在/.test(err)) {
    hint = '驱动脚本没产出结果：确认 profile 里的 dsh-ui-drive/scripts 已部署（node scripts/deploy-plugins.mjs），以及当前有可用的 PowerShell。'
  } else {
    hint = '调用失败。先 ui_observe(action=state) 确认当前界面与目标控件，再重试；定位类失败连续三次就停下报告，不要盲试。'
  }
  return Object.assign({}, r, { hint })
}

let memory = null
function mem() {
  if (!memory) memory = new DshMemory({})
  return memory
}

/**
 * Live-view singleton. `makeLive` starts an interval-driven frame grabber, so it MUST be a
 * single instance — two of them would double-write latest.png. (The DSH plugin keeps the same
 * guarantee with a module-level singleton.)
 */
let live = null
function liveCtl() {
  if (!live) live = makeLive({ driver: drv() })
  return live
}

let perf = null
function prf() {
  if (!perf) {
    perf = makePerf({
      scriptsDir: join(root, 'plugins', 'dsh-perf', 'scripts'),
      procName: envOr('DSH_UI_PROC_NAME'),
      windowName: envOr('DSH_UI_WINDOW_NAME'),
      evidenceDir: envOr('DSH_PERF_EVIDENCE_DIR'),
      srcRoot: envOr('DSH_PERF_SRC_ROOT'),
    })
  }
  return perf
}

let corpus = null
function fc() {
  if (!corpus) corpus = makeFailureCorpus({})
  return corpus
}

let jev = null
function jv() {
  if (!jev) jev = createJevClient({ apiKey: envOr('TYPESAFE_API_KEY') })
  return jev
}

let jevUi = null
function ju() {
  if (!jevUi) jevUi = makeJevUiController({ driver: drv(), jevClient: jv() })
  return jevUi
}

/**
 * ETW tracer（F-003 / E4：DSH 面早就有 perf_trace/perf_hotstacks，MCP 面此前没有）。
 * 与 `plugins/dsh-perf/index.js` 的 `trc()` **同参构造** —— 两面的行为必须一致（E4 的判据）。
 */
let tracer = null
function trc() {
  if (!tracer) {
    tracer = makeTrace({
      evidenceDir: envOr('DSH_PERF_EVIDENCE_DIR') || join(homedir(), '.dsh-agent-toolchain', 'perf-evidence'),
      procName: envOr('DSH_UI_PROC_NAME'),
    })
  }
  return tracer
}

let hang = null
function hng() {
  if (!hang) hang = makeHangInspector({})
  return hang
}

/**
 * System-recorded failure: the tool already knows the failure happened, so it
 * appends the record itself — the agent does not have to volunteer (and it
 * usually won't). The corpus must never break the tool it observes.
 */
function autoRecord(failureClass, tool, message, extra = {}) {
  try {
    fc().record({
      task: tool,
      failureClass,
      description: String(message).slice(0, 300),
      tags: ['auto', tool],
      context: { runtime: 'mcp', tool, ...(extra.context ?? {}) },
      // 来源 + 去重（2026-10）：同一种失败在窗口内只记一条全量记录，其余折叠成 recurrence 计数；
      // producer 让"这是校验/哪个客户端/哪一版工具链写的"在记录本身里就能查到。
      producer: producerNow('mcp'),
      dedupe: true,
    })
  } catch { /* ignore */ }
}

/**
 * ui_jev 的这些失败码是参数校验 / 前置条件不满足（没开远端、正忙、目标不在），属于"调用方式不对或环境未就绪"，
 * 不是工具失灵。`ui_jev_invalid_decision`（远端返回了无效选择）**不在**此列 —— 那是真故障，照记。
 */
const UI_JEV_EXPECTED_CODES = new Set([
  'ui_jev_invalid_goal', 'ui_jev_invalid_arguments', 'ui_jev_invalid_confidence', 'ui_jev_invalid_scope',
  'remote_data_not_allowed', 'ui_jev_busy', 'ui_jev_target_unavailable',
])

// ---------------------------------------------------------------- build

server.tool(
  'jev_decide',
  mcpDescription('jev_decide'),
  mcpShape('jev_decide'),
  async (args, extra) => {
    if (args.allowRemoteData !== true) return failure('jev_decide 默认不联网；确认 state/questions 已脱敏后重发并带 allowRemoteData=true', 'remote_data_not_allowed')
    const parsed = parseJevArguments(args)
    if (!parsed.ok) return jtext(parsed)
    // extra.signal：MCP 侧取消 / 期限贯穿到远程请求（整段取消）。
    const result = await jv().evaluate({ ...parsed.request, signal: extra?.signal })
    if (!result.ok) return jtext(result)
    return jtext({ ...result, advisoryOnly: true, executedActions: 0, remote: true })
  },
)

server.tool(
  'ui_jev',
  mcpDescription('ui_jev'),
  mcpShape('ui_jev'),
  async (args) => {
    const result = await ju().run(args)
    if (result.ok === false && !isExpectedRefusal(result) && !UI_JEV_EXPECTED_CODES.has(result.errorCode)) {
      autoRecord('tool-error', 'ui_jev', String(result.error || result.errorCode || 'ui_jev failed').slice(0, 200))
    }
    return jtext(result)
  },
)

/** Shared builder instance. Its constructor options are env-derived; build status and the last
 *  error list are read back from the logs dir on disk, so build_status/build_errors see the same
 *  state that build_run wrote even across calls. */
let builder = null
function bld() {
  if (!builder) {
    builder = makeBuilder({
      clientRoot: envOr('DSH_BUILD_CLIENT_ROOT'),
      repoRoot: envOr('DSH_BUILD_REPO_ROOT'),
      msbuild: envOr('DSH_BUILD_MSBUILD'),
      engine: process.env.DSH_BUILD_ENGINE || 'msbuild',
      // 注意：这里**不能**用 '' 当默认值去覆盖 —— 传空串会让 makeBuilder 内部的默认/推导被顶掉。
      logsDir: envOr('DSH_BUILD_LOGS_DIR'),
    })
  }
  return builder
}

server.tool(
  'build_run',
  mcpDescription('build_run'),
  mcpShape('build_run'),
  async (args) => {
    // Per-call argument overrides (clientRoot/repoRoot/engine) still win; the shared instance
    // supplies the env-derived defaults. build() does no I/O at construction, so reusing it is safe.
    const b = args.clientRoot || args.repoRoot || args.engine
      ? makeBuilder({
        clientRoot: args.clientRoot || envOr('DSH_BUILD_CLIENT_ROOT'),
        repoRoot: args.repoRoot || envOr('DSH_BUILD_REPO_ROOT'),
        msbuild: envOr('DSH_BUILD_MSBUILD'),
        engine: args.engine || process.env.DSH_BUILD_ENGINE || 'msbuild',
        logsDir: envOr('DSH_BUILD_LOGS_DIR'),
      })
      : bld()
    // W4: background build returns a jobId immediately; poll with build_status. Build logic unchanged.
    if (args.background === true) {
      return jtext(b.startBackground({
        target: args.target,
        project: args.project,
        configuration: args.configuration,
        platform: args.platform,
        killClient: args.killClient,
        runId: args.runId,
      }))
    }
    const r = await b.build({
      target: args.target,
      project: args.project,
      configuration: args.configuration,
      platform: args.platform,
      killClient: args.killClient,
      runId: args.runId,
    })
    if (r.errorCount > 0) {
      const first = (r.errors && r.errors[0]) || (r.envErrors && r.envErrors[0]) || {}
      autoRecord('verification-failure', 'build_run', `build failed with ${r.errorCount} error(s); first: ${first.code ?? ''} ${String(first.message ?? '').slice(0, 160)}`, { context: { target: r.target ?? 'Build', engine: r.engine ?? '', code: first.code ?? '', ...(args.runId ? { runId: args.runId } : {}) } })
    } else if (r.ok === false) {
      // Failures that carry no parsed error (client-lock guard, missing SDK,
      // environment block) used to escape the corpus entirely.
      autoRecord('verification-failure', 'build_run', `build did not run: ${String(r.error ?? 'unknown').slice(0, 200)}`, { context: { target: r.target ?? 'Build', engine: r.engine ?? '', clientRunning: r.clientRunning === true, ...(args.runId ? { runId: args.runId } : {}) } })
    }
    return jtext(r)
  }
)

// ---------------------------------------------------------------- ui-drive

server.tool(
  'ui_status',
  mcpDescription('ui_status'),
  mcpShape('ui_status'),
  async (args) => jtext(await drv().status(args.procId ? { procId: args.procId } : {}))
)

const uiWaitAfter = z.object({
  aid: z.string().optional(),
  name: z.string().optional(),
  state: z.enum(['appear', 'gone', 'enabled', 'disabled']).optional(),
  ms: z.number().int().min(1).max(30000).optional(),
  interval: z.number().int().min(1).max(1000).optional(),
  winHandle: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  winTitle: z.string().optional(),
}).strict().optional().describe('After a successful effect action, confirm a specific aid/name condition without a full UI snapshot. Defaults: state=appear, ms=1500, interval=50. Overrides observe; actionOk and confirmed report action execution and confirmation separately. Does not retry the action.')

const uiAction = z.enum([
  // 只读 + 纯输入（输入类由驱动器统一授权，见 uiActionNeedsAuth 说明）
  'find', 'read', 'state', 'windows', 'shot', 'waitfor',
  // 副作用（必须 allowSideEffects=true）
  'click', 'setvalue', 'key', 'type', 'drag',
  // 以下三处原先漏在 enum 之外，导致驱动已实现的能力对模型完全不可达：
  // 坐标类副作用
  'clickat', 'doubleclick',
  // W5 原语（都在驱动的 BATCH_ONLY_ACTIONS 里，已实现）
  'pattern', 'scroll', 'selecttext',
  // 只读白名单输入（驱动 INPUT_ACTIONS，可逆、豁免副作用门）
  'move', 'wheel',
  // 其它已实现但原先不可达的动作
  'capture', 'state-live',
])

server.tool(
  'ui_state',
  mcpDescription('ui_state'),
  mcpShape('ui_state'),
  async (args) => jtext(await drv().drive({ action: 'state', match: args.match || '', max: args.max || 40, ...(args.procId ? { procId: args.procId } : {}), ...(args.winHandle ? { winHandle: args.winHandle } : {}) }))
)

server.tool(
  'ui_windows',
  mcpDescription('ui_windows'),
  mcpShape('ui_windows'),
  async (args) => jtext(await drv().drive({ action: 'windows', ...(args.procId ? { procId: args.procId } : {}) }))
)

server.tool(
  'ui_drive',
  mcpDescription('ui_drive'),
  {
    action: uiAction,
    waitAfter: uiWaitAfter,
    name: z.string().optional().describe('Control Name'),
    aid: z.string().optional().describe('AutomationId'),
    value: z.string().optional().describe('Value for setvalue/key/type (type accepts SendKeys syntax, e.g. 1234{ENTER})'),
    ascii: z.boolean().optional().describe('key: send ASCII directly instead of clipboard paste; type: treat {}^%~() as literal'),
    match: z.string().optional().describe('read: regex filter; on find/click: regex the control name matches (with index)'),
    index: z.number().optional().describe('Which match to use (0-based; reuse the #index from read)'),
    inAid: z.string().optional().describe('Scope the search/read to the subtree of this AutomationId container (read/state set narrowed+scope; a wrong container name fails loudly instead of silently reading the whole window)'),
    inName: z.string().optional().describe('Scope the search/read to the subtree of this Name container'),
    waitFor: z.record(z.string(), z.any()).optional().describe('Wait before acting: {ms?:5000, interval?:150, state?:"appear"|"gone"|"enabled"|"disabled", match?, index?}. Target = name/aid on the action, else name/aid inside waitFor, else match alone (tree-wide regex); all three empty is reported as missing target. read and state accept it too. COST: match-only walks the whole tree each poll (~3x the cost of aid/name; ms is not a hard bound since a poll cannot be interrupted) - give aid/name for loops or time-sensitive waits; match-only ms is capped at 15000.'),
    state: z.string().optional().describe('waitfor: appear (default) | gone | enabled | disabled'),
    keys: z.string().optional().describe('type: key sequence (same as value, clearer intent)'),
    fromX: z.number().optional().describe('drag: start X (client-area coords)'),
    fromY: z.number().optional().describe('drag: start Y'),
    toX: z.number().optional().describe('drag: end X'),
    toY: z.number().optional().describe('drag: end Y'),
    steps: z.number().optional().describe('drag: interpolation steps (default 12)'),
    holdMs: z.number().optional().describe('drag: pause before press/release (default 120)'),
    label: z.string().optional().describe('Screenshot file label (shot mode)'),
    waitMs: z.number().optional(),
    allowSideEffects: z.boolean().optional().describe('REQUIRED true for click/setvalue/key/type/drag'),
    snapshotId: z.string().optional().describe('W1 freshness token returned by a prior read/state. When set, a side-effect action is rejected if the snapshot is stale (a newer read happened: staleSnapshot) or expired (client/serve restarted: expiredSnapshot). Omit to skip the freshness gate (legacy, zero-regression).'),
    targetRef: z.string().optional().describe('Opaque 30-second warm-process reference from find/state. Only action=pattern|doubleclick; do not combine with name/aid/match/index/inAid/inName/waitFor/requireUnique/visualFallback. Expired references fail without retry.'),
    requireUnique: z.boolean().optional().describe('Require exactly one name/aid/match target; cannot be combined with targetRef.'),
    approvalId: z.string().optional().describe('Application-bound once/session/persistent approval ID'),
    sessionId: z.string().optional().describe('Session owning the approval'),
    visualFallback: z.boolean().optional().describe('Explicitly allow vision coordinate fallback when UIA cannot locate a click/doubleclick target'),
    visualMinConfidence: z.number().optional().describe('Minimum visual confidence, default 0.78'),
    visualTarget: z.string().optional().describe('Visual target description; defaults to name/aid/match'),
    diff: z.boolean().optional().describe('read only: return an incremental diff {added,removed,unchanged} vs the last full read instead of just the flat list'),
    // The driver's batch engine accepts these but the schema never declared them, and the MCP
    // SDK hands the handler only the zod-parsed object (zod strips unknown keys by default), so
    // they were unreachable no matter what the handler forwarded:
    //   count       — scroll: how many pages (without it scroll always moved exactly one page)
    //   expectValue — selecttext: the suffix (and type: the read-back check)
    //   x/y/delta/mods — clickat / wheel / move coordinates and held modifier keys
    count: z.number().optional().describe('scroll: number of pages/lines (default 1). Also max items for some read modes.'),
    expectValue: z.string().optional().describe('type: expected value for the read-back check; selecttext: the suffix to select through'),
    x: z.number().optional().describe('move/clickat: client-area X'),
    y: z.number().optional().describe('move/clickat: client-area Y'),
    delta: z.number().optional().describe('wheel: scroll delta'),
    observeMax: z.number().optional().describe('observe=true: how many controls the post-action snapshot lists (default 15). Only affects the snapshot, not the action result.'),
    shotsDir: z.string().optional().describe('Directory to copy the screenshot into (absolute). Evidence always also lands in the evidence dir.'),
    captureMode: z.enum(['print', 'screen']).optional().describe('shot/capture: print window rendering by default, or screen pixels inside the target window rectangle'),
    mods: z.string().optional().describe('held modifier keys for drag/key, e.g. "shift" | "ctrl" | "alt"'),
    button: z.string().optional().describe('mouse button for coordinate actions (default left)'),
    double: z.boolean().optional().describe('true = double click at the coordinate instead of a single click'),
    focus: z.boolean().optional().describe('true = also set keyboard focus to the target'),
    winHandle: z.number().optional().describe('Target a specific top-level window by handle (from ui_windows) instead of the main window'),
    secret: z.boolean().optional().describe('Mask the value in output/evidence (password-like controls are masked automatically; this covers inputs that do not look like password fields)'),
    procId: z.number().optional().describe('Target process PID (disambiguate when several instances are running)'),
    // R42：这里原来声明了 expectEnabled/expectMatch，但 ui_drive 的 action 枚举里**没有** 'expect'，
    // 而这两个字段只有流程里的 expect 步骤会读 ⇒ 传进来永远没人看（幽灵参数）。真要断言请用 ui_flow 的 expect 步。
  },
  async (args) => {
    // Pre-check reuses the driver's classifyAction (single source) so it can never
    // drift from the write-side gate — this is what previously missed type/drag.
    if (needsSideEffectAuth(args.action) && !args.allowSideEffects) {
      return failure('Blocked: action "' + args.action + '" is a real side effect. Re-call with allowSideEffects=true after confirming with the user.', 'side_effect_not_authorized')
    }
    // Forward the WHOLE args object instead of an enumerated list.
    //
    // Why: the previous explicit list silently DROPPED every parameter added to
    // the schema over time — index / inAid / inName / waitFor / state / keys /
    // fromX / fromY / toX / toY / steps / holdMs were all declared to the model
    // and documented in this tool's description ("use index for the Nth
    // same-named control", "pass waitFor=… on click/setvalue/…", "drag: start X")
    // yet never reached the driver. The model followed the description and the
    // arguments evaporated — the same "advertised but not wired" failure as the
    // snapshotId bug called out below. Spreading makes the schema the single
    // source of truth, so this cannot drift again.
    const r = await drv().drive({ ...args, action: args.action, allowSideEffects: args.allowSideEffects })
    // 闸门按设计拒绝（快照三件套 / 策略 / 未授权）与"目标未配置"不是工具失灵，不进失败库（见 refusal.mjs）
    if (!r.ok && !isExpectedRefusal(r)) autoRecord('tool-error', 'ui_drive', `ui_drive ${args.action} failed: ${String(r.error ?? 'unknown error').slice(0, 200)}`)
    // 2026-10-14：shot 不再有 describe（插件不调任何视觉模型）——出图即结果，看图由调用方 read_image。
    return uiJtext(r)
  }
)

server.tool(
  'ui_flow',
  mcpDescription('ui_flow'),
  {
    steps: z.array(z.object({
      // Ground truth is the driver's FLOW_ACTIONS (driver.mjs) — every verb it can run must be
      // listed here, or zod rejects the step before the driver ever sees it. Six verbs the driver
      // implements were missing (pattern/scroll/selecttext/expectwindow/expecttext/waitany), so
      // those capabilities were unreachable through ui_flow even after they became callable
      // one step at a time via ui_act.
      action: z.enum([
        'find', 'click', 'setvalue', 'key', 'type', 'drag', 'clickat', 'doubleclick', 'move', 'wheel',
        'pattern', 'scroll', 'selecttext',
        'read', 'state', 'shot', 'windows',
        'wait', 'waitfor', 'expect', 'expectwindow', 'expecttext', 'waitany',
      ]),
      name: z.string().optional(),
      aid: z.string().optional(),
      value: z.string().optional(),
      keys: z.string().optional(),
      ascii: z.boolean().optional(),
      match: z.string().optional(),
      index: z.number().optional(),
      requireUnique: z.boolean().optional(),
      targetRef: z.string().optional().describe('Not supported in flows; use an individual ui_drive/ui_act pattern or doubleclick action.'),
      inAid: z.string().optional(),
      inName: z.string().optional(),
      waitFor: z.record(z.string(), z.any()).optional(),
      state: z.string().optional(),
      fromX: z.number().optional(),
      fromY: z.number().optional(),
      toX: z.number().optional(),
      toY: z.number().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      delta: z.number().optional(),
      double: z.boolean().optional(),
      button: z.string().optional(),
      captureMode: z.enum(['print', 'screen']).optional().describe('shot: print window rendering or screen pixels inside the target window rectangle'),
      procId: z.number().int().min(1).optional().describe('Override the flow target PID for this step'),
      waitMs: z.number().optional().describe('Post-action settle time; find/read/shot/expect/windows default to 0'),
      label: z.string().optional(),
      expectEnabled: z.boolean().optional().describe('expect: assert enabled state'),
      expectMatch: z.string().optional().describe('expect: regex the control detail must match'),
      count: z.number().optional().describe('scroll: number of pages/lines (default 1)'),
      expectValue: z.string().optional().describe('type: read-back expectation; selecttext: the suffix'),
      expectwindow: z.string().optional().describe('deprecated alias — use action=expectwindow with titleRe'),
      titleRe: z.string().optional().describe('expectwindow / waitany(window): window title regex'),
      textRe: z.string().optional().describe('expecttext / waitany(text): text regex'),
      gone: z.boolean().optional().describe('expectwindow: true = wait until the window disappears'),
      ms: z.number().optional().describe('wait/waitfor: timeout ms'),
      interval: z.number().optional().describe('waitfor: poll interval ms'),
      conds: z.array(z.record(z.string(), z.any())).optional().describe('waitany conditions'),
      stableCount: z.number().optional().describe('waitany: consecutive confirmations before a hit counts'),
      // 2026-09-11（Claude 第十轮真机发现）：驱动的 cleanSteps **认** max/maxDepth，但这份步骤 schema 没声明
      // → zod 在到达驱动前就把它们剥掉，于是 `steps:[{action:'state',max:5}]` 真机返回 count=40（max 被静默丢弃）。
      // 又一次"驱动修了、schema 没暴露"。凡是 cleanSteps 会转发的字段，这里都必须有声明的归宿
      // （flow-schema 守卫守在调用点）。
      max: z.number().optional().describe('read/state/tree steps: cap the number of lines/nodes returned'),
      maxDepth: z.number().optional().describe('tree steps: maximum depth'),
      // 同一类漏网（守卫 param-forwarding-completeness 抓出来的第二批）：drag 的插值参数、窗口定位、修饰键
      steps: z.number().optional().describe('drag: interpolation steps (default 12)'),
      holdMs: z.number().optional().describe('drag: pause before press/release (default 120)'),
      mods: z.string().optional().describe('drag/key: held modifier keys, e.g. "shift" | "ctrl" | "alt"'),
      focus: z.boolean().optional().describe('also set keyboard focus to the target before acting'),
      winTitle: z.string().optional().describe('Target a specific top-level window by title instead of the main window'),
      winHandle: z.number().optional().describe('Target a specific top-level window by handle (from ui_windows)'),
      expectedRect: z.record(z.string(), z.number()).optional().describe('Visual fallback: expected window rect before coordinate click'),
      expectedWindowHandle: z.number().optional().describe('Visual fallback: expected window handle before coordinate click'),
      stopOnFailure: z.boolean().optional().describe('Stop the batch engine immediately after this step fails'),
      approvalId: z.string().optional().describe('Override the flow approval for this step'),
      sessionId: z.string().optional().describe('Override the flow approval session for this step'),
      visualFallback: z.boolean().optional().describe('Explicitly allow vision fallback for this step'),
      visualMinConfidence: z.number().optional().describe('Minimum visual confidence for this step'),
      visualTarget: z.string().optional().describe('Visual target description for this step'),
      secret: z.boolean().optional().describe('Mask input values in output and evidence'),
    })).describe('Step sequence'),
    tag: z.string().optional().describe('Evidence dir label (default flow)'),
    procId: z.number().int().min(1).optional().describe('Default target PID inherited by steps'),
    waitMs: z.number().int().min(0).max(30000).optional().describe('Default post-action settling time; use 0 with explicit waitfor steps'),
    failFast: z.boolean().optional().describe('Stop at the first failed assertion'),
    allowSideEffects: z.boolean().optional().describe('REQUIRED true when the sequence contains side-effect steps (click/setvalue/key/type/drag/pattern/scroll/selecttext/clickat/doubleclick)'),
    approvalId: z.string().optional().describe('Default application-bound approval ID for steps'),
    sessionId: z.string().optional().describe('Default approval session for steps'),
    visualFallback: z.boolean().optional().describe('Default visual fallback opt-in for steps'),
    visualMinConfidence: z.number().optional().describe('Default minimum visual confidence, 0.78'),
    visualTarget: z.string().optional().describe('Default visual target description for steps'),
    secret: z.boolean().optional().describe('Mask all input step values in output and evidence'),
  },
  async (args) => {
    // Mirrors the driver's own flow() gate rather than re-listing verbs.
    //
    // The driver gates a step with: not read-only AND not wait/expect => needs allowSideEffects.
    // This side previously hard-coded ['click','setvalue','key','type','drag'], which would have
    // let pattern/scroll/selecttext/live-coordinate steps through the pre-check and produced
    // per-step driver errors instead of one clear up-front message. Deriving it from the same
    // predicates the driver uses means a new verb cannot silently escape the hint again.
    //
    // Unknown verbs are deliberately treated as NON-side-effect here: the driver rejects them as
    // 非法动作 anyway, so demanding allowSideEffects for them would only bury the real error.
    // The driver's gate remains the enforcing one; this is a UX pre-check.
    const READ_ONLY = ['find', 'read', 'state', 'windows', 'shot', 'waitfor', 'state-live', 'expectwindow', 'expecttext', 'waitany', 'move', 'wheel', 'capture']
    const PSEUDO_READ_ONLY = ['wait', 'expect']
    const known = (a) => READ_ONLY.includes(a) || PSEUDO_READ_ONLY.includes(a) || ['click', 'setvalue', 'key', 'type', 'drag', 'clickat', 'doubleclick', 'pattern', 'scroll', 'selecttext'].includes(a)
    const hasSideEffects = (args.steps || []).some((s) => known(s.action) && !READ_ONLY.includes(s.action) && !PSEUDO_READ_ONLY.includes(s.action))
    if (hasSideEffects && !args.allowSideEffects) {
      return failure('Blocked: the sequence contains a real side effect (click/setvalue/key/type/drag). Re-call with allowSideEffects=true after confirming with the user.', 'side_effect_not_authorized')
    }
    const r = await drv().flow({
      steps: args.steps,
      tag: args.tag || 'flow',
      procId: args.procId,
      waitMs: args.waitMs,
      failFast: args.failFast === true,
      allowSideEffects: args.allowSideEffects === true,
      approvalId: args.approvalId,
      sessionId: args.sessionId,
      visualFallback: args.visualFallback,
      visualMinConfidence: args.visualMinConfidence,
      visualTarget: args.visualTarget,
      secret: args.secret,
    })
    // UD-03：与 DSH 面同一个洞——只认 `r.failed`（断言步），动作步失败不进语料库。
    // 两面必须一致，否则同一段流程在 MCP 面被记为"失败"、在 DSH 面被记为"通过"。
    const stepFailures = typeof r.stepFailures === 'number' ? r.stepFailures : 0
    if (r.failed > 0 || stepFailures > 0) {
      autoRecord('verification-failure', 'ui_flow',
        `ui_flow failure: assertions=${r.failed}, actionSteps=${stepFailures}/${r.totalSteps} steps failed (evidence: ${r.stepsJson || r.evidenceDir || '?'})`)
    }
    return jtext(r)
  }
)

server.tool(
  'ui_replay',
  mcpDescription('ui_replay'),
  mcpShape('ui_replay'),
  async (args) => uiJtext(await drv().replay({
    replayPath: args.replayPath,
    allowSideEffects: args.allowSideEffects,
    failFast: args.failFast,
    tag: args.tag,
    approvalId: args.approvalId,
    sessionId: args.sessionId,
  }))
)

// ---------------------------------------------------------------- ui observe / act (semantic split)

server.tool(
  'ui_observe',
  mcpDescription('ui_observe'),
  {
    action: z.enum([
      'find', 'read', 'state', 'windows', 'waitfor', 'expectwindow', 'expecttext', 'waitany', 'shot',
      // 原先漏在 enum 之外：驱动已实现、只读白名单或只读的
      'move', 'wheel', 'capture', 'state-live',
    ]),
    name: z.string().optional(),
    aid: z.string().optional(),
    match: z.string().optional(),
    textRe: z.string().optional().describe('expecttext / waitany(text): text regex (e.g. ErrorInfo)'),
    titleRe: z.string().optional().describe('expectwindow / waitany(window): window title regex'),
    gone: z.boolean().optional().describe('expectwindow: true = wait until the window disappears'),
    ms: z.number().optional().describe('Timeout ms (default 5000; waitany 15000)'),
    interval: z.number().optional(),
    state: z.string().optional().describe('waitfor condition: appear|gone|enabled|disabled'),
    waitFor: z.record(z.string(), z.any()).optional().describe('Wait before reading/acting: {ms?, interval?, state?, match?, index?}. Target = name/aid on the action, else name/aid inside waitFor, else match alone (tree-wide regex). read, state and state-live accept it too. match-only costs ~3x (whole-tree walk per poll) and its ms is capped at 15000 - give aid/name for loops.'),
    conds: z.array(z.record(z.string(), z.any())).optional().describe('waitany conditions: [{kind:"window"|"text"|"appear"|"gone"|"enabled"|"disabled", titleRe?, textRe?, name?, aid?, label?}]'),
    stableCount: z.number().optional().describe('waitany: consecutive confirmations before a hit counts (default 2)'),
    // Declared for the same reason as the fields in ui_drive: the driver accepts these, but zod
    // strips undeclared keys before the handler runs. `diff` is the W1 incremental read - without
    // it on this surface an MCP client could never turn that feature on (verified live against the
    // client: passing diff=true returned no diff field at all, silently degrading to a full list).
    diff: z.boolean().optional().describe('read only: return an incremental diff {added,removed,unchanged} against the previous full read (first read returns a diffBaseline marker; an incomplete read suppresses the diff instead of reporting a phantom one)'),
    procId: z.number().optional().describe('Target a specific process id (default: auto-detected)'),
    index: z.number().optional(),
    inAid: z.string().optional().describe('Scope the search/read to the subtree of this AutomationId container (read/state set narrowed+scope)'),
    inName: z.string().optional().describe('Scope the search/read to the subtree of this Name container'),
    winTitle: z.string().optional().describe('Scope the search/read to the window whose title matches'),
    max: z.number().optional(),
    label: z.string().optional(),
    captureMode: z.enum(['print', 'screen']).optional().describe('shot/capture: print window rendering by default, or screen pixels inside the target window rectangle'),
    winHandle: z.number().optional().describe('Target a specific top-level window by handle (from ui_windows) — steadier than winTitle'),
    // move/wheel are reversible input primitives: the driver classifies them as kind 'input' and
    // checkSideEffectGate waves that kind through, so NO allowSideEffects is required (verified in
    // driver.mjs — classifyAction returns 'input', and the gate returns allow:true for non-effect
    // kinds). They are listed in the read-only whitelist for the same reason.
  },
  async (args) => {
    const r = await drv().drive({ ...args, action: args.action })
    return uiJtext(r)
  }
)

// ---------------------------------------------------------------- ui_launch / ui_tree / ui_live
// These three were reachable from the DSH plugin surface but missing entirely from MCP, so an
// MCP client could not start the target client, could not dump its visual tree, and could not
// watch it live. An independent audit confirmed none of them needs a host-only service: the
// driver exposes launch/tree, and makeLive is plain Node (it shells out through the same driver).

server.tool(
  'ui_launch',
  mcpDescription('ui_launch'),
  mcpShape('ui_launch'),
  async (args) => {
    const l = await drv().launch({ extraArgs: args.extraArgs || '', waitMs: args.waitMs || 60000, force: args.force === true })
    // 2026-10-14（用户决定）：**去掉远程视觉描述**，只出截图 —— 看图交给有读图能力的调用方。
    // 截图判据（distinctColors）与重拍逻辑与 DSH 面共用 plugins/dsh-ui-drive/lib/shot-state.mjs。
    // 只在窗口真的可用（ok===true）时才做：半成功时没有主窗口，截到的可能是闪屏或别的进程。
    l.readiness = l.ok === true ? 'window-ready' : (l.started === true ? 'spawned' : 'unknown')
    if (l && l.ok === true && args.includeScreenshot !== false) {
      try {
        const st = await shotState(drv(), { label: 'launch-state', settleMs: 400, procId: l.pid || 0 })
        if (st) l.uiState = st
      } catch (e) {
        // 截图失败**不影响**启动结论（启动本身成功了），但必须让调用方看得见
        l.uiState = { error: String((e && e.message) || e) }
      }
    }
    return attachInlineImage(jtext(l), l)
  }
)

server.tool(
  'ui_tree',
  mcpDescription('ui_tree'),
  mcpShape('ui_tree'),
  async (args) => jtext(await drv().tree({ maxDepth: args.maxDepth || 8, inAid: args.inAid || '', inName: args.inName || '' }))
)

server.tool(
  'ui_live',
  mcpDescription('ui_live'),
  mcpShape('ui_live'),
  async (args) => {
    const ctl = liveCtl()
    const action = String(args.action || '').toLowerCase()
    // F-021 卷土重来（Claude 第八轮真机抓到）：live 的快照脱敏 `sanitizeLive` **只被 DSH 面用**，
    // 这里的 `jtext(ctl.status())` 直接把原始快照 dump 出去 —— 敏感帧（焦点=密码/验证码）的
    // `path`/`pathAbs` 在 MCP 面**照出**，`allowSensitive` 传下去也只是个死参数
    // （live.frame 只认 opts.fresh）。于是 UD-05 的脱敏只活在半个世界里。
    // 修法：与 DSH 面走**同一个** sanitizeLive（一处修、两面生效），并把 allowSensitive 真接上。
    const allow = args.allowSensitive === true
    const j = (v) => jtext(sanitizeLive(v, allow))
    if (action === 'start') return j(await ctl.start({ intervalMs: args.intervalMs, stateIntervalMs: args.stateIntervalMs, maxControls: args.maxControls }))
    if (action === 'stop') return j(ctl.stop())
    if (action === 'status') return j(ctl.status())
    if (action === 'frame') return j(await ctl.frame({ fresh: args.fresh, allowSensitive: allow }))
    if (action === 'wait') return j(await ctl.wait({ fromHash: args.fromHash, timeoutMs: args.timeoutMs }))
    return failure('Unknown ui_live action "' + args.action + '". Use start | stop | status | frame | wait.', 'invalid_action')
  }
)

server.tool(
  'ui_act',
  mcpDescription('ui_act'),
  {
    waitAfter: uiWaitAfter,
    action: z.enum([
      'click', 'setvalue', 'key', 'type', 'drag',
      // 原先漏在 enum 之外：驱动均已实现（坐标类副作用 + W5 原语），但模型调不到
      'clickat', 'doubleclick', 'pattern', 'scroll', 'selecttext',
      // r44：`move`/`wheel` 在驱动 INPUT_ACTIONS 里是真实现的（且无需授权），描述里也写着它们 ——
      // enum 漏了就等于「描述可达、schema 拒绝」。G1 黑盒 #2 正是按描述去调、然后卡在这里。
      'move', 'wheel',
    ]),
    name: z.string().optional(),
    aid: z.string().optional(),
    value: z.string().optional().describe('setvalue/key/type content; supports ${cred:name}'),
    keys: z.string().optional(),
    ascii: z.boolean().optional(),
    match: z.string().optional(),
    index: z.number().optional(),
    inAid: z.string().optional(),
    winTitle: z.string().optional(),
    waitFor: z.record(z.string(), z.any()).optional(),
    expectValue: z.string().optional().describe('type: expected value for the read-back check'),
    secret: z.boolean().optional().describe('Mask the value in output and evidence. NOTE: password/captcha controls are masked AUTOMATICALLY (reads return <secret:Nchars>) — use this flag for sensitive inputs that do not look like password fields'),
    fromX: z.number().optional(),
    fromY: z.number().optional(),
    toX: z.number().optional(),
    toY: z.number().optional(),
    observe: z.boolean().optional(),
    observeMatch: z.string().optional(),
    observeMax: z.number().optional().describe('observe=true: how many controls the post-action snapshot lists (default 15)'),
    // R42：删掉 shotsDir —— ui_act 的动作枚举里没有 shot/capture，截图目录对它毫无作用（幽灵参数）。
    waitMs: z.number().optional(),
    allowSideEffects: z.boolean().optional().describe('REQUIRED true'),
    snapshotId: z.string().optional().describe('W1 freshness token from a prior read/state. When set, the action is rejected if the snapshot is stale (staleSnapshot) or expired (expiredSnapshot). Omit to skip the freshness gate. (ui_act forwards all args to the driver, so this reaches the same write-side gate as ui_drive.)'),
    targetRef: z.string().optional().describe('Opaque 30-second warm-process reference from find/state. Only action=pattern|doubleclick; do not combine with name/aid/match/index/inAid/inName/waitFor/requireUnique/visualFallback. Expired references fail without retry.'),
    requireUnique: z.boolean().optional().describe('Require exactly one name/aid/match target; cannot be combined with targetRef.'),
    approvalId: z.string().optional().describe('Application-bound once/session/persistent approval ID'),
    sessionId: z.string().optional().describe('Session owning the approval'),
    visualFallback: z.boolean().optional().describe('Explicitly allow vision coordinate fallback when UIA cannot locate a click/doubleclick target'),
    visualMinConfidence: z.number().optional().describe('Minimum visual confidence, default 0.78'),
    visualTarget: z.string().optional().describe('Visual target description; defaults to name/aid/match'),
    // Declared for the same reason as in ui_drive: the driver accepts these, but an undeclared
    // key is stripped by zod before the handler runs, making the capability unreachable.
    count: z.number().optional().describe('scroll: number of pages/lines (default 1)'),
    x: z.number().optional().describe('clickat: client-area X'),
    y: z.number().optional().describe('clickat: client-area Y'),
    mods: z.string().optional().describe('held modifier keys for drag, e.g. "shift" | "ctrl" | "alt"'),
    winHandle: z.number().optional().describe('Target a specific top-level window by handle (from ui_windows) — steadier than winTitle'),
    inName: z.string().optional().describe('Scope the search to the subtree of this Name container'),
    procId: z.number().optional().describe('Target process PID (disambiguate when several instances are running)'),
  },
  async (args) => {
    if (args.allowSideEffects !== true) {
      // Structured failure, not bare prose: every other failure on this surface comes back as
      // JSON with a hint, and a client parsing the result should not have to special-case this one.
      return jtext({
        ok: false,
        action: args.action,
        requiresAllowSideEffects: true,
        error: 'ui_act 是真实副作用动作，必须显式授权才执行',
        hint: '确认目标控件无误后重发，并带 allowSideEffects=true（这是安全护栏，不是权限问题）。',
      })
    }
    const r = await drv().drive(args)
    if (!r.ok && !isExpectedRefusal(r)) autoRecord('tool-error', 'ui_act', `ui_act ${args.action} failed: ${String(r.error ?? 'unknown').slice(0, 200)}`)
    return uiJtext(r)
  }
)

// ---------------------------------------------------------------- perf

server.tool(
  'perf_probe',
  mcpDescription('perf_probe'),
  mcpShape('perf_probe'),
  async (args) => {
    const r = await prf().probe(args)
    // perf reports stalls as stutterCount (not stallCount) — read the real field
    // or a genuine UI stall never reaches the failure corpus (external review).
    const stutters = r && (r.stutterCount ?? r.stallCount ?? 0)
    if (stutters > 0) autoRecord('verification-failure', 'perf_probe', `perf_probe saw ${stutters} stall(s) over ${args.thresholdMs}ms (p99=${r.p99Ms ?? '?'}ms, max=${r.maxMs ?? '?'}ms)`)
    return jtext(r)
  }
)

server.tool(
  'perf_report',
  mcpDescription('perf_report'),
  mcpShape('perf_report'),
  async () => jtext(prf().report())
)

server.tool(
  'perf_dump',
  mcpDescription('perf_dump'),
  mcpShape('perf_dump'),
  async (args) => jtext(await prf().dump(args))
)

server.tool(
  'perf_analyze',
  mcpDescription('perf_analyze'),
  mcpShape('perf_analyze'),
  async (args) => jtext(await prf().analyzeDump(args.dumpPath))
)

server.tool(
  'perf_heap',
  mcpDescription('perf_heap'),
  mcpShape('perf_heap'),
  async (args) => jtext(await prf().heapStats(args.dumpPath, args.topN))
)

// #2 堆 GC root / 保留链：补 perf_heap 答不了的「谁 keep 住了对象」。走自建 ClrMD 分析器 HeapRoots.exe。
// 只读（读 dump、不落盘）⇒ readOnlyHint 由 READ_ONLY 集自动注入。
server.tool(
  'perf_gcroot',
  mcpDescription('perf_gcroot'),
  mcpShape('perf_gcroot'),
  async (args) => jtext(await prf().gcRoots(args.dumpPath, { type: args.type, top: args.top, paths: args.paths }))
)

// F-003 / E4（2026-09-12 r35）：这两个工具原先**只有 DSH 面**有（plugins/dsh-perf/index.js），
//   MCP 面拿不到 —— 也就是说「谁在反复重绘」这条**间歇性卡顿唯一有效的通路**，
//   对 MCP 连接的 agent 是关着的（而 perf_dump 那种"抓一个瞬间"的反而开着，
//   恰好把 agent 推向"猜"）。清单里 E4 是 P0：**DSH 有的，MCP 也要到**。
server.tool(
  'perf_trace',
  mcpDescription('perf_trace'),
  mcpShape('perf_trace'),
  async (args) => jtext(await trc().trace(args))
)

server.tool(
  'perf_hotstacks',
  mcpDescription('perf_hotstacks'),
  mcpShape('perf_hotstacks'),
  async (args) => jtext(await trc().hotstacks(args))
)

// GC 那条线：perf_trace(clr=true) 起的**第二条独立会话**产出 clr-events.etl，由本工具汇总。
// 它在 DSH 面上线同一天就补到 MCP 面 —— E4 的教训（"DSH 有的，MCP 也要到"）不再重犯。
server.tool(
  'perf_clrevents',
  mcpDescription('perf_clrevents'),
  mcpShape('perf_clrevents'),
  // 同 DSH 面：逐参接线，不整包转发（棘轮闸门钉死"免检转发"工具数 = 28）。
  async (args) => jtext(await trc().clrEvents({
    reuse: args.reuse,
    etlPath: args.etlPath,
    pid: args.pid,
    xmlPath: args.xmlPath,
    maxXmlMb: args.maxXmlMb,
    timeoutMs: args.timeoutMs,
  }))
)

// 火焰图：perf_trace 的 etl → xperf -a dumper 流式折叠 → 自包含可交互 flame.html + flame.folded。
// 补 PerfView §1「交互式 GUI」那条；与 hotstacks（文本蝶形）互补。DSH 面同日补到 MCP 面（E4 教训）。
server.tool(
  'perf_flame',
  mcpDescription('perf_flame'),
  mcpShape('perf_flame'),
  async (args) => jtext(await trc().flame({
    etlPath: args.etlPath,
    process: args.process,
    symbols: args.symbols,
    csvPath: args.csvPath,
    keepCsv: args.keepCsv,
    jitEtl: args.jitEtl,
    noJit: args.noJit,
    timeoutMs: args.timeoutMs,
  }))
)

// 分配火焰图：perf_trace(alloc=true) 的 alloc-events.etl → AllocationTick+栈 按字节折叠 → 谁在分配/造 GC 压力。
server.tool(
  'perf_allocflame',
  mcpDescription('perf_allocflame'),
  mcpShape('perf_allocflame'),
  async (args) => jtext(await trc().allocFlame({
    etlPath: args.etlPath,
    process: args.process,
    pid: args.pid,
    symbols: args.symbols,
    noJit: args.noJit,
  }))
)

// UI 冻结分析（复刻 dotTrace/PerfView UI Freeze）：真 PerfView 采集(/threadTime) + UiFreezeStacks 提取
// （dotTrace「消息泵间隙>200ms」判据）。两段式 start/stop；UI 线程自动认（取泵消息最多的线程）。
server.tool(
  'perf_breakdown',
  mcpDescription('perf_breakdown'),
  mcpShape('perf_breakdown'),
  async (args) => jtext(await prf().cpuBreakdown(args))
)

server.tool(
  'perf_uifreeze',
  mcpDescription('perf_uifreeze'),
  mcpShape('perf_uifreeze'),
  async (args) => jtext(await prf().uiFreeze({
    action: args.action,
    process: args.process,
    tid: args.tid,
    symbols: args.symbols,
    top: args.top,
    keepEtl: args.keepEtl,
  }))
)

// ---------------------------------------------------------------- hang inspector
//
// The panel's one-click hang workflow, on the MCP surface: start the hang-loop
// monitor (it never clicks anything itself — the human drives the client),
// then read the evidence packs it collected and run the ClrMD stack analysis.

server.tool(
  'hang_status',
  mcpDescription('hang_status'),
  mcpShape('hang_status'),
  async () => jtext(await hng().runStatus())
)

server.tool(
  'hang_run',
  mcpDescription('hang_run'),
  mcpShape('hang_run'),
  async (args) => jtext(await hng().startRun({ maxSeconds: args.maxSeconds ?? 0 }))
)

server.tool(
  'hang_stop',
  mcpDescription('hang_stop'),
  mcpShape('hang_stop'),
  async () => jtext(await hng().stopRun())
)

server.tool(
  'hang_packs',
  mcpDescription('hang_packs'),
  mcpShape('hang_packs'),
  async (args) => {
    const items = hng().listPacks({ limit: args?.limit })
    return jtext({ total: items.length, evidenceDir: hng().packsDir(), items })
  }
)

server.tool(
  'hang_pack',
  mcpDescription('hang_pack'),
  mcpShape('hang_pack'),
  async (args) => {
    const detail = hng().packDetail(args.id)
    if (detail === null) return failure('pack not found: ' + args.id, 'pack_not_found')
    return jtext(detail)
  }
)

server.tool(
  'hang_analyze',
  mcpDescription('hang_analyze'),
  mcpShape('hang_analyze'),
  async (args) => {
    const r = await hng().analyze(args.id, { wait: args.wait !== false, waitMs: args.waitMs ?? 300000, refresh: args.refresh === true })
    if (r.ok === false && r.status === 'error') {
      autoRecord('tool-error', 'hang_analyze', `hang analysis failed: ${String(r.error ?? 'unknown').slice(0, 200)}`)
    }
    return jtext(r)
  }
)

server.tool(
  'hang_delete',
  mcpDescription('hang_delete'),
  mcpShape('hang_delete'),
  async (args) => {
    if (args.confirm !== true) {
      return failure('Blocked: hang_delete is irreversible. Re-call with confirm=true after confirming with the user.', 'confirmation_required')
    }
    if (args.all === true) return jtext({ deleted: hng().removeAllPacks(), all: true })
    if (typeof args.id === 'string' && args.id !== '') {
      const ok = hng().removePack(args.id)
      return jtext(ok ? { deleted: args.id } : { ok: false, error: 'pack not found: ' + args.id })
    }
    return failure('Nothing to do: pass id=<pack> or all=true.', 'missing_target')
  }
)

// ---------------------------------------------------------------- http
server.tool(
  'http_request',
  // W1：description + 简单参数走注册表；headers（复杂 record）保持内联原样（hybrid）。
  mcpDescription('http_request'),
  { ...mcpShape('http_request'), headers: z.record(z.string(), z.string()).optional().describe('Request headers') },
  async (args, extra) => {
    // {{变量}}：URL/头/体里有占位符时才读工作区（当前环境或 args.environment + 全局变量）
    let prep
    try {
      prep = prepareAdhocRequest(args)
    } catch (error) {
      if (error instanceof WorkspaceError) return jtext({ ok: false, errorCode: error.code, error: error.message })
      throw error
    }
    const r = await sendRequest({
      ...prep.spec,
      timeoutMs: args.timeoutMs,
      signal: extra?.signal,
    })
    if (r.ok === false && r.cancelled !== true) autoRecord('tool-error', 'http_request', `request could not be made: ${String(r.error ?? '').slice(0, 200)}`)
    return jtext(prep.variables ? { ...r, variables: prep.variables } : r)
  }
)

server.tool(
  'http_collection',
  // 简单参数走注册表；headers / asserts / extract / variables（复杂结构）内联（hybrid，同 http_request 的 headers）。
  mcpDescription('http_collection'),
  {
    ...mcpShape('http_collection'),
    headers: z.record(z.string(), z.string()).optional().describe('save: request headers'),
    asserts: z.array(z.object({
      source: z.enum(ASSERT_SOURCES),
      path: z.string().optional().describe('json: path such as data.list[0].code or data.list.length (empty = whole body); header: header name'),
      op: z.enum(ASSERT_OPS),
      value: z.string().optional().describe('Expected value (not needed for exists/notExists/empty/notEmpty); in = comma list; type = string|number|boolean|object|array|null'),
      enabled: z.boolean().optional(),
    })).optional().describe('save: assertions for this request (omit to keep the existing ones)'),
    extract: z.array(z.object({
      var: z.string().describe('Variable to write'),
      source: z.enum(EXTRACT_SOURCES),
      path: z.string().optional().describe('json path, header name, or regex (group 1) for body'),
      scope: z.enum(EXTRACT_SCOPES).optional().describe('environment (default; globals when no environment is active) | collection | globals | runtime (this run only)'),
      enabled: z.boolean().optional(),
    })).optional().describe('save: variable extractions for this request (omit to keep the existing ones)'),
    variables: z.record(z.string(), z.string()).optional().describe('env: variables to write {name: value} (merged into the environment)'),
  },
  async (args, extra) => jtext(await collectionTool(args, { signal: extra?.signal })),
)

// ---------------------------------------------------------------- memory

/** 检索命中 → MCP 面紧凑视图（不含向量；长文本截到 400 字）。 */
function memoryHitView(hit) {
  const breakdown = hit?.scoreBreakdown || {}
  if (hit?.sourceType === 'memory') {
    const row = hit.memory || {}
    const value = String(row.value ?? '')
    return {
      sourceType: 'memory',
      id: hit.id,
      score: hit.score,
      scope: row.scope,
      key: row.key,
      kind: row.kind,
      memoryClass: row.memoryClass,
      evidence: row.evidence,
      value: value.slice(0, 400),
      truncated: value.length > 400,
      textLength: value.length,
      pinned: row.pinned === true,
      importance: row.importance,
      confidence: row.confidence,
      expiresAt: row.expiresAt == null || row.expiresAt === ''
        ? null
        : (typeof row.expiresAt === 'string' ? row.expiresAt : new Date(Number(row.expiresAt)).toISOString()),
      validFrom: row.validFrom == null || row.validFrom === ''
        ? null
        : (typeof row.validFrom === 'string' ? row.validFrom : new Date(Number(row.validFrom)).toISOString()),
      validTo: row.validTo == null || row.validTo === ''
        ? null
        : (typeof row.validTo === 'string' ? row.validTo : new Date(Number(row.validTo)).toISOString()),
      ...(row.notYetEffective ? { notYetEffective: true } : {}),
      scoreBreakdown: breakdown,
    }
  }
  const meta = hit?.meta || {}
  const text = String(meta.text ?? '')
  return {
    sourceType: 'workspace',
    id: hit?.id ?? null,
    chunkId: hit?.id ?? null,
    root: meta.root ?? null,
    file: meta.file,
    chunk: meta.chunkIndex,
    startLine: meta.startLine,
    endLine: meta.endLine,
    symbolName: meta.symbolName,
    symbolKind: meta.symbolKind,
    headingPath: meta.headingPath,
    language: meta.language,
    score: hit?.score,
    text: text.slice(0, 400),
    truncated: meta.truncated === true || text.length > 400,
    textLength: meta.textLength ?? text.length,
    contentHash: meta.contentHash ?? null,
    indexVersion: meta.indexVersion ?? null,
    indexedAt: meta.indexedAt ?? null,
    embed: meta.embed ?? null,
    mtime: meta.mtime ?? null,
    scoreBreakdown: breakdown,
  }
}

server.tool(
  'memory_index',
  mcpDescription('memory_index'),
  mcpShape('memory_index'),
  async (args) => jtext(await mem().indexWorkspaceAsync(args.path, {
    budgetMs: args.budgetMs,
    force: args.force === true,
    maxFileBytes: args.maxFileBytes,
    concurrency: args.concurrency,
  }))
)

server.tool(
  'memory_search',
  mcpDescription('memory_search'),
  mcpShape('memory_search'),
  async (args) => {
    const k = Math.min(Math.max(Math.round(args.k || 5), 1), 10)
    // 用带**索引新鲜度**的版本：命中可能来自索引快照，而源文件可能已变
    // （否则过期内容会被当成现状引用 —— 比"没命中"更危险）。与 DSH 面同源。
    const { hits, freshness, effectiveMode, requestedMode, fallbackReason } = await mem().searchDetailed(args.query, k, {
      domain: args.domain,
      scope: args.scope,
      kind: args.kind,
      memoryClass: args.memoryClass,
      pathPrefix: args.pathPrefix,
      rootDir: args.rootDir,
      language: args.language,
      includeExpired: args.includeExpired === true,
      mode: args.mode,
      maxPerFile: args.maxPerFile,
      mmrLambda: args.mmrLambda,
    })
    return jtext({
      embed: mem().embeddingStatus().embed,
      mode: effectiveMode,
      requestedMode,
      fallbackReason: fallbackReason ?? null,
      hits: hits.map(memoryHitView),
      freshness,
      freshnessNote: freshness.note,
    })
  }
)

server.tool(
  'memory_save',
  mcpDescription('memory_save'),
  mcpShape('memory_save'),
  async (args) => {
    try {
      const row = await mem().rememberAsync(args.key, args.value, args.scope, {
        kind: args.kind,
        memoryClass: args.memoryClass,
        reason: args.reason,
        evidence: args.evidence,
        ttlDays: args.ttlDays,
        importance: args.importance,
        confidence: args.confidence,
        tags: args.tags,
        pinned: args.pinned === true,
        supersedes: args.supersedes,
        notApplicableWhen: args.notApplicableWhen,
        dedupe: args.dedupe,
        anchorDates: args.anchorDates,
        validFrom: args.validFrom,
        validTo: args.validTo,
        source: producerNow(),
      })
      return jtext({ saved: true, ...row })
    } catch (e) {
      if (e.code) return jtext({ ok: false, state: e.unknown ? 'unknown' : 'failed', errorCode: e.code, error: e.message, retryable: e.retryable === true, retryAfterMs: e.retryAfterMs, writesApplied: e.writesApplied, unknown: e.unknown === true, incomplete: e.incomplete === true })
      return failure('memory_save rejected: ' + e.message, 'memory_save_rejected')
    }
  }
)

server.tool(
  'memory_recall',
  mcpDescription('memory_recall'),
  mcpShape('memory_recall'),
  async (args) => {
    if (!args.key && !args.id) {
      return jtext({ found: false, error: 'Either key or id is required for memory_recall' })
    }
    try {
      const v = await mem().recallAsync(args.key, args.scope, {
        id: args.id,
        includeHistory: args.includeHistory === true,
        touch: args.touch !== false,
        toFile: args.toFile === true,
        section: args.section,
        lines: args.lines,
        maxTokens: args.maxTokens,
      })
      // Flat shape: value is the stored string (or text for workspace chunk), not a nested row object.
      return jtext(v == null ? { found: false, ...(args.key ? { key: args.key } : {}), ...(args.id ? { id: args.id } : {}) } : { found: true, ...v })
    } catch (e) {
      return jtext({ found: false, ...(args.key ? { key: args.key } : {}), ...(args.id ? { id: args.id } : {}), error: e.message })
    }
  }
)

server.tool(
  'memory_status',
  mcpDescription('memory_status'),
  mcpShape('memory_status'),
  async () => jtext(await mem().statusAsync())
)

server.tool(
  'memory_forget',
  mcpDescription('memory_forget'),
  mcpShape('memory_forget'),
  async (args) => {
    try {
      const result = await mem().forgetAsync(args.key, args.scope || 'global', { hard: args.hard === true })
      return jtext({ forgotten: result.deleted > 0, deleted: result.deleted, archivedIds: result.archivedIds || [], hard: args.hard === true, key: args.key })
    } catch (error) {
      if (error.code) return jtext({ ok: false, state: error.unknown ? 'unknown' : 'failed', errorCode: error.code, error: error.message, retryable: error.retryable === true, retryAfterMs: error.retryAfterMs, writesApplied: error.writesApplied, unknown: error.unknown === true, incomplete: error.incomplete === true })
      return failure('memory_forget rejected: ' + error.message, 'memory_forget_rejected')
    }
  }
)

server.tool(
  'memory_list',
  mcpDescription('memory_list'),
  mcpShape('memory_list'),
  async (args) => {
    const status = args.status === 'all' ? null : (args.status || 'active')
    const memories = await mem().listMemoriesAsync({
      scope: args.scope,
      kind: args.kind,
      memoryClass: args.memoryClass,
      tag: args.tag,
      status,
      includeExpired: args.includeExpired === true,
      limit: args.limit,
      offset: args.offset,
      now: Date.now(),
    })
    return jtext({
      count: memories.length,
      memories: memories.map((row) => ({
        id: row.id,
        scope: row.scope,
        key: row.key,
        value: row.value,
        kind: row.kind,
        memoryClass: row.memoryClass,
        evidence: row.evidence,
        notApplicableWhen: row.notApplicableWhen,
        reason: row.reason,
        tags: row.tags,
        importance: row.importance,
        confidence: row.confidence,
        pinned: row.pinned,
        status: row.status,
        validFrom: row.validFrom,
        validTo: row.validTo,
        ...(row.notYetEffective ? { notYetEffective: true } : {}),
        expiresAt: row.expiresAt,
        expired: row.expired,
        updatedAt: row.updatedAt,
        accessCount: row.accessCount,
      })),
    })
  }
)

server.tool(
  'memory_context',
  mcpDescription('memory_context'),
  mcpShape('memory_context'),
  async (args) => jtext(await mem().assembleContextAsync({
    scope: args.scope || 'global',
    query: args.query || '',
    tokenBudget: args.tokenBudget ?? 1200,
    includeGlobal: args.includeGlobal !== false,
  }))
)

server.tool(
  'memory_vectorize_pending',
  mcpDescription('memory_vectorize_pending'),
  mcpShape('memory_vectorize_pending'),
  async (args) => jtext({
    ...(await mem().processPendingSemanticEmbeddingsAsync({
      limit: args.limit ?? 50,
      budgetMs: args.budgetMs ?? 30000,
    })),
    embed: mem().memoryEmbed.label,
  })
)

server.tool(
  'memory_consolidate',
  mcpDescription('memory_consolidate'),
  mcpShape('memory_consolidate'),
  async (args) => jtext(await mem().consolidateAsync({
    scope: args.scope,
    dryRun: args.dryRun !== false,
    pruneExpiredDays: args.pruneExpiredDays,
    duplicateThreshold: args.duplicateThreshold,
  }))
)

// ---------------------------------------------------------------- memory:// MCP resources (read-only)
// 提炼自 basic-memory #1394：为支持 MCP Resources 的客户端直接暴露只读 memory:// URI 视图与自动生成手册。
if (toolAllowed('memory_status', _toolProfile)) {
  const safeClean = (s) => stripLoneSurrogates(redactSensitive(String(s ?? '')))

  server.registerResource(
    'memory-status',
    'memory://status',
    {
      title: 'dsh-memory Store Status',
      description: 'Read-only SQLite + FTS5 + vector store health, counts, and embedding data-flow endpoints.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(await mem().statusAsync(), null, 2),
      }],
    }),
  )

  server.registerResource(
    'memory-manual',
    'memory://man',
    {
      title: 'dsh-memory Auto-Generated Tool Manual',
      description: 'Schema-generated SYNOPSIS signatures, 4-hint safety annotations, and parameter reference for all memory_* tools.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: 'text/markdown',
        text: renderDomainManual({ prefix: 'memory_', lang: 'en' }),
      }],
    }),
  )

  server.registerResource(
    'memory-tool-manual',
    new ResourceTemplate('memory://man/{tool}', { list: undefined }),
    {
      title: 'Single Tool SYNOPSIS Manual',
      description: 'Schema-generated SYNOPSIS and safety hints for any registered tool (e.g. memory://man/memory_recall).',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const rawTool = decodeURIComponent(String(variables?.tool || '').trim())
      const all = new Set(registryToolNames())
      const target = all.has(rawTool)
        ? rawTool
        : (all.has('memory_' + rawTool) ? ('memory_' + rawTool) : null)
      const text = target
        ? renderToolManual(target, { lang: 'en' })
        : `# Tool Not Found: \`${safeClean(rawTool)}\`\n\nAvailable memory tools: ${[...all].filter((n) => n.startsWith('memory_')).join(', ')}`
      return {
        contents: [{
          uri: uri.href,
          mimeType: 'text/markdown',
          text,
        }],
      }
    },
  )

  server.registerResource(
    'memory-context',
    new ResourceTemplate('memory://context/{scope}', { list: undefined }),
    {
      title: 'Working Memory Context by Scope',
      description: 'Token-budgeted working memory Markdown assembled across Tier 1 (pinned/convention/pitfall/procedural) and active cognitive memories.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const scope = decodeURIComponent(String(variables?.scope || 'global').trim()) || 'global'
      const assembled = await mem().assembleContextAsync({
        scope,
        tokenBudget: 1600,
        includeGlobal: true,
      })
      return {
        contents: [{
          uri: uri.href,
          mimeType: 'text/markdown',
          text: assembled.text ? safeClean(assembled.text) : `[dsh-memory] No active memories for scope=${safeClean(scope)}.`,
        }],
      }
    },
  )

  server.registerResource(
    'memory-export',
    new ResourceTemplate('memory://export/{scope}', { list: undefined }),
    {
      title: 'Markdown Export Handbook by Scope',
      description: 'Human-readable Markdown memory export (use scope="all" for all scopes) with supersede history and read-side redaction.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const rawScope = decodeURIComponent(String(variables?.scope || 'all').trim()) || 'all'
      const exported = await mem().exportMarkdownAsync({
        scope: rawScope === 'all' ? undefined : rawScope,
        includeArchived: false,
        includeHistory: true,
        writeFile: false,
      })
      return {
        contents: [{
          uri: uri.href,
          mimeType: 'text/markdown',
          text: safeClean(exported.markdown),
        }],
      }
    },
  )

  server.registerResource(
    'memory-item',
    new ResourceTemplate('memory://item/{scope}/{key}', { list: undefined }),
    {
      title: 'Single Cognitive Memory Item',
      description: 'Read-only inspection (touch=false, includeHistory=true) of an active cognitive memory by scope and key.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const scope = decodeURIComponent(String(variables?.scope || 'global').trim()) || 'global'
      const key = decodeURIComponent(String(variables?.key || '').trim())
      const row = key
        ? await mem().recallAsync(key, scope, { touch: false, includeHistory: true })
        : null
      const sanitized = row
        ? {
            found: true,
            ...row,
            value: safeClean(row.value),
            reason: row.reason ? safeClean(row.reason) : row.reason,
            evidence: typeof row.evidence === 'string' ? safeClean(row.evidence) : row.evidence,
            notApplicableWhen: row.notApplicableWhen ? safeClean(row.notApplicableWhen) : row.notApplicableWhen,
            ...(Array.isArray(row.history)
              ? {
                  history: row.history.map((h) => ({
                    ...h,
                    value: safeClean(h.value),
                    reason: h.reason ? safeClean(h.reason) : h.reason,
                  })),
                }
              : {}),
          }
        : { found: false, scope, key }
      return {
        contents: [{
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(sanitized, null, 2),
        }],
      }
    },
  )
}

// ---------------------------------------------------------------- build status
// build_run reported results but there was no way to re-read them, so an agent that lost the
// output (compaction, a long gap) had to re-run a build just to see it.

server.tool(
  'build_status',
  mcpDescription('build_status'),
  mcpShape('build_status'),
  async (args) => jtext(bld().status({ runId: args.runId, jobId: args.jobId }))
)

server.tool(
  'build_errors',
  mcpDescription('build_errors'),
  mcpShape('build_errors'),
  async (args) => jtext(await bld().errorsOfLast({ runId: args.runId, jobId: args.jobId }))
)

server.tool(
  'build_compile_check',
  mcpDescription('build_compile_check'),
  mcpShape('build_compile_check'),
  async (args) => {
    // ⚠ F-051：`bld().config` 是**对象**（`makeBuilder` 返回 `{ config: c, … }`），不是函数。
    //   这里原来的写法是 `bld().config ? bld().config() : {}` —— 守卫判的是**真值**而不是**是不是函数**，
    //   对象恒为真 ⇒ 照样抛 `TypeError`。**守卫必须判类型**：`typeof x === 'function'`。
    const c = bld().config
    const cfg = typeof c === 'function' ? c() : (c || {})
    const root = args.repoRoot || cfg.clientRoot || cfg.repoRoot || undefined
    return jtext(checkCompileMembership(args.file, { projectPath: args.project, repoRoot: root }))
  }
)

// E3 / F-042（2026-09-12 r36）：**"统一 health 工具"是一个 P0 能力缺口**，不是"校验没找到"。
//   两个互相隔离的黑盒 agent 独立要过同一个东西：工具描述里散落着 DSH_HANG_SRC_ROOT /
//   DSH_PERF_SYMBOL_PATH / DSH_UI_CLIENT_EXE / "需管理员"等硬前提，**却没有任何工具能查其当前值**。
//   后果很具体：源码根没配 ⇒ 只能给方法名、给不出 文件:行号 —— 而用户最想要的就是那一行。
server.tool(
  'toolchain_status',
  mcpDescription('toolchain_status'),
  mcpShape('toolchain_status'),
  async (args) => jtext(await toolchainStatusAsync({ deep: args?.deep === true, fresh: args?.fresh === true }))
)

// ---------------------------------------------------------------- api capture

const captureStatusCache = createCaptureStatusCache({ fetchStatus: async () => {
  const response = await captureHostRequest('GET', '/capture/status')
  if (!response.ok) throw new Error(response.error || 'capture status unavailable')
  return response
} })

/** 配置的客户端进程名（实时日志记录的 process）；查不到 = ''（只影响 process 条件对实时记录的匹配）。 */
async function captureRealtimeProcess() {
  try {
    const name = await realtimeProcessName()
    return typeof name === 'string' ? name : ''
  } catch {
    return ''
  }
}

const optionalText = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** filter / conditions 用不了：回一条能照着改的工具结果（isError），不抛栈；其它错误原样抛给外层。 */
function captureFilterRefusal(error, args) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  if (code === 'FILTER_NOT_FOUND') {
    const available = Array.isArray(error.available) ? error.available.map((n) => String(n)) : []
    const shown = available.slice(0, 50)
    const name = optionalText(args.filter) ?? ''
    return {
      ok: false,
      errorCode: 'FILTER_NOT_FOUND',
      error: `没有名为「${name}」的已保存过滤器（filter 要写面板「过滤器」里保存的名称或 id），这次没有查询。` +
        (available.length > 0
          ? `现有 ${available.length} 个：${shown.map((n) => '「' + n + '」').join('、')}${available.length > shown.length ? ' …' : ''}`
          : '现在一个已保存的过滤器都没有：改用 conditions 直接写条件，或先在面板「过滤器」里保存一个。'),
      filter: name,
      available,
    }
  }
  if (code === 'FILTER_INVALID') {
    return {
      ok: false,
      errorCode: 'FILTER_INVALID',
      error: '过滤条件不合法，这次没有查询：' + String(error.message ?? error),
      hint: '条件格式：{"mode":"all","conditions":[{"field":"process","op":"regex","value":"<客户端进程名>|CefSharp"}]}；字段 / 运算符 / 上限见本工具 conditions 参数的说明。',
    }
  }
  return null
}

server.tool(
  'capture_query',
  mcpDescription('capture_query'),
  mcpShape('capture_query'),
  async (args) => {
    // **新鲜度 + 调用方归因必须一起给**（2026-09-11 第十轮自查）：
    //   这段诚实性逻辑原来只写在 DSH 插件的 api_capture_query 里，MCP 面（agent 最常用的那个）
    //   只回 total/returned/items —— 于是"引擎没在跑 = 你看到的是历史数据"和
    //   "调用方归因根本没有生产者（F-004）"这两件事，在 MCP 面上完全不可见。
    //   现在三个面（插件工具 / 面板路由 / MCP）共用同一个 lib/query-view.mjs。
    //
    // 自定义过滤器：filter=面板「过滤器」里保存的预设（名称或 id），conditions=条件 JSON；两者 AND，再与其它参数 AND。
    // 空白的 filter / conditions 当没给（MCP 客户端常把没填的可选参数发成 ""）。
    const filter = optionalText(args.filter)
    const conditionsText = optionalText(args.conditions)
    // 进程名只有带了自定义过滤器才用得上（首次取值可能要读一次注册表）：不带过滤器的查询不为它付这次代价
    const realtimeProcess = filter !== undefined || conditionsText !== undefined ? await captureRealtimeProcess() : ''
    let resolved
    let snapshot
    try {
      // 过滤器是所有客户端共用的状态：在捕获根目录（stateDir），不在当前客户端的记录目录
      resolved = await resolveQueryConditions({ filter, conditions: conditionsText }, { dir: stateDir(), realtimeProcess })
      // 游标（nextCursor）绑定条件的规范签名（capture-store 的 queryKey 用 filterSignature，忽略每次新补的随机 id）⇒ 内联条件也能翻页。
      // 没有条件时两项都不传：查询键与不带过滤器的旧查询完全一样。
      const conditions = resolved && Array.isArray(resolved.conditions) && resolved.conditions.length > 0 ? resolved.conditions : undefined
      snapshot = await queryCaptureAsync({ ...args, conditions, realtimeProcess: conditions === undefined ? undefined : realtimeProcess })
    } catch (error) {
      const refused = captureFilterRefusal(error, args)
      if (refused !== null) return jtext(refused)
      throw error
    }
    const filterApplied = resolved && Array.isArray(resolved.applied) ? resolved.applied : []
    const page = snapshot.page
    // 捕获引擎跑在**宿主进程**里，MCP 进程看不到它 —— 但宿主开了回环路由，可以直接问。
    // 问不到就保持 null（"未知"），绝不猜成"没在跑"或"在跑"。
    const hostStatus = await captureStatusCache.get({ fresh: args.fresh === true })
    const view = buildQueryView({ records: page && page.items, summary: snapshot.summary, status: hostStatus.value, callerFilter: String(args.caller ?? ''), retention: snapshot.retention })
    view.freshness.hostStatus = { ...hostStatus, value: undefined }
    // 多客户端捕获库：说清查的是哪个客户端的记录；宿主（面板）用的捕获根目录和本进程不一致时明说 —— 那样查到的就不是面板上那份
    const localClient = captureClientInfo()
    const hostClient = hostStatus.value !== null && typeof hostStatus.value === 'object' && hostStatus.value.captureClient !== null && typeof hostStatus.value.captureClient === 'object'
      ? hostStatus.value.captureClient : null
    const storeMismatch = hostClient !== null && typeof hostClient.stateDir === 'string' && !sameDir(hostClient.stateDir, localClient.stateDir)
      ? `⚠ 宿主（面板）用的捕获根目录是 ${hostClient.stateDir}，本进程读的是 ${localClient.stateDir}：两处配置不一致（宿主取启动脚本里的 DSH_API_CAPTURE_STORE，本进程取 ~/.dsh-agent-toolchain/env.json），这里查到的不是面板上那份记录。把两处改成同一个目录后重开会话。`
      : null
    return jtext({
      // 实际生效的自定义过滤器排在最前：结果被按长度截断时丢的是末尾，"这批记录是按什么筛出来的"不能丢
      ...(filterApplied.length > 0 ? { filterApplied } : {}),
      ...(storeMismatch !== null ? { storeMismatch } : {}),
      ...(localClient.configured ? { captureClient: { client: localClient.client, mode: localClient.mode, recordsDir: localClient.recordsDir } } : {}),
      ...page,
      ...view,
      timing: snapshot.timing,
      revision: snapshot.summary.revision,
      complete: snapshot.complete,
      freshnessNote: storeMismatch !== null ? `${storeMismatch}\n${freshnessNote(view.freshness)}` : freshnessNote(view.freshness),
      callerAttributionNote: callerAttributionNote(view.callerAttribution),
      // 「没读到」≠「没有」：库被裁剪过时必须说清，否则 0 条会被读成"这段时间没这种调用"。
      retentionNote: retentionNote(view.retention),
    })
  }
)

/**
 * 捕获控制面复用一个共享引擎：独立伴随服务或原 DSH 宿主，通过回环路由访问。
 *
 * 为什么不自己起一个引擎：那会变成**第二个引擎同时 tail 同一个日志** ⇒ 每条记录进库两次，
 * 而面板上的"重复请求/调用次数"会整体翻倍（这正是 r38 里我差点误判成"客户端重复发请求"的形态）。
 * 所以这里只做**转发**，并如实区分"宿主没应答"与"宿主动手失败"。
 */
async function hostCapture(method, path, body, timeoutMs = null) {
  const result = await captureHostRequest(method, path, body, timeoutMs)
  if (result.ok && (path === '/capture/start' || path === '/capture/stop')) captureStatusCache.invalidate()
  return result
}

/**
 * mock 规则 / 透明拦截 / 全局弱网：动作语义在 plugins/dsh-api-visualizer/lib/intercept-control.mjs（与 DSH 面同一份），
 * 这里只是"走宿主回环路由"的传输层 —— 规则与拦截都活在宿主进程里，MCP 进程绝不自己起第二个引擎。
 * 单条规则的增删改 / 启停走 POST /proxy/rules/op，只传这一条：不再把整张表连同每条 mock 正文来回搬
 * （大正文曾让整表写入撑爆路由上限、被误报成"连不上宿主"）。
 * 透明拦截的启停要跑 PowerShell 改 hosts（未提权时还要等用户点 UAC），给足 180 s；
 * 状态带 deep（根证书信任 / 安全网任务各起一次 PowerShell），给 30 s。
 * 规则导出 / 导入读写的是宿主机器上的 .json 文件（与本进程同机，路径照传），导入要逐条校验整份文件：给 30 s。
 */
const hostInterceptApi = {
  getRules: () => hostCapture('GET', '/proxy/rules', null),
  setRules: (rules, opts) => hostCapture('POST', '/proxy/rules', {
    rules,
    ...(opts && opts.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
  }),
  ruleOp: (a) => hostCapture('POST', '/proxy/rules/op', a ?? {}),
  getRule: (id) => hostCapture('GET', '/proxy/rules/item?id=' + encodeURIComponent(String(id ?? '')), null),
  quickRule: (a) => hostCapture('POST', '/proxy/rules/quick', a ?? {}),
  exportRules: (a) => hostCapture('POST', '/proxy/rules/export-file', a ?? {}, 30000),
  importRules: (a) => hostCapture('POST', '/proxy/rules/import', a ?? {}, 30000),
  interceptStatus: (opts) => hostCapture('GET', '/proxy/intercept/status?deep=1' + (opts && opts.fresh === true ? '&fresh=1' : ''), null, 30000),
  interceptStart: (a) => hostCapture('POST', '/proxy/intercept/start', a ?? {}, 180000),
  interceptStop: (a) => hostCapture('POST', '/proxy/intercept/stop', a ?? {}, 180000),
  suggest: () => hostCapture('GET', '/proxy/intercept/suggest', null, 30000),
  getNetsim: () => hostCapture('GET', '/proxy/netsim', null),
  setNetsim: (c) => hostCapture('POST', '/proxy/netsim', c ?? {}),
}

// face:'mcp' —— 返回里提示的后续调用写 MCP 面的名字（capture_*）；DSH 面（index.js）传 'dsh'，写 api_capture_*。
server.tool(
  'capture_rules',
  mcpDescription('capture_rules'),
  mcpShape('capture_rules'),
  async (args) => jtext(await runInterceptTool('capture_rules', args, hostInterceptApi, { face: 'mcp' }))
)

server.tool(
  'capture_intercept',
  mcpDescription('capture_intercept'),
  mcpShape('capture_intercept'),
  async (args) => jtext(await runInterceptTool('capture_intercept', args, hostInterceptApi, { face: 'mcp' }))
)

server.tool(
  'capture_netsim',
  mcpDescription('capture_netsim'),
  mcpShape('capture_netsim'),
  async (args) => jtext(await runInterceptTool('capture_netsim', args, hostInterceptApi, { face: 'mcp' }))
)

server.tool(
  'capture_start',
  mcpDescription('capture_start'),
  mcpShape('capture_start'),
  async (args) => {
    const r = await hostCapture('POST', '/capture/start', { logPath: args.logPath, replay: args.replay === true })
    return jtext(r)
  }
)

server.tool(
  'capture_stop',
  mcpDescription('capture_stop'),
  mcpShape('capture_stop'),
  async () => jtext(await hostCapture('POST', '/capture/stop', {}))
)

server.tool(
  'capture_status',
  mcpDescription('capture_status'),
  mcpShape('capture_status'),
  async (args) => {
    const sampleSeconds = Math.min(Math.max(Number(args?.sampleSeconds) || 0, 0), 600)
    const snap = async () => {
      const s = await hostCapture('GET', '/capture/status', null)
      let realtimeCount = null
      try { realtimeCount = readAll().filter((x) => (x.source ?? '') === 'realtime').length } catch { /* null = 拿不到 */ }
      return { ts: Date.now(), emitted: Number(s.counters?.emitted) || 0, startedAt: Number(s.startedAt) || null, realtimeCount }
    }
    let integrityFromSample
    if (sampleSeconds > 0) {
      const before = await snap()
      await new Promise((r) => setTimeout(r, sampleSeconds * 1000))
      const after = await snap()
      integrityFromSample = sampleDeltaVerdict(before, after)
    }
    const r = await hostCapture('GET', '/capture/status', null)
    // summary 与 integrity 都**自己算一遍**：宿主可能是**旧代码**（不热加载），它的路由里没有这两项。
    // integrity（"引擎说 emit N 条，库里却多了 2N 行"）尤其重要 —— 它决定"面板里的调用次数能不能信"。
    let integrity = r.integrity
    if (integrity === undefined && Number(r.startedAt) > 0) {
      try {
        const startedAt = Number(r.startedAt)
        const realtimeSinceStart = readAll().filter((x) => (x.source ?? '') === 'realtime' && (Number(x.ts) || 0) >= startedAt - 1000).length
        integrity = doubleWriteVerdict({ emitted: Number(r.counters?.emitted) || 0, realtimeSinceStart })
      } catch { integrity = undefined }
    }
    const merged = { ...r, ...(integrity !== undefined ? { integrity } : {}) }
    const out = { ...merged, ...(integrityFromSample !== undefined ? { integrity: integrityFromSample, sampledSeconds: sampleSeconds } : {}) }
    const note = out.integrity && out.integrity.note ? '\n' + out.integrity.note : ''
    return jtext({ ...out, summary: summarizeCapture(out) + note })
  }
)

server.tool(
  'capture_append',
  mcpDescription('capture_append'),
  // records 复杂参数保持内联；放在 mcpShape 展开**之前**以复现原 properties 顺序（records, runId）。
  { records: z.array(z.object({ method: z.string(), url: z.string(), ts: z.number().optional() }).passthrough()).describe('Records: method+url required; ts/status/durationMs/reqBody/resBody/note/caller optional. Bodies ≤ 2MB. ts = when the call happened (epoch ms) — required in practice when importing/replaying HISTORICAL traffic, otherwise it is stored as NOW and the timeline shifts.'), ...mcpShape('capture_append') },
  async (args) => jtext(appendRecords(args.records, { runId: args.runId }))
)

server.tool(
  'perf_clean',
  mcpDescription('perf_clean'),
  mcpShape('perf_clean'),
  async (args) => jtext(cleanEvidence({ dir: prf().evidenceDir(), confirm: args.confirm === true, planId: args.planId, what: args.what, keepDays: args.keepDays }))
)

server.tool('dev_status', mcpDescription('dev_status'), mcpShape('dev_status'),
  async (args, extra) => jtext(await development.status(args, { signal: extra?.signal })))
server.tool('dev_csharp', mcpDescription('dev_csharp'), mcpShape('dev_csharp'),
  async (args, extra) => jtext(await development.csharp({ repoRoot: args.repoRoot, file: args.file, operation: args.operation, line: args.line, character: args.character, timeoutMs: args.timeoutMs }, { signal: extra?.signal })))
server.tool('dev_logs', mcpDescription('dev_logs'), mcpShape('dev_logs'),
  async (args, extra) => jtext(await development.logs({ file: args.file, timeText: args.timeText, timezone: args.timezone, maxLines: args.maxLines }, { signal: extra?.signal })))
server.tool('dev_skills', mcpDescription('dev_skills'), mcpShape('dev_skills'),
  async (args, extra) => jtext(await development.skills({ query: args.query, name: args.name, limit: args.limit }, { signal: extra?.signal })))
server.tool('dev_read', mcpDescription('dev_read'), mcpShape('dev_read'),
  async (args, extra) => jtext(await development.read({ repoRoot: args.repoRoot, file: args.file, encoding: args.encoding, offset: args.offset, limit: args.limit }, { signal: extra?.signal })))
server.tool('dev_edit', mcpDescription('dev_edit'), mcpShape('dev_edit'),
  async (args, extra) => jtext(await development.edit({ repoRoot: args.repoRoot, file: args.file, encoding: args.encoding, oldText: args.oldText, newText: args.newText, expectedHash: args.expectedHash, replaceAll: args.replaceAll, allowWrite: args.allowWrite }, { signal: extra?.signal })))

server.tool('dev_docs_search', mcpDescription('dev_docs_search'), mcpShape('dev_docs_search'),
  async (args, extra) => jtext(await recommended.docsSearch({ libraryName: args.libraryName, query: args.query }, { signal: extra?.signal })))
server.tool('dev_docs_read', mcpDescription('dev_docs_read'), mcpShape('dev_docs_read'),
  async (args, extra) => jtext(await recommended.docsRead({ libraryId: args.libraryId, query: args.query, language: args.language }, { signal: extra?.signal })))
server.tool('dev_vision_diff', mcpDescription('dev_vision_diff'), mcpShape('dev_vision_diff'),
  async (args, extra) => jtext(await recommended.vision({ before: args.before, after: args.after, threshold: args.threshold, ignoreJson: args.ignoreJson, label: args.label }, { signal: extra?.signal })))
server.tool('dev_plugin_check', mcpDescription('dev_plugin_check'), mcpShape('dev_plugin_check'),
  async (args, extra) => jtext(await recommended.precheck({ spec: args.spec }, { signal: extra?.signal })))

const previousClose = server.server.onclose
server.server.onclose = () => {
  previousClose?.()
  void development.close().catch(error => console.error('Development shutdown failed: ' + error.message))
  void recommended.close().catch(error => console.error('Recommended tools shutdown failed: ' + error.message))
}

// ---------------------------------------------------------------- boot

const transport = new StdioServerTransport()
await server.connect(transport)
