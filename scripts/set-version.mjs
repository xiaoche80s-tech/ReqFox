import { readFileSync, writeFileSync } from 'node:fs'

const version = process.argv[2]
if (process.argv.length !== 3 || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)) {
  console.error('用法：npm run version:set -- X.Y.Z（例如 0.1.1）')
  process.exit(1)
}

// Validate all five files before writing any of them.
const changes = new Map()
for (const file of ['package.json', 'package-lock.json', 'src-tauri/tauri.conf.json']) {
  const source = readFileSync(file, 'utf8')
  const data = JSON.parse(source)
  data.version = version
  if (file === 'package-lock.json') data.packages[''].version = version
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const updated = JSON.stringify(data, null, 2).replaceAll('\n', newline) + newline
  if (source !== updated) changes.set(file, updated)
}

for (const file of ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']) {
  const source = readFileSync(file, 'utf8')
  const field = /^(name = "reqfox"\r?\nversion = ")[^"\r\n]+"/gm
  if (source.match(field)?.length !== 1) throw new Error(`无法确定 ${file} 中的 reqfox 版本`)
  const updated = source.replace(field, (_, prefix) => prefix + version + '"')
  if (source !== updated) changes.set(file, updated)
}

for (const [file, content] of changes) writeFileSync(file, content)
console.log(`ReqFox ${version}`)
