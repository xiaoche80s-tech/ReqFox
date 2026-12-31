// Two private test origins behind a loopback-only CONNECT proxy. No system trust changes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as secureServer } from 'node:https'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright'
import { chooseFile } from './file-input.mjs'

const root = process.argv[2]
const key = root + '/fixture.key'
const cert = root + '/fixture-ca.pem'
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=upload.test',
    '-addext',
    'subjectAltName=DNS:upload.test,DNS:sub.upload.test',
    '-keyout',
    key,
    '-out',
    cert,
  ],
  { stdio: 'ignore' },
)
const file = root + '/导入表格.xlsx'
const data = Buffer.alloc(1024 * 256 + 17, 0xff)
data.set([80, 75, 3, 4, 0, 1, 2, 3, 4, 5])

const listen = async (server) => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const read = async (req) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}
const originals = new Map()
const origin = await listen(
  secureServer(
    {
      key: readFileSync(key),
      cert: readFileSync(cert),
    },
    async (req, res) => {
      if (req.method === 'GET') {
        return res
          .writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' })
          .end('<input type=file><link rel="icon" href="data:,">')
      }
      const body = await read(req)
      assert(body.includes(data) && body.includes(Buffer.from('导入表格.xlsx')))
      assert.equal(originals.has(req.url), false)
      originals.set(req.url, { body, type: req.headers['content-type'] })
      res.writeHead(201).end('ok')
    },
  ),
)
const proxy = createServer(async (req, res) => {
  const original = originals.get(req.url)
  const body = await read(req)
  if (!original || !body.equals(original.body) || original.type !== req.headers['content-type']) {
    return res.writeHead(400).end('mismatch')
  }
  res.writeHead(200).end('identical')
})
proxy.on('connect', (req, socket, head) => {
  if (!['upload.test:443', 'sub.upload.test:443'].includes(req.url)) return socket.destroy()
  const upstream = connect(origin, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n')
    upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  socket.on('error', () => upstream.destroy())
  upstream.on('error', () => socket.destroy())
})
const port = await listen(proxy)
console.log(port)
for await (const job of createInterface({ input: process.stdin })) {
  const [name, scope] = job.split(' ')
  const profile = readFileSync(root + '/' + name, 'utf8')
  const [cdp] = readFileSync(profile + '/DevToolsActivePort', 'utf8').split('\n')
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + cdp, { timeout: 8000 })
  const page = browser.contexts()[0].pages()[0]
  await page
    .getByText(scope === 'all' ? '文件上传抓包 · 所有域名' : '文件上传抓包 · 指定域名')
    .waitFor({ timeout: 5000 })
  const upload = async (host, path, size = data.length) => {
    const contents = Buffer.alloc(size, 0x78)
    data.copy(contents)
    writeFileSync(file, contents)
    const response = await page.goto('https://' + host + '/', { timeout: 10000 })
    assert.equal(response.status(), 200)
    await chooseFile(page, file)
    const status = await page.evaluate(async (path) => {
      const form = new FormData()
      form.append('category', '中文')
      form.append('sheet', document.querySelector('input').files[0])
      form.append('category', '第二项')
      return (await fetch(path, { method: 'POST', body: form })).status
    }, path)
    assert.equal(status, 201)
    assert(originals.get(path).body.includes(contents))
  }
  const first = '/' + name + '-' + scope
  await upload('upload.test', first)
  if (scope === 'all') {
    await upload('sub.upload.test', first + '-sub')
    if (name === 'Chrome') {
      await upload('upload.test', '/near', 8 * 1024 * 1024 - 1024)
      await upload('upload.test', '/over', 8 * 1024 * 1024)
    }
  } else {
    // On the allow-list run a subdomain must still see the untrusted test origin.
    await assert.rejects(
      page.goto('https://sub.upload.test/', { timeout: 10000 }),
      /ERR_CERT_AUTHORITY_INVALID/,
    )
  }
  console.log(originals.get(first).body.length)
}
process.exit(0)
