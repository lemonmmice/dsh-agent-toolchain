/**
 * W2（第一块）—— 工具调用追踪（structured tool dispatch trace）。
 * 见 CODEX-STEAL-ANALYSIS-20260916.md「第二部分 W2」。
 *
 * 抄 Codex `call_trace.rs` 的纪律：每次工具调用记一条结构化轨迹，但**只记**
 * 工具名 / runId / 起止时间 / ok / errorCode —— **绝不记参数或输出**（其中可能有
 * 手机号、验证码、token、下单参数）。用来回答"这次任务里哪些工具被调过、各自多久、
 * 成没成"，把散落各处的调用关联到一个 runId 上。
 *
 * 约束：
 *   1) 默认关（env DSH_TOOL_TRACE 未开 → wrap 原样返回 handler，零开销、零回归）。
 *   2) 永不影响工具本身：写轨迹失败被吞掉；handler 抛出的错误**原样重抛**（先记后抛）。
 *   3) 隐私安全：记录字段是固定白名单，errorCode 只取 error.code/name（不含自由文本 message）。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const VOLATILE_DIGEST_KEYS = new Set([
  'ts',
  'timestamp',
  'startedAt',
  'finishedAt',
  'elapsedMs',
  'loadMs',
  'sweepMs',
  'durationMs',
  'timing',
  'loopWarning',
  'loopMeta',
])

function stableCanonicalize(value, depth = 0, dropVolatile = false) {
  if (depth > 8) return '[depth]'
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => stableCanonicalize(item, depth + 1, dropVolatile))
  }
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue
    if (dropVolatile && VOLATILE_DIGEST_KEYS.has(key)) continue
    out[key] = stableCanonicalize(value[key], depth + 1, dropVolatile)
  }
  return out
}

/**
 * 计算工具入参的隐私安全规范化摘要（SHA-256 前 16 位十六进制）：
 * 绝不落盘明文参数（保护手机号/验证码/token/下单字段），同时为 StuckDetector 与事件流回放提供确定性指纹。
 */
export function canonicalArgsHash(args) {
  try {
    const normalized = args && typeof args === 'object' ? stableCanonicalize(args, 0, false) : {}
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16)
  } catch {
    return '0000000000000000'
  }
}

/** MCP 结果 → ok？本仓 jtext() 在 ok:false / verdict:fail 时置 isError，这里据此判定。 */
export function resultOk(result) {
  return !(result && typeof result === 'object' && result.isError === true)
}

/** 从 error 取一个短代码（不带自由文本，避免把路径/密钥写进轨迹）。 */
export function errorCodeOf(e) {
  const candidate = e && (e.code || e.name)
  return safeErrorCode(candidate) || 'Error'
}

function safeErrorCode(value) {
  const code = typeof value === 'string' ? value : ''
  return /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(code) ? code : null
}

function resultErrorCode(result) {
  if (!result || typeof result !== 'object') return null
  return safeErrorCode(result.errorCode) || safeErrorCode(result.code) || null
}

function safeRunId(value) {
  return typeof value === 'string' && /^[\w.-]{1,160}$/.test(value) ? value : null
}

function safeAgentTurn(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  return text && /^[\w.:/-]{1,160}$/.test(text) ? text : null
}

/**
 * 从 MCP 工具返回值中提取隐私安全的观测摘要（不保存正文，仅提取状态、进度指纹与去抖后的 SHA-256 resultDigest）。
 */
export function extractResultObservation(result) {
  const ok = resultOk(result)
  if (!result || typeof result !== 'object') {
    return {
      ok,
      runId: null,
      jobId: null,
      state: null,
      errorCode: null,
      resultDigest: createHash('sha256').update(String(result)).digest('hex').slice(0, 16),
      progressToken: null,
      inProgress: false,
    }
  }
  const candidates = [result.structuredContent, result]
  const text = result.content?.find((block) => block?.type === 'text' && typeof block.text === 'string')?.text
  let parsedTextObj = null
  if (text && text.length <= 1024 * 1024) {
    try {
      parsedTextObj = JSON.parse(text)
      candidates.push(parsedTextObj)
    } catch {}
  }

  let runId = null
  let jobId = null
  let errorCode = null
  let state = null
  let inProgress = false
  const progressParts = []

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    runId ||= safeRunId(candidate.runId)
    jobId ||= safeRunId(candidate.jobId)
    errorCode ||= resultErrorCode(candidate)
    if (!state && typeof candidate.state === 'string' && /^[\w.-]{1,40}$/.test(candidate.state)) {
      state = candidate.state
    }
    if (
      candidate.state === 'running' ||
      candidate.state === 'queued' ||
      candidate.running === true ||
      candidate.taskJob === true ||
      candidate.stoppedBy === 'budget'
    ) {
      inProgress = true
    }
    for (const pKey of [
      'state', 'status', 'processedFiles', 'remainingFiles', 'bytes', 'totalLines',
      'count', 'completedRounds', 'pid', 'exitCode', 'updatedAt',
    ]) {
      if (candidate[pKey] !== undefined && candidate[pKey] !== null && (typeof candidate[pKey] === 'number' || typeof candidate[pKey] === 'string' || typeof candidate[pKey] === 'boolean')) {
        progressParts.push(`${pKey}=${String(candidate[pKey]).slice(0, 48)}`)
      }
    }
    if (candidate.counters && typeof candidate.counters === 'object' && candidate.counters.emitted !== undefined) {
      progressParts.push(`emitted=${candidate.counters.emitted}`)
    }
  }

  const basis = parsedTextObj
    ? JSON.stringify(stableCanonicalize(parsedTextObj, 0, true))
    : (typeof text === 'string' ? text : JSON.stringify(stableCanonicalize(result.structuredContent ?? { isError: result.isError === true }, 0, true)))
  const resultDigest = createHash('sha256').update(basis).digest('hex').slice(0, 16)
  const progressToken = progressParts.length > 0 ? [...new Set(progressParts)].sort().join('|') : null

  return {
    ok,
    runId,
    jobId,
    state,
    errorCode,
    resultDigest,
    progressToken,
    inProgress,
  }
}

/**
 * server.tool(...) 的参数里，最后一个是 handler（本仓固定 4 参：name, desc, schema, handler；
 * 但 SDK 还支持 2/3/5 参重载）。就地把最后一个函数参数换成包裹版，返回同一个 args 数组。
 * 单独导出以便离线验证覆盖各种 arity。
 */
export function wrapToolArgs(args, wrap) {
  const i = args.length - 1
  if (i >= 0 && typeof args[i] === 'function') {
    const name = typeof args[0] === 'string' ? args[0] : '(anon)'
    args[i] = wrap(name, args[i])
  }
  return args
}

/**
 * @param {object} o
 * @param {boolean} o.enabled  轨迹落盘开关（DSH_TOOL_TRACE）
 * @param {string}  [o.dir]    轨迹目录（默认写 tool-trace.jsonl 到此）
 * @param {() => number} [o.now]  可注入时钟（校验用）
 * @param {(rec: object) => void} [o.sink]  可注入落地（校验用；默认追加 JSONL）
 * @param {object}  [o.stuckDetector]  可选：轮询免疫的两阶段死循环检测器（即使 enabled=false 也可在内存中生效）
 * @param {() => object|undefined} [o.getContext]  可选：读取当前调用的 AsyncLocalStorage 上下文（如 agentTurn）
 */
export function makeToolTrace({ enabled, dir, now = () => Date.now(), sink, stuckDetector = null, getContext = null } = {}) {
  const on = !!enabled
  const guard = stuckDetector && stuckDetector.enabled !== false ? stuckDetector : null
  let seq = 0
  const write = sink || ((rec) => {
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'tool-trace.jsonl'), JSON.stringify(rec) + '\n')
    } catch { /* 轨迹写不进去绝不能改变工具结论 */ }
  })

  function wrap(name, handler) {
    if (!on && !guard) return handler // 轨迹与死循环检测均关：透明直通
    return async (...a) => {
      const startedAt = now()
      const currentSeq = ++seq
      const eventId = `evt_${currentSeq}`
      const argsHash = canonicalArgsHash(a[0])
      const agentTurn = safeAgentTurn(getContext?.(a[1])?.agentTurn)
      let runId = safeRunId(a[0]?.runId)
      let jobId = safeRunId(a[0]?.jobId)

      if (guard) {
        const pre = guard.preflight(name, argsHash)
        if (pre && pre.stage === 'circuit_break') {
          if (on) {
            try {
              write({
                v: 1,
                seq: currentSeq,
                eventId,
                agentTurn,
                tool: name,
                argsHash,
                resultDigest: null,
                state: 'stuck',
                inProgress: false,
                runId,
                jobId,
                startedAt,
                finishedAt: startedAt,
                ms: 0,
                ok: false,
                errorCode: 'STUCK_LOOP_DETECTED',
                loopStage: 'circuit_break',
                loopPattern: pre.pattern,
              })
            } catch { /* ignore */ }
          }
          return pre.response
        }
      }

      let ok = true
      let errorCode = null
      let resultDigest = null
      let state = null
      let inProgress = false
      let loopStage = null
      let loopPattern = null
      try {
        const rawRes = await handler(...a)
        const obs = extractResultObservation(rawRes)
        ok = obs.ok
        runId = obs.runId || runId
        jobId = obs.jobId || jobId
        state = obs.state
        inProgress = obs.inProgress
        resultDigest = obs.resultDigest
        if (!ok) errorCode = obs.errorCode

        if (guard) {
          const inspected = guard.recordAndInspect({
            tool: name,
            argsHash,
            ok,
            errorCode,
            resultDigest,
            progressToken: obs.progressToken,
            inProgress,
            result: rawRes,
          })
          loopStage = inspected.stage
          loopPattern = inspected.pattern
          return inspected.result
        }
        return rawRes
      } catch (e) {
        ok = false
        errorCode = errorCodeOf(e)
        if (guard) {
          guard.recordAndInspect({
            tool: name,
            argsHash,
            ok: false,
            errorCode,
            resultDigest: null,
            progressToken: null,
            inProgress: false,
            result: null,
          })
        }
        throw e // 先记（finally）后重抛，绝不吞掉工具错误
      } finally {
        if (on) {
          const finishedAt = now()
          // 任何 sink（默认 JSONL 或注入的）抛错都不能改变工具结论 —— 兜在调用点。
          try {
            write({
              v: 1,
              seq: currentSeq,
              eventId,
              agentTurn,
              tool: name,
              argsHash,
              resultDigest,
              state,
              inProgress,
              runId,
              jobId,
              startedAt,
              finishedAt,
              ms: finishedAt - startedAt,
              ok,
              errorCode,
              ...(loopStage ? { loopStage, loopPattern } : {}),
            })
          } catch { /* 轨迹绝不能拖垮工具 */ }
        }
      }
    }
  }

  return { enabled: on, stuckGuardEnabled: Boolean(guard), wrap }
}

/**
 * 解析并汇总 `tool-trace.jsonl` 事件流（供事后复盘与 Harness² 轨迹比对使用）。
 */
export function readToolTraceEvents(fileOrText) {
  let content = String(fileOrText ?? '')
  if (content && !content.trim().startsWith('{') && existsSync(content)) {
    content = readFileSync(content, 'utf8')
  }
  const events = []
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try { events.push(JSON.parse(trimmed)) } catch { /* skip malformed line */ }
  }
  return events
}

export function summarizeToolTrace(events = []) {
  const list = Array.isArray(events) ? events : []
  const byTool = {}
  let errorCount = 0
  let nudgeCount = 0
  let circuitBreakCount = 0
  let totalMs = 0
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const t = String(ev.tool || 'unknown')
    byTool[t] = (byTool[t] || 0) + 1
    if (ev.ok === false) errorCount++
    if (ev.loopStage === 'nudge') nudgeCount++
    if (ev.loopStage === 'circuit_break') circuitBreakCount++
    if (Number.isFinite(Number(ev.ms))) totalMs += Number(ev.ms)
  }
  return {
    totalEvents: list.length,
    errorCount,
    nudgeCount,
    circuitBreakCount,
    totalMs,
    byTool,
  }
}
