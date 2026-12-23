import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const targets = {
  win32: { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc', ia32: 'i686-pc-windows-msvc' },
  linux: { x64: 'x86_64-unknown-linux-gnu', arm64: 'aarch64-unknown-linux-gnu' },
  darwin: { x64: 'x86_64-apple-darwin', arm64: 'aarch64-apple-darwin' },
}
const target = targets[process.platform]?.[process.arch]
if (!target) throw new Error('Unsupported trace-fold platform: ' + process.platform + '-' + process.arch)
const targetDir = join(root, '.dsh-agent-toolchain', 'native')
const env = { ...process.env }
if (process.platform === 'win32') env.RUSTFLAGS = [env.RUSTFLAGS, '-C target-feature=+crt-static'].filter(Boolean).join(' ')
const flags = env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? (env.RUSTFLAGS || "").split(/\s+/).filter(Boolean)
for (const prefix of [root, env.CARGO_HOME, env.USERPROFILE, env.HOME].filter(Boolean)) {
  flags.push("--remap-path-prefix=" + prefix + "=/build")
}
if (process.platform === 'win32') {
  flags.push('-C', 'link-arg=/DEBUG:NONE')
}
env.CARGO_ENCODED_RUSTFLAGS = flags.join("\x1f")
const result = spawnSync('cargo', [
  'build', '--release', '--locked', '--manifest-path', join(root, 'native', 'trace-fold', 'Cargo.toml'),
  '--target', target, '--target-dir', targetDir,
], { cwd: root, env, stdio: 'inherit', windowsHide: true })
if (result.error) throw new Error('Cannot run cargo. Install Rust and platform build tools.', { cause: result.error })
if (result.status !== 0) process.exit(result.status ?? 1)
const library = process.platform === 'win32' ? 'dsh_trace_fold.dll'
  : process.platform === 'darwin' ? 'libdsh_trace_fold.dylib' : 'libdsh_trace_fold.so'
const bin = join(root, 'plugins', 'dsh-perf', 'bin', `${process.platform}-${process.arch}`)
mkdirSync(bin, { recursive: true })
copyFileSync(join(targetDir, target, 'release', library), join(bin, 'trace-fold.node'))
console.log('Built trace-fold Node-API module: ' + join(bin, 'trace-fold.node'))
