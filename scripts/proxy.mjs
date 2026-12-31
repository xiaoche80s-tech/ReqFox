import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const bin = join(root, 'src-tauri', 'binaries')
const tools = join(root, '.tools')
const version = '12.3.2'
const platform = `${process.platform}-${process.arch}`
// SHA-256 values from downloads.mitmproxy.org/12.3.2/mitmproxy-12.3.2.sigstore.
const release = {
  'darwin-arm64': {
    suffix: 'macos-arm64.tar.gz',
    checksum: '4ed01ce49be12ba56c0f07f209fd720bfaeab97309e8567709b02078b2971bd8',
    program: 'mitmproxy.app/Contents/MacOS/mitmdump',
  },
  'win32-x64': {
    suffix: 'windows-x86_64.zip',
    checksum: '7c0df697f90f2205b506ce35615cab37573ea689ae2d6bcafd332e8754cd228f',
    program: 'flowlens-mitmdump-x86_64-pc-windows-msvc.exe',
  },
  'linux-x64': {
    suffix: 'linux-x86_64.tar.gz',
    checksum: '76d44fbaaf15eeedad04477e768de6e13053ce03ca137be9676c1a90d80e4042',
    program: 'flowlens-mitmdump-x86_64-unknown-linux-gnu',
  },
  'linux-arm64': {
    suffix: 'linux-aarch64.tar.gz',
    checksum: '5fb889f1366628d15ebbdfd713a82548fa76a2e94cc4e64dcb41b76dea1148a3',
    program: 'flowlens-mitmdump-aarch64-unknown-linux-gnu',
  },
}[platform]
if (!release) throw new Error(`尚未支持此平台的代理引擎：${platform}`)

const program = join(bin, release.program)
if (!existsSync(program)) {
  const filename = `mitmproxy-${version}-${release.suffix}`
  const archive = join(tools, filename)
  mkdirSync(tools, { recursive: true })
  mkdirSync(bin, { recursive: true })
  const valid = () =>
    existsSync(archive) &&
    createHash('sha256').update(readFileSync(archive)).digest('hex') === release.checksum
  if (!valid()) {
    const url = `https://downloads.mitmproxy.org/${version}/${filename}`
    execFileSync('curl', ['-fSL', '--retry', '3', '-o', archive, url], { stdio: 'inherit' })
    if (!valid()) throw new Error('代理程序校验失败')
  }
  if (process.platform === 'darwin') {
    execFileSync('tar', ['-xzf', archive, '-C', bin])
  } else {
    // Windows ships bsdtar with zip support. Git's tar can be first on PATH.
    const windows = process.platform === 'win32'
    const tar = windows ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
    const name = windows ? 'mitmdump.exe' : 'mitmdump'
    execFileSync(tar, ['-xf', archive, '-C', tools, name])
    renameSync(join(tools, name), program)
  }
}
