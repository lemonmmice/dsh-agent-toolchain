// Rust owns the resident vector index, prefix index and atomic JSONL writes.
// JS parses only on load and for selected hits, preserving existing JSON semantics.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
let NativeModule
function nativeModule() {
  if (NativeModule) return NativeModule
  const file = process.env.DSH_MEMORY_STORE_NATIVE || fileURLToPath(new URL(
    `../bin/${process.platform}-${process.arch}/memory-store.node`, import.meta.url))
  try { NativeModule = require(file) }
  catch (cause) { throw new Error('Memory native module unavailable. Run npm run build:memory-store and deploy the dsh-memory bin directory.', { cause }) }
  return NativeModule
}
function binding() { return nativeModule().MemoryStore }
function compactBinding() {
  const Native = nativeModule().CompactVectorIndex
  if (!Native) throw new Error('CompactVectorIndex is unavailable in the memory native module. Run npm run build:memory-store and deploy the dsh-memory bin directory.')
  return Native
}
const keyOf = value => Array.from({ length: value.length }, (_, i) => value.charCodeAt(i))
function idOf(key) {
  let text = ''
  for (let i = 0; i < key.length; i += 4096) text += String.fromCharCode(...key.slice(i, i + 4096))
  return text
}
function vectorInput(v) {
  const empty = { kind: 0, dense: new Float64Array(0), keys: [], values: [], norm: 0 }
  if (Array.isArray(v)) return { ...empty, kind: 1, dense: Float64Array.from(v) }
  if (v?.kind === 'bigram') {
    const entries = v.sparse instanceof Map ? [...v.sparse] : Object.entries(v.sparse || {})
    return { ...empty, kind: 2, keys: entries.map(([k]) => keyOf(k)), values: entries.map(([, n]) => Number(n)), norm: Number(v.norm) }
  }
  return empty
}
function storedVector(v) {
  return v?.kind === 'bigram' && v.sparse instanceof Map ? { ...v, sparse: Object.fromEntries(v.sparse) } : v
}
function encode(row, alreadyPersisted = false, originalJson = null) {
  if (typeof row?.id !== 'string') throw new TypeError('Memory row id must be a string')
  const json = originalJson ?? JSON.stringify({ ...row, vector: storedVector(row.vector) })
  // Match the persisted representation (NaN/Infinity/null, sparse keys, toJSON).
  const persisted = alreadyPersisted ? row : JSON.parse(json)
  return { key: keyOf(persisted.id), json, vector: vectorInput(persisted.vector) }
}
const changed = error => String(error.message).includes('MEMORY_STORE_CHANGED:')

export class VectorStore {
  constructor(dir, namespace = 'default') {
    this.namespace = namespace
    this.dir = dir
    this.file = path.join(dir, namespace + '.jsonl')
    fs.mkdirSync(dir, { recursive: true })
    this._native = null
    this._batch = false
    this._pending = 0
    this._flushEvery = 200
  }

  _ensure() {
    if (!this._native) { const Native = binding(); this._native = new Native(path.resolve(this.file)) }
    for (let attempt = 0; ; attempt++) {
      try {
        const text = this._native.load()
        if (text != null) {
          const rows = text.split('\n').filter(line => line.trim() !== '').map(line => encode(JSON.parse(line), true, line))
          this._native.hydrate(rows)
        }
        return this._native
      } catch (error) {
        // A dirty batch must be reported as conflicting, never silently reloaded.
        if (!changed(error) || this._batch || attempt >= 2) throw error
      }
    }
  }

  _read() { return this._ensure().rows().map(json => JSON.parse(json)) }
  _write() { return this._native.flush() }

  beginBatch({ flushEvery = 200 } = {}) {
    if (this._batch) return
    this._ensure()
    this._batch = true
    this._pending = 0
    this._flushEvery = Math.max(1, Number(flushEvery) || 200)
  }
  flushBatch() {
    if (!this._batch) return null
    const result = this._write()
    this._pending = 0
    return result
  }
  endBatch() {
    if (!this._batch) return null
    const result = this.flushBatch()
    this._batch = false
    return result
  }
  abortBatch() {
    this._native?.discard()
    this._batch = false
    this._pending = 0
  }
  _mutate(fn, weight = 1) {
    const native = this._ensure()
    try {
      const result = fn(native)
      if (this._batch) {
        this._pending += Math.max(1, weight)
        if (this._pending >= this._flushEvery) this.flushBatch()
      } else this._write()
      return result
    } catch (error) {
      // Failed publication must not leak phantom rows through later reads.
      if (!this._batch) native.discard()
      throw error
    }
  }
  upsert(id, vector, meta = {}) {
    const row = { id, vector: storedVector(vector), meta, updatedAt: Date.now() }
    const encoded = encode(row)
    this._mutate(native => native.upsert(encoded))
    return row
  }
  replacePrefix(prefix, rows) {
    const encoded = rows.map(row => encode(row)) // validate every row before mutation
    this._mutate(native => native.replacePrefix(keyOf(prefix), encoded), rows.length)
  }
  remove(id) { this._mutate(native => native.removePrefix(keyOf(id), true)) }
  clear() { this._mutate(native => native.removePrefix([], false)) }
  ids() { return this._ensure().ids().map(idOf) }
  countPrefix(prefix) { return this._ensure().countPrefix(keyOf(prefix)) }
  removePrefix(prefix) { return this._mutate(native => native.removePrefix(keyOf(prefix), false)) }
  count() { return this._ensure().count() }
  search(queryVector, k = 5) {
    const native = this._ensure()
    const length = native.count(), number = Number(k)
    const end = Number.isNaN(number) ? 0 : Math.trunc(number)
    const limit = end < 0 ? Math.max(0, length + end) : Math.min(length, end)
    const result = native.search(vectorInput(queryVector), limit)
    const hits = result.hits.map(({ json, score }) => ({ ...JSON.parse(json), score }))
    // JS treats a NaN comparison as a tie. Keep its exact stable-sort behavior
    // for malformed/unequal-dimensional legacy vectors rather than inventing scores.
    return result.needsJsSort ? hits.sort((a, b) => b.score - a.score).slice(0, limit) : hits
  }
}

// The compact store keeps vectors in Rust SoA buffers and persists them as
// `.dshvec`; JS only validates inputs and packs one Float32Array per batch.
const F32_MAX = 3.4028234663852886e38

function compactVector(value, label) {
  if (!Array.isArray(value) && !(ArrayBuffer.isView(value) && typeof value.length === 'number')) {
    throw new TypeError(`${label} vector must be an array of finite numbers`)
  }
  const out = new Float32Array(value.length)
  for (let i = 0; i < value.length; i++) {
    const number = value[i]
    if (typeof number !== 'number' || !Number.isFinite(number) || Math.abs(number) > F32_MAX) {
      throw new TypeError(`${label} vector contains a non-finite or non-f32 value at index ${i}`)
    }
    out[i] = number
  }
  return out
}

function compactItems(items) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array')
  const ids = []
  let dim = 0
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (typeof item?.id !== 'string') throw new TypeError('Memory item id must be a string')
    const vector = item.vector
    if (!Array.isArray(vector) && !(ArrayBuffer.isView(vector) && typeof vector.length === 'number')) {
      throw new TypeError(`Memory item ${JSON.stringify(item.id)} vector must be an array of finite numbers`)
    }
    if (index === 0) dim = vector.length
    else if (vector.length !== dim) {
      throw new RangeError(`Memory item ${JSON.stringify(item.id)} vector dimension ${vector.length} does not match ${dim}`)
    }
    ids.push(item.id)
  }
  const flat = new Float32Array(ids.length * dim)
  let at = 0
  for (const item of items) {
    for (let i = 0; i < item.vector.length; i++) {
      const number = item.vector[i]
      if (typeof number !== 'number' || !Number.isFinite(number) || Math.abs(number) > F32_MAX) {
        throw new TypeError(`Memory item ${JSON.stringify(item.id)} vector contains a non-finite or non-f32 value at index ${i}`)
      }
      flat[at++] = number
    }
  }
  return { ids, flat, dim }
}

export class CompactVectorStore {
  constructor(dir, namespace = 'default', { quantized = false } = {}) {
    this.backend = 'dshvec'
    this.namespace = namespace
    this.dir = dir
    this.file = path.join(dir, namespace + '.dshvec')
    fs.mkdirSync(dir, { recursive: true })
    this.quantized = !!quantized
    this._native = null
    this._batch = false
    this._pending = 0
    this._flushEvery = 200
  }

  _ensure() {
    if (!this._native) {
      const Native = compactBinding()
      this._native = new Native(path.resolve(this.file), this.quantized)
    }
    for (let attempt = 0; ; attempt++) {
      try {
        this._native.load()
        return this._native
      } catch (error) {
        // A dirty batch must surface the conflict, never silently reload.
        if (!changed(error) || this._batch || attempt >= 2) throw error
        this._native.discard()
      }
    }
  }

  _write() { return this._native.flush() }

  beginBatch({ flushEvery = 200 } = {}) {
    if (this._batch) return
    this._ensure()
    this._batch = true
    this._pending = 0
    this._flushEvery = Math.max(1, Number(flushEvery) || 200)
  }
  flushBatch() {
    if (!this._batch) return null
    const result = this._write()
    this._pending = 0
    return result
  }
  endBatch() {
    if (!this._batch) return null
    const result = this.flushBatch()
    this._batch = false
    return result
  }
  abortBatch() {
    this._native?.discard()
    this._batch = false
    this._pending = 0
  }

  _mutate(fn, weight = 1) {
    for (let attempt = 0; ; attempt++) {
      const native = this._ensure()
      try {
        const result = fn(native)
        if (this._batch) {
          this._pending += Math.max(1, weight)
          if (this._pending >= this._flushEvery) this.flushBatch()
        } else this._write()
        return result
      } catch (error) {
        // Failed publication must not leak phantom rows through later reads.
        // A non-batch conflict reloads and retries the mutation up to 2 times.
        if (!this._batch) native.discard()
        if (this._batch || !changed(error) || attempt >= 2) throw error
      }
    }
  }

  upsertBatch(items) {
    const { ids, flat, dim } = compactItems(items)
    if (ids.length === 0) return 0
    return this._mutate(native => native.upsertBatch(ids, flat, dim), ids.length)
  }

  replacePrefix(prefix, items) {
    if (typeof prefix !== 'string') throw new TypeError('prefix must be a string')
    const { ids, flat, dim } = compactItems(items)
    return this._mutate(native => native.replacePrefix(prefix, ids, flat, dim), Math.max(ids.length, 1))
  }

  removeIds(ids) {
    if (!Array.isArray(ids)) throw new TypeError('ids must be an array')
    for (const id of ids) if (typeof id !== 'string') throw new TypeError('Memory id must be a string')
    if (ids.length === 0) return 0
    return this._mutate(native => native.removeIds(ids), ids.length)
  }

  removePrefix(prefix) {
    if (typeof prefix !== 'string') throw new TypeError('prefix must be a string')
    return this._mutate(native => native.removePrefix(prefix))
  }

  countPrefix(prefix) {
    if (typeof prefix !== 'string') throw new TypeError('prefix must be a string')
    return this._ensure().countPrefix(prefix)
  }

  ids() { return this._ensure().ids() }
  count() { return this._ensure().count() }
  clear() { return this._mutate(native => native.clear()) }

  search(queryVector, k = 5, { allowedIds, mmrLambda } = {}) {
    const query = compactVector(queryVector, 'query')
    const number = Number(k)
    const limit = Number.isNaN(number) ? 0 : Math.max(0, Math.trunc(number))
    if (limit === 0) return []
    let allowed
    if (allowedIds != null) {
      if (!Array.isArray(allowedIds)) throw new TypeError('allowedIds must be an array')
      for (const id of allowedIds) if (typeof id !== 'string') throw new TypeError('allowedIds entries must be strings')
      allowed = allowedIds.slice()
    }
    const lambda = mmrLambda == null ? undefined : Number(mmrLambda)
    return this._ensure().search(query, limit, allowed, lambda).map(({ id, score }) => ({ id, score }))
  }

  stats() { return { ...this._ensure().stats(), backend: 'dshvec' } }
}
