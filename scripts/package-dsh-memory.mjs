#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createPrivateReferenceScanner } from './lib/private-references.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pluginName = 'dsh-memory'
const pluginDir = join(root, 'plugins', pluginName)
const pluginPackage = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
const version = pluginPackage.version
const distDir = join(root, '.dsh-agent-toolchain', 'dist')
const stageDir = join(distDir, 'pack', pluginName)
const target = `${process.platform}-${process.arch}`
const nativeSource = resolve(process.env.DSH_MEMORY_STORE_PACKAGE_NATIVE || join(pluginDir, 'bin', target, 'memory-store.node'))
const packageFiles = []

if (!existsSync(nativeSource)) {
  throw new Error(`Missing ${target} memory-store.node. Build with DSH_MEMORY_STORE_OUTPUT_DIR=<dir> npm run build:memory-store.`)
}
if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('The standalone dsh-memory package currently targets Windows x64 DSH profiles.')
}

// Only package the plugin entry, its worker entry points and reachable modules.
const sourceFiles = ['index.js', 'lib/client.js', 'lib/semantic-embedding-worker.mjs'].map(file => join(pluginDir, file))
const shared = new Map()
const seen = new Set()
const queue = [...sourceFiles]
function localFiles(file, source) {
  const results = []
  const regex = /(['"`])((?:\.\.\/)+(?:[^'"`\\]+)|\.(?:\/[^'"`\\]+))\1/g
  for (const match of source.matchAll(regex)) {
    const spec = match[2].split('${')[0]
    const resolved = resolve(dirname(file), spec)
    if (existsSync(resolved) && statSync(resolved).isFile()) results.push({ spec, resolved })
  }
  return results
}
while (queue.length) {
  const file = queue.pop()
  if (seen.has(file)) continue
  seen.add(file)
  if (relative(root, file).replaceAll('\\', '/').startsWith('plugins/dsh-memory/')) packageFiles.push(relative(pluginDir, file))
  const source = readFileSync(file, 'utf8')
  for (const { resolved } of localFiles(file, source)) {
    const rel = relative(root, resolved).replace(/\\/g, '/')
    if (rel.startsWith('lib/') && rel.endsWith('.mjs')) {
      const key = basename(resolved)
      const previous = shared.get(key)
      if (previous && previous !== resolved) throw new Error(`Shared module basename collision: ${key}`)
      if (!previous) {
        shared.set(key, resolved)
        queue.push(resolved)
      }
    } else if (rel.startsWith(`plugins/${pluginName}/`) && /\.(mjs|js)$/.test(resolved)) {
      queue.push(resolved)
    }
  }
}

rmSync(stageDir, { recursive: true, force: true })
mkdirSync(stageDir, { recursive: true })
for (const name of ['README.md', 'package.json', 'cordis.patch.yml']) {
  copyFileSync(join(pluginDir, name), join(stageDir, name))
}
copyFileSync(join(root, 'LICENSE'), join(stageDir, 'LICENSE'))
copyFileSync(join(pluginDir, 'LICENSE-MIT'), join(stageDir, 'LICENSE-MIT'))
for (const pluginRel of packageFiles) {
  const file = join(pluginDir, pluginRel)
  const output = join(stageDir, pluginRel)
  mkdirSync(dirname(output), { recursive: true })
  const sharedPrefix = pluginRel === 'index.js' ? './lib/_shared/' : './_shared/'
  const source = readFileSync(file, 'utf8').replace(/(['"`])((?:\.\.\/)+lib\/[^'"`]+)\1/g, (match, quote, spec) =>
    `${quote}${sharedPrefix}${spec.replace(/^((?:\.\.\/)+lib\/)/, '')}${quote}`)
  writeFileSync(output, source, 'utf8')
}
for (const [name, file] of shared) {
  const output = join(stageDir, 'lib', '_shared', name)
  mkdirSync(dirname(output), { recursive: true })
  const source = readFileSync(file, 'utf8').replaceAll(`../plugins/${pluginName}/lib/`, '../')
  writeFileSync(output, source, 'utf8')
}

const nativeDest = join(stageDir, 'bin', 'win32-x64', 'memory-store.node')
mkdirSync(dirname(nativeDest), { recursive: true })
copyFileSync(nativeSource, nativeDest)

const scanPrivate = createPrivateReferenceScanner()
for (const name of readdirSync(stageDir, { recursive: true })) {
  const file = join(stageDir, name)
  if (!statSync(file).isFile()) continue
  const content = readFileSync(file)
  if (file.endsWith('.node')) {
    const printable = content.toString('latin1') + '\n' + content.toString('utf16le')
    if (/\.pdb\b|(?:[A-Z]:[\\/])?Users[\\/][^\s\0]{1,100}|source[\\/]repos/i.test(printable)) {
      throw new Error('Native module contains a debug symbol or machine-specific path.')
    }
    continue
  }
  if (scanPrivate(content.toString('utf8'))) throw new Error('Private reference found in package file ' + relative(stageDir, file))
}

const hostSdk = join(stageDir, 'node_modules', '@deepseek-ai', 'dsh-tools')
mkdirSync(hostSdk, { recursive: true })
writeFileSync(join(hostSdk, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', exports: './index.js' }), 'utf8')
writeFileSync(join(hostSdk, 'index.js'), 'export function defineTool(value) { return value }\n', 'utf8')
const probeSource = `const plugin = await import(${JSON.stringify(pathToFileURL(join(stageDir, 'index.js')).href)});\n` +
  `const names=[]; plugin.apply({effect(fn){fn()},tools:{register(t){names.push(t.name);return ()=>{}}},systemPrompt:{section(){return ()=>{}}}});\n` +
  `if(names.length!==10 || !names.includes('memory_vectorize_pending')) throw new Error('Tool registration mismatch: '+names.length);\n` +
  `console.log('PLUGIN GRAPH OK',names.length);\n`
const probe = spawnSync(process.execPath, ['--input-type=module', '--eval', probeSource], {
  cwd: stageDir, encoding: 'utf8', windowsHide: true,
})
rmSync(join(stageDir, 'node_modules'), { recursive: true, force: true })
if (probe.status !== 0 || !probe.stdout.includes('PLUGIN GRAPH OK 10')) {
  throw new Error('Packaged plugin load failed.\n' + probe.stdout + '\n' + probe.stderr)
}

const artifact = join(distDir, `${pluginName}-${version}-win32-x64.tgz`)
mkdirSync(distDir, { recursive: true })
const npmCli = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
if (!existsSync(npmCli)) throw new Error('Cannot locate npm CLI beside the current Node.js executable.')
const packed = spawnSync(process.execPath, [npmCli, 'pack', '--pack-destination', distDir], { cwd: stageDir, encoding: 'utf8', windowsHide: true })
if (packed.status !== 0) throw new Error('npm pack failed.\n' + packed.stdout + '\n' + packed.stderr)
const created = packed.stdout.split(/\r?\n/).map((line) => line.trim()).findLast((line) => line.endsWith('.tgz'))
if (!created) throw new Error('npm pack produced no .tgz artifact.')
const npmArtifact = join(distDir, created)
if (resolve(npmArtifact) !== resolve(artifact)) {
  rmSync(artifact, { force: true })
  cpSync(npmArtifact, artifact)
  rmSync(npmArtifact, { force: true })
}

const listing = spawnSync('tar.exe', ['-tf', artifact], { encoding: 'utf8', windowsHide: true })
if (listing.status !== 0) throw new Error('Cannot inspect npm archive contents.\n' + listing.stderr)
const entries = listing.stdout.split(/\r?\n/).filter(Boolean)
for (const expected of ['package/index.js', 'package/lib/client.js', 'package/package.json', 'package/LICENSE', 'package/cordis.patch.yml', 'package/lib/_shared/tool-registry.mjs', 'package/lib/memory.mjs', 'package/bin/win32-x64/memory-store.node']) {
  if (!entries.includes(expected)) throw new Error('Package is missing ' + expected)
}
const checksum = createHash('sha256').update(readFileSync(artifact)).digest('hex')
writeFileSync(artifact + '.sha256', `${checksum}  ${basename(artifact)}\n`, 'utf8')
console.log(probe.stdout.trim())
console.log(`PACKAGED ${pluginPackage.name}@${version}`)
console.log(`FILES ${entries.length}`)
console.log(`ARTIFACT ${artifact}`)
console.log(`SHA256 ${checksum}`)
