/**
 * lib/session-start-hook.mjs —— SessionStart 钩子：
 *   1. 在 .NET 桌面仓库里开会话时，用几行字告诉 agent 工具链接入了什么、
 *      UI/性能工具**作用在哪个进程上**、它和当前目录对不对得上；
 *   2. 在任何目录下，若 dsh-memory 的 `memory-v2.sqlite` 里存有当前目录名或
 *      global 的事实和语义记忆，就附上一段按 Token 预算裁剪的工作记忆。
 *
 * 为什么要有第 1 点：本机配置是全局的（目标进程、源码根），而人会在不同仓库之间切换。
 * 配置指向 A 客户端、会话却开在 B 仓库时，ui_* / perf_* / hang_* 会照样作用到 A 上 ——
 * 这件事 agent 自己看不出来。
 *
 * 只读、快：环境变量经 env-fallback（进程环境 → 用户/机器环境变量），本机配置文件
 * 只读解析；记忆库用只读 SQLite 连接（不存在就静默跳过），不探测进程、不加载向量、不联网。
 */
import { readdirSync, existsSync } from 'node:fs'
import { join, resolve, sep, basename } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { envFilePath, readEnvFile } from './toolchain-env-file.mjs'
import { envValues, envOr } from './env-fallback.mjs'
import { findSensitive } from '../plugins/dsh-memory/lib/sensitive.mjs'
import { stripLoneSurrogates, truncateSafe } from '../plugins/dsh-memory/lib/prompt-safety.mjs'
import { estimateTokens } from '../plugins/dsh-memory/lib/tokenizer.mjs'

const require = createRequire(import.meta.url)

const ROOT_KEYS = ['DSH_BUILD_REPO_ROOT', 'DSH_BUILD_CLIENT_ROOT', 'DSH_API_SRC_ROOT', 'DSH_HANG_SRC_ROOT', 'DSH_PERF_SRC_ROOT']
const SOLUTION_RE = /\.(sln|slnx|csproj)$/i
const SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'obj', 'packages', '.vs'])

const norm = (p) => {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}
const inside = (child, parent) => {
  const c = norm(child)
  const p = norm(parent)
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep)
}

/** cwd 往下 maxDepth 层内有没有 .sln/.slnx/.csproj（有界扫描）。 */
export function looksLikeDotnetRepo(cwd, maxDepth = 3, budget = { left: 400 }) {
  let entries
  try { entries = readdirSync(cwd, { withFileTypes: true }) } catch { return false }
  for (const e of entries) {
    if (--budget.left <= 0) return false
    if (e.isFile() && SOLUTION_RE.test(e.name)) return true
  }
  if (maxDepth <= 0) return false
  for (const e of entries) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
    if (looksLikeDotnetRepo(join(cwd, e.name), maxDepth - 1, budget)) return true
    if (budget.left <= 0) return false
  }
  return false
}

/**
 * 本机配置文件 > 进程环境 > 用户/机器环境变量（注册表），与 mcp/launch.mjs 的口径一致 ——
 * 这里报的目标必须就是 MCP server 实际会作用的那个进程。
 * 必须经 env-fallback 读（配置读取的纪律）：钩子进程继承的是宿主启动时的环境块，
 * 用户之后才配进注册表的值它看不见 —— 直接读 process.env 会把"配了"说成"未配置"。
 */
function effectiveConfig(env, exec) {
  const file = readEnvFile(envFilePath(env))
  const merged = { ...env, ...file.values }
  const vals = envValues([...ROOT_KEYS, 'DSH_UI_PROC_NAME', 'DSH_UI_CLIENT_EXE'], { env: merged, ...(exec ? { exec } : {}) })
  return { file, get: (k) => (vals[k] && vals[k].value) || undefined }
}

/**
 * 会话启动时注入结构化事实和语义记忆的轻量摘要。
 *
 * 只读 SQLite，不建文件、不加载向量库、不联网。按当前目录和 global scope
 * 各取事实与语义记忆候选，再在严格 token 预算内交替选择，确保两类都有机会进入上下文。
 * 任何异常都返回 null，不能阻挡会话启动。
 */
export function loadSessionMemoryContext({ cwd, env = process.env, tokenBudget = 400 } = {}) {
  if (!cwd) return null
  try {
    const memoryDir = envOr('DSH_MEMORY_DIR', '', { env })
      ? resolve(envOr('DSH_MEMORY_DIR', '', { env }))
      : join(
        envOr('DSH_HOME', '', { env }) || (env.USERPROFILE ? join(env.USERPROFILE, '.dsh') : join(homedir(), '.dsh')),
        'memory',
      )
    const dbPath = join(memoryDir, 'memory-v2.sqlite')
    if (!existsSync(dbPath)) return null

    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const scope = basename(resolve(cwd))
      const now = Date.now()
      const columns = new Set(db.prepare('PRAGMA table_info(memories)').all().map((row) => row.name))
      const classExpr = columns.has('memory_class')
        ? 'memory_class'
        : "CASE WHEN kind IN ('convention','procedural','pitfall') THEN 'semantic' ELSE 'fact' END AS memory_class"
      const rows = db.prepare(`
        SELECT scope, key, value, kind, pinned, importance, confidence, expires_at, updated_at, ${classExpr}
        FROM memories
        WHERE status = 'active'
          AND (expires_at IS NULL OR expires_at > ?)
          AND scope IN (?, 'global')
        ORDER BY CASE WHEN scope = ? THEN 0 ELSE 1 END ASC, pinned DESC, importance DESC, confidence DESC, updated_at DESC
        LIMIT 100
      `).all(now, scope, scope)

      // 这是个严格预算：调用方给多少就按多少裁（非正数/非数字才回退 400）。
      const requestedBudget = Number(tokenBudget)
      const budget = Number.isFinite(requestedBudget) && requestedBudget > 0 ? Math.trunc(requestedBudget) : 400
      const header = '[dsh-memory 工作记忆]'
      let text = header
      let used = estimateTokens(header)
      let count = 0
      const buckets = {
        fact: rows.filter((row) => row.memory_class !== 'semantic'),
        semantic: rows.filter((row) => row.memory_class === 'semantic'),
      }
      const ordered = []
      let left = buckets.fact.length + buckets.semantic.length
      while (left > 0) {
        for (const type of ['fact', 'semantic']) {
          const row = buckets[type].shift()
          if (row) { ordered.push(row); left-- }
        }
      }
      for (const row of ordered) {
        if (findSensitive([row.scope, row.key, row.value].join("\n")).length) continue
        const value = stripLoneSurrogates(String(row.value ?? '')).replace(/\s+/g, ' ').trim()
        const kindLabel = row.kind === 'pitfall' ? '⛔pitfall' : row.kind
        const line = `- [${row.memory_class}] (${kindLabel}${row.pinned ? '/pinned' : ''}) [${row.scope}] ${row.key}: ${value.length > 88 ? truncateSafe(value, 87) + "…" : value}`
        const cost = estimateTokens("\n" + line)
        if (used + cost > budget) continue
        text += '\n' + line
        used += cost
        count++
      }
      return count > 0 ? text : null
    } finally {
      try { db.close() } catch { /* 已关闭 */ }
    }
  } catch {
    return null
  }
}

/** 工具链本身的目标进程/源码根提示（原逻辑，保持原样）。 */
function buildToolchainContext({ cwd, env = process.env, exec }) {
  if (!cwd) return null
  const { file, get } = effectiveConfig(env, exec)
  const roots = ROOT_KEYS.map((k) => get(k)).filter(Boolean)
  const inConfiguredRoot = roots.some((r) => inside(cwd, r))
  if (!inConfiguredRoot && !looksLikeDotnetRepo(cwd)) return null

  const proc = get('DSH_UI_PROC_NAME')
  const exe = get('DSH_UI_CLIENT_EXE')
  const lines = ['dsh-agent-toolchain 已接入：构建与编译集（build_*）、桌面 UI（ui_*）、抓包（capture_*）、性能与卡死（perf_* / hang_*）。拿不准环境时先调 toolchain_status。']
  if (proc || exe) {
    lines.push(`UI/性能工具的目标进程：${proc || '（按 exe 推断）'}${exe ? `（${exe}）` : ''}` + (roots.length ? `；已配置的源码根：${[...new Set(roots)].join('、')}` : '') + '。')
    if (roots.length && !inConfiguredRoot) {
      lines.push('⚠ 当前会话目录不在已配置的源码根内 —— ui_* / perf_* / hang_* 会作用在上面那个进程上，而不是本仓库的客户端；动手前先向用户确认，或让用户改本机配置（' + file.path + '）。')
    }
  } else {
    lines.push('UI/性能工具的目标进程未配置（DSH_UI_PROC_NAME / DSH_UI_CLIENT_EXE，可写在 ' + file.path + '）；构建与编译集检查不受影响。')
  }
  if (file.error) lines.push('⚠ 本机配置文件无法使用：' + file.error)
  return lines.join('\n')
}

export function buildSessionContext({ cwd, env = process.env, exec }) {
  const memoryContext = loadSessionMemoryContext({ cwd, env, tokenBudget: 400 })
  const toolchain = buildToolchainContext({ cwd, env, exec })
  if (!toolchain) return memoryContext
  // 工作记忆附在末尾：工具链提示优先，但两者同时存在时都不丢。
  return memoryContext ? toolchain + '\n\n' + memoryContext : toolchain
}

/** 钩子入口：原始 stdin → 输出对象或 null。永不抛。 */
export function runSessionStartHook(rawInput, env = process.env) {
  try {
    const input = JSON.parse(String(rawInput || '{}'))
    const ctx = buildSessionContext({ cwd: input.cwd, env })
    return ctx ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } } : null
  } catch {
    return null
  }
}
