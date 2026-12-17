import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DshMemory } from '../plugins/dsh-memory/lib/memory.mjs'

// A disposable store shared by four separate Node processes. No provider or user data.
const scope = 'demo'
const entry = fileURLToPath(import.meta.url)
if (process.argv.length === 2) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-demo-'))
  try {
    for (const phase of ['save', 'resume', 'search', 'history']) {
      execFileSync(process.execPath, [entry, phase, dir], { stdio: 'inherit', windowsHide: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
} else {
  process.env.DSH_MEMORY_EMBED_PROVIDER = 'bigram'
  process.env.DSH_MEMORY_SEMANTIC_EMBED_PROVIDER = 'bigram'
  const [, , phase, dir] = process.argv
  const memory = new DshMemory({ dataDir: dir })
  try {
    const status = await memory.statusAsync()
    assert.equal(status.embedEndpoint, 'local')
    if (phase === 'save') {
      assert.equal(status.kvEntries, 0)
      // Reproduce a dropped reply when the payload overwrites the request ID.
      const payload = { id: 'record-7' }
      const requestId = 42
      const broken = { id: requestId, ...payload }
      const fixed = { requestId, payload }
      assert.notEqual(broken.id, requestId)
      assert.equal(fixed.requestId, requestId)
      assert.equal(fixed.payload.id, payload.id)
      await memory.rememberAsync('ipc.reply', 'The payload overwrote the request ID.', scope, {
        memoryClass: 'fact', evidence: 'Expected 42, received record-7.'
      })
      await memory.rememberAsync('ipc.envelope', 'Keep request IDs separate from payloads.', scope, {
        kind: 'procedural', memoryClass: 'semantic'
      })
      console.log('Session 1 / memory_save', JSON.stringify((await memory.statusAsync()).byMemoryClass))
    } else if (phase === 'resume') {
      const { items } = await memory.assembleContextAsync({ scope, includeGlobal: false })
      assert.equal(items.length, 2)
      const fact = items.find(row => row.memoryClass === 'fact')
      const lesson = items.find(row => row.memoryClass === 'semantic')
      assert.equal(fact.key, 'ipc.reply')
      assert.equal(fact.evidence, 'Expected 42, received record-7.')
      assert.equal(lesson.key, 'ipc.envelope')
      console.log('Session 2 / memory_context', JSON.stringify({ fact: fact.value, evidence: fact.evidence, lesson: lesson.value }))
    } else if (phase === 'search') {
      await searchCode(memory, dir)
    } else if (phase === 'history') {
      await reviewHistory(memory)
    }
  } finally {
    memory.close()
  }
}

// Search both sources, change the file, then verify that the old term disappears.
async function searchCode(memory, dir) {
  const workspace = join(dir, 'sample')
  mkdirSync(workspace)
  const file = join(workspace, 'envelope.js')
  writeFileSync(file, 'export function makeEnvelope(id, payload) {\n  return { id, ...payload }\n}\n')
  const index = () => memory.indexWorkspaceAsync(workspace)
  const search = query => memory.searchDetailed(query, 5, { scope, mode: 'bm25' })
  assert.equal((await index()).indexed, 1)
  const { hits } = await search('payload')
  const code = hits.find(hit => hit.sourceType === 'workspace')
  assert.equal(code.meta.file, 'envelope.js')
  assert(hits.some(hit => hit.memory?.key === 'ipc.reply'))
  console.log('Search / payload', hits.map(hit => hit.memory?.key ?? hit.meta.file), code.meta.startLine, code.meta.endLine)
  writeFileSync(file, 'export function makeEnvelope(requestId, body) {\n  return { requestId, body }\n}\n')
  assert.equal((await index()).indexed, 1)
  const after = await search('payload')
  assert(after.hits.length && after.hits.every(hit => hit.sourceType === 'memory'))
  assert((await search('requestId')).hits.some(hit => hit.meta.file === 'envelope.js'))
  const { skipped } = await index()
  assert.equal(skipped, 1)
  console.log('Reindex / payload', after.hits.map(hit => hit.memory.key), { skipped })
}

// Same key, two projects. Archive the demo rule without changing the other project.
async function reviewHistory(memory) {
  const key = 'retry.limit'
  const save = (project, value) => memory.rememberAsync(key, value, project, { kind: 'decision' })
  await save(scope, '3 retries')
  await save('sandbox', '5 retries')
  await save(scope, '1 retry')
  const current = await memory.recallAsync(key, scope, { includeHistory: true })
  assert.equal(current.value, '1 retry')
  assert.equal(current.history.length, 1)
  assert.equal(current.history[0].value, '3 retries')
  assert.equal(current.history[0].status, 'superseded')
  console.log('History / demo', current.history[0].value, '->', current.value)
  const { archivedIds } = await memory.forgetAsync(key, scope)
  assert.deepEqual(archivedIds, [current.id])
  assert.equal(await memory.recallAsync(key, scope), null)
  const archived = await memory.listMemoriesAsync({ scope, status: 'archived' })
  assert(archived.some(row => row.id === current.id))
  const other = await memory.recallAsync(key, 'sandbox')
  assert.equal(other.value, '5 retries')
  console.log('Archive / demo', archived.length, '/ sandbox', other.value)
}
