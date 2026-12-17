import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DshMemory } from '../plugins/dsh-memory/lib/memory.mjs'

// A disposable store shared by two separate Node processes. No provider or user data.
const scope = 'demo'
const entry = fileURLToPath(import.meta.url)
if (!process.argv[2]) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-demo-'))
  try {
    for (const phase of ['save', 'resume']) {
      execFileSync(process.execPath, [entry, phase, dir], { stdio: 'inherit', windowsHide: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
} else {
  process.env.DSH_MEMORY_EMBED_PROVIDER = 'bigram'
  process.env.DSH_MEMORY_SEMANTIC_EMBED_PROVIDER = 'bigram'
  const memory = new DshMemory({ dataDir: process.argv[3] })
  try {
    const status = await memory.statusAsync()
    assert.equal(status.embedEndpoint, 'local')
    if (process.argv[2] === 'save') {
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
    } else {
      const { items } = await memory.assembleContextAsync({ scope, includeGlobal: false })
      assert.equal(items.length, 2)
      const fact = items.find(row => row.memoryClass === 'fact')
      const lesson = items.find(row => row.memoryClass === 'semantic')
      assert.equal(fact.key, 'ipc.reply')
      assert.equal(fact.evidence, 'Expected 42, received record-7.')
      assert.equal(lesson.key, 'ipc.envelope')
      console.log('Session 2 / memory_context', JSON.stringify({ fact: fact.value, evidence: fact.evidence, lesson: lesson.value }))
    }
  } finally {
    memory.close()
  }
}
