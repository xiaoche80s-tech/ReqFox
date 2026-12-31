// Disposable origin used by the two managed browsers and an unproxied control.
import { chromium } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { checkCodex } from './codex.mjs'
import { chooseFile } from './file-input.mjs'

const [root, executable, chrome] = process.argv.slice(2)
const host = Object.entries(networkInterfaces())
  .filter(([name]) => /^en\d+$/.test(name))
  .flatMap(([, addrs]) => addrs || [])
  .find((a) => a.family === 'IPv4' && !a.internal)?.address
assert(host, 'For this test connect your Mac to a local network')
const prefix = '/' + randomUUID()
const arrivals = []
const server = createServer(async (req, res) => {
  if (!req.url.startsWith(prefix + '/')) return res.writeHead(404).end()
  if (req.url === prefix + '/') {
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><title>Local test</title><link rel="icon" href="data:,">')
  }
  const data = []
  for await (const chunk of req) data.push(chunk)
  const body = Buffer.concat(data).toString()
  arrivals.push({ path: req.url, body, headers: req.headers })
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Set-Cookie': 'token=test-cookie; HttpOnly; SameSite=Strict',
  })
  res.end(JSON.stringify({ accepted: true, body }))
})
server.listen(0, host)
await once(server, 'listening')
const base = 'http://' + host + ':' + server.address().port + prefix + '/'

const managed = async (name) => {
  const profile = readFileSync(root + '/' + name, 'utf8')
  const [port] = readFileSync(profile + '/DevToolsActivePort', 'utf8').split('\n')
  return chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 10000 })
}
const core = await Promise.all(['Chrome', 'Edge'].map(managed))
const control = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-first-run'] })
async function traffic(page, label) {
  await page.goto(base, { timeout: 15000 })
  await page.evaluate(
    async ({ label, base }) => {
      for (let i = 0; i < 100; i++) {
        const response = await fetch(base + label + '/' + i + '?n=a&n=b&token=test-secret', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'test-key',
            Authorization: 'Bearer fixture-only',
          },
          body: JSON.stringify({ value: 1, label, i, text: '你好🌍' }),
        })
        if (!(await response.json()).accepted) throw Error('fixture did not accept request')
      }
    },
    { label, base },
  )
}
const pages = core.map((browser) => browser.contexts()[0].pages()[0])
await Promise.all([
  traffic(pages[0], 'Chrome'),
  traffic(pages[1], 'Edge'),
  traffic(await control.newPage(), 'control'),
])
await control.close()
assert.equal(arrivals.length, 300)

// Chrome's built-in bypass sends these directly. Only the browser event
// channel can capture them, even on hosts without a system proxy.
const local = createServer(async (req, res) => {
  if (req.url === '/jump') return res.writeHead(302, { Location: '/local' }).end()
  if (req.url === '/local')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><title>Test</title><link rel="icon" href="data:,"><input type=file>')
  if (req.method !== 'POST') return res.writeHead(404).end()
  const data = []
  for await (const chunk of req) data.push(chunk)
  res.writeHead(201, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
  res.end(gzipSync(Buffer.concat(data)))
})
local.listen(0, '127.0.0.1')
await once(local, 'listening')
const loopback = 'http://127.0.0.1:' + local.address().port
const sheet = root + '/example.xlsx'
writeFileSync(sheet, 'synthetic-file-contents')
for (const [i, browser] of core.entries()) {
  const page = await browser.contexts()[0].newPage()
  await page.goto(loopback + '/jump')
  const value = await page.evaluate(async (i) => {
    const response = await fetch('/echo?q=1&q=2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Check': 'loopback' },
      body: JSON.stringify({ i, value: '中文🌍' }),
    })
    return response.json()
  }, i)
  assert.deepEqual(value, { i, value: '中文🌍' })
  await chooseFile(page, sheet)
  const uploaded = await page.evaluate(async () => {
    const form = new FormData()
    form.append('type', '导入')
    form.append('sheet', document.querySelector('input').files[0])
    return (await fetch('/file', { method: 'POST', body: form })).text()
  })
  assert(uploaded.includes('synthetic-file-contents'))
}
console.log(JSON.stringify({ base, loopback, count: arrivals.length }))

let client
async function mcp({ ...cmd }) {
  const c = new Client({ name: 'flowlens-tests', version: '1.0' })
  const transport = new StdioClientTransport({ command: executable, args: ['--mcp', cmd.socket] })
  if (cmd.action === 'revoked' || cmd.action === 'ended') {
    await assert.rejects(client.listTools())
    await assert.rejects(c.connect(transport))
    client = null
    return
  }
  if (client) await assert.rejects(client.listTools())
  await c.connect(transport)
  client = c
  const tools = await client.listTools()
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), [
    'get_body',
    'get_exchange',
    'list_exchanges',
    'list_sessions',
  ])
  assert(tools.tools.every((t) => t.annotations.readOnlyHint))
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args })
    assert(!result.isError)
    return JSON.parse(result.content[0].text)
  }
  const sessions = await call('list_sessions')
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].browser, 'Chrome')
  const page = await call('list_exchanges', { query: '/Chrome/', offset: 1, limit: 5 })
  assert.equal(page.exchanges.length, 5)
  assert(page.hasMore)
  assert.equal((await call('list_exchanges', { query: '/Edge/' })).exchanges.length, 0)
  const summary = JSON.stringify(await call('get_exchange', { id: cmd.id }))
  assert(!/test-key|test-cookie|fixture-only|test-secret|你好/.test(summary))
  assert(summary.includes('redacted'))
  await assert.rejects(call('get_exchange', { id: cmd.other }))
  await assert.rejects(call('get_exchange', { id: cmd.replay }))
  await assert.rejects(call('get_body', { id: cmd.other, side: 'request' }))
  if (!cmd.bodies) await assert.rejects(call('get_body', { id: cmd.id, side: 'request' }))
  else {
    const params = { id: cmd.id, side: 'request' }
    const text = (await call('get_body', params)).text
    assert(text.includes('你好🌍'))
    const offset = text.indexOf('你好')
    const chunk = await call('get_body', { ...params, offset, length: 3 })
    assert.equal(chunk.text, '你好🌍')
    assert(chunk.hasMore)
    assert((await call('get_body', { id: cmd.id, side: 'response' })).text.includes('accepted'))
    if (process.env.FLOWLENS_TEST_CODEX) await checkCodex(executable, cmd.socket, cmd.id)
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line)
  if (cmd.action === 'stop') break
  if (cmd.action === 'count') {
    const last = arrivals.at(-1)
    assert.equal(arrivals.length, 301)
    assert.deepEqual(JSON.parse(last.body), { value: 2, text: '重发' })
    assert.equal(last.headers['x-test'], 'modified')
    assert.equal(last.headers['x-api-key'], undefined)
    assert.equal(last.headers.authorization, undefined)
    assert.equal(last.headers.cookie, undefined)
    assert(last.path.endsWith('/edited?n=a&n=b'))
  } else await mcp(cmd)
  console.log('ok')
}
server.close()
local.close()
process.exit(0)
