#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const { version } = JSON.parse(readFileSync(new URL('../plugins/dsh-memory/package.json', import.meta.url)))
const archive = resolve(process.argv[2] || join(process.cwd(), '.dsh-agent-toolchain', 'dist', `dsh-memory-${version}-win32-x64.tgz`))
assert(statSync(archive).isFile(), `plugin archive not found: ${archive}`)
const checksumFile = archive + '.sha256'
const expectedHash = readFileSync(checksumFile, 'utf8').trim().split(/\s+/)[0]
assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), expectedHash, 'release checksum matches')

const temp = mkdtempSync(join(tmpdir(), 'dsh-memory-install-'))
try {
  const npmCli = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  assert(existsSync(npmCli), 'npm CLI is available beside the current Node.js executable')
  const npm = spawnSync(process.execPath, [npmCli, 'install', '--prefix', temp, '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', archive], {
    encoding: 'utf8', windowsHide: true, timeout: 120000,
  })
  if (npm.status !== 0) throw new Error('Clean npm install failed.\n' + npm.stdout + '\n' + npm.stderr)

  const pluginRoot = join(temp, 'node_modules', '@dsh-agent-toolchain', 'dsh-memory')
  const { DshMemory } = await import(pathToFileURL(join(pluginRoot, 'lib', 'memory.mjs')).href)
  delete process.env.DSH_MEMORY_STORE_NATIVE
  delete process.env.DSH_MEMORY_EMBED_PROVIDER
  delete process.env.DSH_MEMORY_SEMANTIC_EMBED_PROVIDER
  process.env.DSH_NO_ENV_FALLBACK = '1'
  process.env.DSH_HOME = temp
  process.env.MINIMAX_CN_API_KEY = 'test-only'
  const dataDir = join(temp, 'memory-data')
  const workspace = join(temp, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'facts.md'), '# Verified behavior\n\nThe clean package can index and search local documentation.\n', 'utf8')
  const memory = new DshMemory({ dataDir, project: 'package-smoke' })
  try {
    const indexed = await memory.indexWorkspaceAsync(workspace, { budgetMs: 30000 })
    assert.equal(indexed.stoppedBy, 'done')
    const fileHits = await memory.searchDetailed('clean package index search documentation', 5, { domain: 'workspace', mode: 'bm25' })
    assert(fileHits.hits.some(hit => hit.meta.file === 'facts.md'), 'workspace BM25 retrieval works')

    const fact = await memory.rememberAsync('verified-fact', 'The package runs without the repository checkout.', 'package-smoke', {
      kind: 'fact', memoryClass: 'fact', evidence: 'clean install smoke test',
    })
    assert.equal(fact.hasVector, false, 'facts remain in SQLite without dense vectors')
    assert.equal((await memory.recallAsync('verified-fact', 'package-smoke', { touch: false })).evidence, 'clean install smoke test')

    const semantic = await memory.rememberAsync('portable-rule', 'Save verified facts before writing reusable semantic rules.', 'package-smoke', {
      kind: 'procedural', memoryClass: 'semantic', confidence: 0.95,
    })
    assert.equal(semantic.hasVector, false, 'semantic record is durable before vectorization')
    const deferred = await memory.processPendingSemanticEmbeddingsAsync({ limit: 10, budgetMs: 5000 })
    assert.equal(deferred.deferred, true, 'package defaults to local embedding')
    const memoryHits = await memory.searchDetailed('reusable semantic rules', 5, { scope: 'package-smoke', domain: 'memory', mode: 'bm25' })
    assert(memoryHits.hits.some(hit => hit.memory?.key === 'portable-rule'), 'semantic FTS retrieval works in local mode')

    const status = await memory.statusAsync()
    assert.deepEqual(status.byMemoryClass, { fact: 1, semantic: 1 })
    assert.equal(status.embedEndpoint, 'local')
    assert.equal(status.pendingSemanticEmbeddings, 1)
  } finally {
    memory.close()
  }

  const reopen = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { DshMemory } from '@dsh-agent-toolchain/dsh-memory/lib/memory.mjs'
    const memory = new DshMemory({ dataDir: process.argv[1] })
    try {
      const ctx = await memory.assembleContextAsync({ scope: 'package-smoke' })
      assert.deepEqual(ctx.items.map(row => row.memoryClass).sort(), ['fact', 'semantic'])
      assert.equal((await memory.recallAsync('verified-fact', 'package-smoke')).evidence, 'clean install smoke test')
    } finally { memory.close() }
  `, dataDir], { cwd: temp, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.equal(reopen.status, 0, reopen.stderr)
  console.log('PASS: cross-process recall and context')
  console.log('PASS: clean npm install, native index, workspace BM25, structured evidence, semantic FTS and local-first privacy defaults')
} finally {
  for (let attempt = 0; attempt < 30; attempt++) {
    try { rmSync(temp, { recursive: true, force: true }); break }
    catch (error) {
      if (attempt === 29) throw error
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100))
    }
  }
}
