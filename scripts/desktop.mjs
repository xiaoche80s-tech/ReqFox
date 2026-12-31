import './proxy.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import config from '../src-tauri/tauri.conf.json' with { type: 'json' }

const tools = join(process.cwd(), '.tools')
const bin = join(tools, 'cargo', 'bin')
if (existsSync(join(bin, process.platform === 'win32' ? 'cargo.exe' : 'cargo'))) {
  process.env.CARGO_HOME = join(tools, 'cargo')
  process.env.RUSTUP_HOME = join(tools, 'rustup')
  process.env.PATH = bin + delimiter + process.env.PATH
}
const args = process.argv.slice(2)
if (args[0] === 'e2e') {
  const options = { cwd: 'src-tauri', stdio: 'inherit' }
  const proxySettings = () => execFileSync('/usr/sbin/scutil', ['--proxy'])
  const initial = process.platform === 'darwin' && proxySettings()
  try {
    if (!process.env.REQFOX_TEST_APP) execFileSync('cargo', ['build'], options)
    execFileSync('cargo', ['test', 'browsers_replay_mcp', '--', '--ignored', '--nocapture'], options)
  } finally {
    if (initial && !initial.equals(proxySettings())) throw Error('系统代理配置在测试期间发生变化')
  }
  process.exit(0)
}
const cargo = ['test', 'clippy', 'fmt'].includes(args[0])
// Run the JS entry point directly so Windows does not need a shell for tauri.cmd.
const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'))
const result = spawnSync(cargo ? 'cargo' : process.execPath, cargo ? args : [cli, ...args], {
  stdio: 'inherit',
  cwd: cargo ? 'src-tauri' : '.',
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1

if (process.platform === 'darwin' && args[0] === 'build' && result.status === 0) {
  const bundle = `src-tauri/target/release/bundle/macos/${config.productName}.app`
  const app = `/Applications/${config.productName}.app`
  const archive = process.env.REQFOX_MACOS_ZIP
  try {
    // Preserve all signed libraries and relative symlinks in the upstream app.
    execFileSync('ditto', ['src-tauri/binaries/mitmproxy.app', bundle + '/Contents/Helpers/mitmproxy.app'])
    execFileSync('codesign', ['--force', '--sign', '-', bundle], { stdio: 'inherit' })
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle])
    if (archive) {
      execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, archive])
      console.log('Packaged ' + archive)
    } else {
      installMacApp(bundle, app)
    }
  } finally {
    rmSync(bundle, { recursive: true, force: true })
  }
}

function installMacApp(bundle, app) {
  const current = lstatSync(app, { throwIfNoEntry: false })
  const bundleId = path => execFileSync('plutil', [
    '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(path, 'Contents/Info.plist'),
  ], { encoding: 'utf8' }).trim()
  if (bundleId(bundle) !== config.identifier) throw Error(`应用标识不匹配：${bundle}`)
  if (current && (!current.isDirectory() || bundleId(app) !== config.identifier)) {
    throw Error(`不能覆盖同名的其他应用或链接：${app}`)
  }

  // Stage on the destination volume so updates replace the entire signed bundle.
  const stage = mkdtempSync(join(dirname(app), `.${config.productName}-`))
  const next = join(stage, `${config.productName}.app`)
  const previous = join(stage, 'previous')
  let installed = false
  try {
    execFileSync('ditto', [bundle, next])
    execFileSync('codesign', ['--verify', '--deep', '--strict', next])
    if (current) renameSync(app, previous)
    renameSync(next, app)
    installed = true
  } catch (error) {
    if (existsSync(previous)) renameSync(previous, app)
    throw error
  } finally {
    if (installed || !existsSync(previous)) rmSync(stage, { recursive: true })
  }
  // Spotlight can skip a bundle moved out of a hidden staging directory.
  execFileSync('touch', ['-c', app])
  spawnSync('mdimport', ['-i', app], { stdio: 'inherit' })
  console.log('Installed ' + app)
}
