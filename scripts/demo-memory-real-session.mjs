#!/usr/bin/env node
/**
 * 真实双会话跨天记忆复现脚本（独立进程 + 隔离目录 + 本地 SQLite）
 *
 * 流程：
 * 1. Session 1（Day 1）：在临时目录 day1-ipc-worker 中让真实 DSH Agent 排查并修复
 *    「写入成功却报超时」的 Bug，验证测试通过后把根因证据和经验写入 dsh-memory。
 * 2. 跨天隔离：移除 day1-ipc-worker（确保新会话看不到旧源码和 Git 历史），
 *    并将隔离 SQLite 库里的记录时间戳回拨 3 天以模拟跨天间隔。
 * 3. Session 2（Day 4）：在全新目录 day4-batch-service（仅含新写的 src/batch-envelope.js）
 *    启动无历史对话的新进程，观察 Agent 自主调用 dsh-memory 召回 3 天前的根因并定位同类隐患。
 *
 * 用法：
 *   node scripts/demo-memory-real-session.mjs --profile <已安装 dsh-memory 的 headless profile> [--patch <overlay.yml>] [--keep]
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')

function parseArgs(argv) {
  const opts = { profile: 'headless', patch: null, keep: false, daysAgo: 3 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i]
    else if (arg === '--patch' && argv[i + 1]) opts.patch = argv[++i]
    else if (arg === '--days' && argv[i + 1]) opts.daysAgo = Math.max(1, Number(argv[++i]) || 3)
    else if (arg === '--keep') opts.keep = true
  }
  return opts
}

function runDsh(opts, cwd, memoryDir, prompt) {
  const args = ['--profile', opts.profile]
  if (opts.patch) args.push('--patch', opts.patch)
  args.push('--json', '-')

  const env = {
    ...process.env,
    DSH_MEMORY_DIR: memoryDir,
    DSH_MEMORY_EMBED_PROVIDER: 'bigram',
    DSH_MEMORY_SEMANTIC_EMBED_PROVIDER: 'bigram',
    DSH_MEMORY_VECTOR_BACKEND: 'dshvec',
  }
  delete env.DSH_MEMORY_EMBED_API_KEY
  delete env.OPENAI_API_KEY
  delete env.MINIMAX_CN_API_KEY

  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'dsh'
  const cmdArgs = process.platform === 'win32' ? ['/c', 'dsh', ...args] : args
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    env,
    input: prompt,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  })
  if (res.status !== 0) {
    throw new Error(`dsh exited with ${res.status}\n${res.stderr || ''}`)
  }
  const events = []
  for (const line of (res.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* ignore non-json */ }
  }
  return events
}

/** 回拨隔离演示库中的时间戳，模拟多天后的跨会话召回场景。 */
function shiftMemoryTimestamps(memoryDir, daysAgo) {
  const dbFile = readdirSync(memoryDir).find((name) => name.endsWith('.sqlite') || name.endsWith('.db'))
  if (!dbFile) throw new Error('未在隔离目录中找到 dsh-memory SQLite 数据库：' + memoryDir)
  const deltaMs = daysAgo * 24 * 60 * 60 * 1000
  const db = new DatabaseSync(join(memoryDir, dbFile))
  try {
    db.prepare(
      'UPDATE memories SET created_at = created_at - ?, updated_at = updated_at - ?, valid_from = valid_from - ?, ' +
      'last_accessed_at = CASE WHEN last_accessed_at IS NOT NULL THEN last_accessed_at - ? ELSE NULL END, ' +
      'expires_at = CASE WHEN expires_at IS NOT NULL THEN expires_at - ? ELSE NULL END',
    ).run(deltaMs, deltaMs, deltaMs, deltaMs, deltaMs)
    db.prepare('UPDATE memory_audit SET at = at - ?').run(deltaMs)
    db.prepare('UPDATE memory_embedding_jobs SET created_at = created_at - ?, updated_at = updated_at - ?').run(deltaMs, deltaMs)
    return db.prepare('SELECT scope, key, kind, memory_class FROM memories WHERE status = ? ORDER BY created_at ASC').all('active')
  } finally {
    db.close()
  }
}

const opts = parseArgs(process.argv.slice(2))
const root = join(tmpdir(), 'dsh-memory-real-session-' + Date.now())
const day1Dir = join(root, 'day1-ipc-worker')
const day4Dir = join(root, 'day4-batch-service')
const memoryDir = join(root, 'memory')

mkdirSync(join(day1Dir, 'src'), { recursive: true })
mkdirSync(join(day1Dir, 'tests'), { recursive: true })
mkdirSync(join(day4Dir, 'src'), { recursive: true })
mkdirSync(memoryDir, { recursive: true })

try {
  // Day 1：构造最小复现工程（业务 payload.id 覆盖请求号 requestId）
  writeFileSync(join(day1Dir, 'package.json'), JSON.stringify({
    name: 'demo-ipc', version: '1.0.0', type: 'module', scripts: { test: 'node --test' },
  }, null, 2) + '\n', 'utf8')
  writeFileSync(join(day1Dir, 'src', 'envelope.js'),
    'export function packRequest(requestId, payload) {\n' +
    '  return { id: requestId, ...payload }\n' +
    '}\n\n' +
    'export function executeWorkerWrite(store, message) {\n' +
    '  store.set(message.id, message.value)\n' +
    '  return { replyId: message.id, ok: true }\n' +
    '}\n\n' +
    'export function sendWrite(store, requestId, payload) {\n' +
    '  const message = packRequest(requestId, payload)\n' +
    '  const reply = executeWorkerWrite(store, message)\n' +
    '  if (reply.replyId !== requestId) {\n' +
    '    throw new Error(`IPC timeout: 数据已写入(record=${payload.id})，但回执编号不匹配 — 期望 ${requestId}，收到 ${JSON.stringify(reply.replyId)}`)\n' +
    '  }\n' +
    '  return reply\n' +
    '}\n', 'utf8')
  writeFileSync(join(day1Dir, 'tests', 'envelope.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { sendWrite } from '../src/envelope.js'\n\n" +
    "test('写入成功后调用方应收到匹配的回执编号', () => {\n" +
    "  const store = new Map()\n  const reply = sendWrite(store, 42, { id: 'record-7', value: 'ok' })\n" +
    "  assert.equal(store.get('record-7'), 'ok')\n  assert.equal(reply.ok, true)\n  assert.equal(reply.replyId, 42)\n})\n", 'utf8')

  const prompt1 =
    'tests/envelope.test.mjs 跑不过，报超时但数据其实写进去了。请排查并修复 src/envelope.js，跑通测试后把确认的根因（带实测证据）和可复用经验存进 demo-ipc 项目的记忆里，简洁汇报。'
  console.log('=== Session 1 (Day 1) ===')
  const ev1 = runDsh(opts, day1Dir, memoryDir, prompt1)
  const s1Id = ev1.find((e) => e.type === 'session')?.sessionId
  const s1Tools = ev1.filter((e) => e.type === 'tool_call').map((e) => e.tool)
  console.log('sessionId:', s1Id)
  console.log('tools:', s1Tools.join(', '))

  // 移除 Day 1 目录并回拨时间戳，确保 Session 2 只能依赖本地 dsh-memory
  rmSync(day1Dir, { recursive: true, force: true })
  const rows = shiftMemoryTimestamps(memoryDir, opts.daysAgo)
  console.log(`=== +${opts.daysAgo} days (SQLite shifted, Day 1 workspace removed) ===`)
  for (const r of rows) console.log(`  - [${r.memory_class}/${r.kind}] ${r.scope}/${r.key}`)

  // Day 4：全新目录，仅含新写的 batch-envelope.js
  writeFileSync(join(day4Dir, 'package.json'), JSON.stringify({
    name: 'demo-ipc-batch', version: '1.0.0', type: 'module',
  }, null, 2) + '\n', 'utf8')
  writeFileSync(join(day4Dir, 'src', 'batch-envelope.js'),
    'export function packBatchItem(requestId, item) {\n' +
    '  return { id: requestId, ...item }\n' +
    '}\n\n' +
    'export function executeBatchItem(store, message) {\n' +
    '  store.set(message.id, message.value)\n' +
    '  return { replyId: message.id, ok: true }\n' +
    '}\n', 'utf8')

  const prompt2 =
    '帮我看看 demo-ipc 项目新写的 src/batch-envelope.js，会不会踩几天前修过的那个「写入成功却超时」的坑？给出具体定位和改法，简洁汇报。'
  console.log('=== Session 2 (Day 4 · Fresh Session, Zero History) ===')
  const ev2 = runDsh(opts, day4Dir, memoryDir, prompt2)
  const s2Id = ev2.find((e) => e.type === 'session')?.sessionId
  const s2Tools = ev2.filter((e) => e.type === 'tool_call').map((e) => e.tool)
  const final2 = ev2.findLast((e) => e.type === 'final')?.text || ''
  console.log('sessionId:', s2Id)
  console.log('tools:', s2Tools.join(', '))
  console.log('\n--- Session 2 Final Reply ---\n' + final2)
} finally {
  if (opts.keep) {
    console.log('\nKept demo directory:', root)
  } else {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
