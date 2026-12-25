// scripts/check.mjs — repo-wide sanity gate: syntax-check all JS/MJS,
// and hard-fail if any private/environment-specific reference sneaks in.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, extname, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateSchemas } from './lib/schema-dsl.mjs'
import { createPrivateReferenceScanner } from './lib/private-references.mjs'
import { findPromptRegistrations } from './lib/prompt-sections.mjs'
import { REGISTRY, registryToolNames, mcpAnnotations, renderToolSynopsis, renderToolManual } from '../lib/tool-registry.mjs'
import { loadBundledWorkflowSkills, validateWorkflowSkillSpec } from '../lib/workflow-skills.mjs'

const root = join(fileURLToPath(import.meta.url), '..', '..')

// Environment-specific leaks that must never appear in this public repo.
const hasPrivateReference = createPrivateReferenceScanner()

// Local-only paths (task packages, run artifacts, agent env overrides) that
// must never be committed. Their content is skipped by the text scans below;
// section 4 below hard-fails if anything under them is tracked by git.
const LOCAL_ONLY = [
  join(root, 'bench', 'tasks'),
  join(root, 'bench', 'local.env'),
  join(root, 'bench-runs'),
  // Tool evidence directories hold real client screenshots/UI text (and may
  // legitimately contain product names) — local artifacts, never scanned and
  // never committed. ui-evidence is the default evidence root when a run is
  // started from the repo root.
  join(root, '.dsh-agent-toolchain'),
  join(root, 'ui-evidence'),
]

function isLocalOnly(p) {
  return LOCAL_ONLY.some((d) => p === d || p.startsWith(d + '\\'))
}

// Local-only trees can be huge (bench-runs holds per-run repo clones: 100k+
// files, 19k+ dirs). Recursing into them blew the call stack before the first
// scan could even run, so prune them at the directory level — they are never
// scanned anyway, and section 4 still checks them via `git ls-files`.
function walk(dir) {
  const out = []
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()
    let entries
    try { entries = readdirSync(cur) } catch { continue }
    for (const e of entries) {
      if (e === 'node_modules' || e === '.git') continue
      const p = join(cur, e)
      let st
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) {
        if (isLocalOnly(p)) continue
        stack.push(p)
      } else {
        out.push(p)
      }
    }
  }
  return out
}

let failures = 0

// 1. syntax-check every .js/.mjs
for (const f of walk(root)) {
  if (isLocalOnly(f)) continue
  const ext = extname(f)
  if (ext !== '.js' && ext !== '.mjs') continue
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' })
  if (r.status !== 0) {
    failures++
    console.error('SYNTAX FAIL:', relative(root, f))
    console.error(r.stderr)
  }
}

// 2. forbidden-reference scan over text files
//
//    Scanned by CONTENT SNIFF, not by extension whitelist. The old whitelist
//    (.js/.mjs/.ps1/.md/.json/.yaml/.yml/.cs) silently skipped every other text
//    format, and a real leak rode out through that hole: clr-rundown.wprp named
//    the client in its comments for days while this gate reported PASSED.
//    A text file is now anything without a NUL byte in its first 4 KB.
//
//    Only *committable* files are scanned (tracked + untracked-but-not-ignored),
//    because that is what "would this leak into the public repo?" means. Local
//    gitignored junk (e.g. *.log scratch files) can never be committed and must
//    not turn the gate red — that was the false-positive the sniff first hit.
const SIZE_CAP = 2 * 1024 * 1024
function looksBinary(buf) {
  const n = Math.min(buf.length, 4096)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}
/** Tracked + untracked-not-ignored, as absolute paths. Falls back to null (scan everything). */
function committableFiles() {
  try {
    const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (r.status !== 0 || typeof r.stdout !== 'string') return null
    return new Set(r.stdout.split('\0').filter(Boolean).map((p) => join(root, p)))
  } catch {
    return null
  }
}
const COMMITTABLE = committableFiles()
for (const f of walk(root)) {
  if (isLocalOnly(f)) continue
  if (COMMITTABLE !== null && !COMMITTABLE.has(f)) continue
  let buf
  try {
    buf = readFileSync(f)
  } catch {
    continue
  }
  if (buf.length > SIZE_CAP || looksBinary(buf)) continue
  const text = buf.toString('utf8')
  for (const [index, line] of text.split('\n').entries()) {
    if (hasPrivateReference(line)) {
      failures++
      console.error(`FORBIDDEN REF at ${relative(root, f)}:${index + 1}`)
    }
  }
}

// 3. no nested .git or node_modules
for (const f of walk(root)) {
  if (isLocalOnly(f)) continue
  if (f.includes('\\.git\\') || f.includes('\\node_modules\\')) {
    failures++
    console.error('NESTED EXCLUDE DIR leaked:', relative(root, f))
  }
}

// 4. local-only benchmark paths must not be tracked by git (privacy gate).
try {
  const tracked = spawnSync('git', ['ls-files', '--', 'bench/tasks', 'bench/local.env', 'bench-runs'], { encoding: 'utf8' })
  if (tracked.status === 0 && tracked.stdout.trim()) {
    for (const line of tracked.stdout.trim().split(/\r?\n/)) {
      failures++
      console.error('LOCAL-ONLY FILE TRACKED BY GIT (remove it before committing):', line)
    }
  }
} catch {
  /* git not available */
}

// 5. DSH tool-schema guard. `defineTool` compiles every tool's `parameters`
//    through dsh-tools' schema compiler, which enforces a STRICT KEY WHITELIST.
//    An unknown keyword — or a node carrying neither `type` nor `oneOf` —
//    rejects the plugin load with `UNSUPPORTED_SCHEMA`, and a plugin that
//    throws during load takes the whole host down: the watchdog then relaunches
//    node every few seconds and the GUI never comes up.
//
//    Observed twice, so this is not theoretical:
//      - dsh-verify's `context` param: object type with no additionalProperties
//      - dsh-ui-drive's `mods`: { type: 'array', additionalItems: false } —
//        real JSON Schema, but this DSL's arrays accept only `items`
//
//    The rule set lives in scripts/lib/schema-dsl.mjs (a whitelist, so the next
//    unknown keyword is caught without anyone remembering to add it here), and
//    the rule set pins the known-bad cases. The previous
//    version of this section was a single-line regex that only asked whether an
//    object param mentioned additionalProperties — it could not see a wrong
//    keyword at all, and did not cover multi-line literals by its own admission.
for (const f of walk(join(root, 'plugins'))) {
  const ext = extname(f)
  if (ext !== '.js' && ext !== '.mjs') continue
  for (const v of validateSchemas(readFileSync(f, 'utf8'), { file: relative(root, f) })) {
    failures++
    console.error(`SCHEMA DSL VIOLATION at ${v.file}:${v.line} [${v.path}]: ${v.message}`)
  }
}

// 6. PowerShell 5.1 encoding guard: a UTF-8 .ps1 WITHOUT a BOM is decoded as
//    the system ANSI codepage on CN-locale Windows (GBK), which mangles the
//    Chinese comments so badly that string quotes get swallowed and the
//    whole script fails to parse (observed: every ui_drive action died with
//    "Unexpected token"). Every tracked .ps1 must start with EF BB BF.
for (const f of walk(root)) {
  if (isLocalOnly(f)) continue
  if (extname(f) !== '.ps1') continue
  const buf = readFileSync(f)
  if (!(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)) {
    failures++
    console.error('PS1 MISSING UTF-8 BOM (PowerShell 5.1 GBK parse break):', relative(root, f))
  }
}

// 7. DSH prompt-section guard. Before every agent turn the host renders all prompt sections and
//    contexts through its template engine: a "{{…}}" group must be a registered lowercase variable
//    name, otherwise rendering throws and EVERY agent turn fails ("malformed prompt variable
//    reference"), not just this plugin's tools. Observed: dsh-postman's guidance mentioned its own
//    {{变量}} placeholder syntax and broke every turn. Our texts never use prompt variables, so each
//    registration must be an object literal with `interpolate: false` (honoured for sections by every
//    0.2.x host; contexts only from 0.2.1, so keep context text free of double braces as well).
{
  let registrations = 0
  for (const dir of ['plugins', 'lib']) {
    for (const f of walk(join(root, dir))) {
      const ext = extname(f)
      if (ext !== '.js' && ext !== '.mjs') continue
      for (const r of findPromptRegistrations(readFileSync(f, 'utf8'))) {
        registrations++
        if (r.interpolateFalse) continue
        failures++
        const fix = r.literal ? 'add interpolate: false to the registration' : 'pass an object literal with interpolate: false (the check cannot see through a variable)'
        console.error(`PROMPT ${r.kind.toUpperCase()} NOT LITERAL at ${relative(root, f)}:${r.line}: ${fix}`)
      }
    }
  }
  if (registrations === 0) {
    failures++
    console.error('PROMPT SECTION SCAN FOUND NOTHING: the plugins register sections, so the scanner pattern has drifted')
  }
}

// 8. MCP 4-hint ToolAnnotations & schema-generated SYNOPSIS manual coverage guard.
//    Every tool in REGISTRY must emit explicit boolean readOnlyHint / destructiveHint /
//    idempotentHint / openWorldHint annotations, and its auto-generated SYNOPSIS must
//    include every declared parameter so manuals can never drift from runtime schemas.
{
  const names = registryToolNames()
  if (names.length === 0) {
    failures++
    console.error('TOOL REGISTRY EMPTY')
  }
  for (const name of names) {
    const ann = mcpAnnotations(name)
    if (
      !ann ||
      typeof ann.readOnlyHint !== 'boolean' ||
      typeof ann.destructiveHint !== 'boolean' ||
      typeof ann.idempotentHint !== 'boolean' ||
      typeof ann.openWorldHint !== 'boolean'
    ) {
      failures++
      console.error(`MCP ANNOTATIONS INCOMPLETE for ${name}:`, ann)
      continue
    }
    if (ann.readOnlyHint && (ann.destructiveHint || !ann.idempotentHint)) {
      failures++
      console.error(`MCP READ-ONLY ANNOTATION CONTRADICTION for ${name}:`, ann)
    }
    const synopsis = renderToolSynopsis(name)
    const manual = renderToolManual(name)
    for (const p of REGISTRY[name]?.params || []) {
      if (!synopsis.includes(p.name) || !manual.includes(p.name)) {
        failures++
        console.error(`TOOL SYNOPSIS/MANUAL DRIFT for ${name} param ${p.name}`)
      }
    }
  }
}

// 9. Bundled workflow SKILL.md pinned-tool manifest & invisible-Unicode guard (P0 + P2).
//    Prevents unknown frontmatter keys from being silently ignored (Goose #14471), rejects any
//    hidden smuggling/bidi Unicode inside bundled SKILL.md files, and verifies allowed_tools /
//    side_effect_tools stay 100% aligned with lib/tool-registry.mjs.
{
  try {
    const skills = loadBundledWorkflowSkills(root)
    if (skills.size < 5) {
      failures++
      console.error(`WORKFLOW SKILLS INCOMPLETE: expected >= 5 bundled skills, found ${skills.size}`)
    }
    for (const [skillName, spec] of skills) {
      for (const issue of validateWorkflowSkillSpec(spec, `skills/${skillName}/SKILL.md`)) {
        failures++
        console.error('WORKFLOW SKILL VIOLATION:', issue)
      }
    }
  } catch (err) {
    failures++
    console.error('WORKFLOW SKILL PARSE FAIL:', err.message)
  }
}

if (failures > 0) {
  console.error(`\nCHECK FAILED: ${failures} problem(s)`)
  process.exit(1)
}
console.log('CHECK PASSED: syntax OK, no private references, no nested dirs, tool schemas DSL-valid, ps1 encodings safe, prompt sections literal')
