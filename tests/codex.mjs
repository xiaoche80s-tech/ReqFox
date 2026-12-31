// Optional interoperability check. Never use the user's Codex configuration.
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

export async function checkCodex(command, socket, exchange) {
  const home = mkdtempSync(join(tmpdir(), 'flowlens-codex-'))
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: home, CODEX_HOME: home }
  const options = { cwd: home, env }
  let server
  try {
    execFileSync('codex', ['mcp', 'add', 'flowlens', '--', command, '--mcp', socket], options)
    server = spawn('codex', ['app-server'], { ...options, timeout: 30000, stdio: ['pipe', 'pipe', 'ignore'] })
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
    let id = 0
    const emit = (message) => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    async function call(method, params) {
      emit({ method, params, id: ++id })
      for (;;) {
        const line = await lines.next()
        assert(!line.done, 'Codex closed before responding to ' + method)
        const response = JSON.parse(line.value)
        if (response.id !== id) continue
        if (response.error) throw Error(method + ': ' + response.error.message)
        return response.result
      }
    }
    await call('initialize', {
      clientInfo: { name: 'flowlens-test', version: '1.0' },
      capabilities: { experimentalApi: true },
    })
    emit({ method: 'initialized' })
    // No model turn is submitted. Only operate on the synthetic requests above.
    const { thread } = await call('thread/start', { cwd: home, ephemeral: true })
    const threadId = thread.id
    const { data } = await call('mcpServerStatus/list', { threadId, serverName: 'flowlens' })
    assert.deepEqual(Object.keys(data[0]?.tools ?? {}).sort(), [
      'get_body',
      'get_exchange',
      'list_exchanges',
      'list_sessions',
    ])
    const invoke = async (tool, args) => {
      const result = await call('mcpServer/tool/call', {
        threadId,
        server: 'flowlens',
        tool,
        arguments: args,
      })
      assert(!result.isError)
      return JSON.parse(result.content[0].text)
    }
    const sessions = await invoke('list_sessions', {})
    assert.equal(sessions[0].browser, 'Chrome')
    assert.equal(sessions[0].allowBodies, true)
    const page = await invoke('list_exchanges', { query: '/Chrome/', limit: 1 })
    assert.equal(page.exchanges.length, 1)
    const detail = await invoke('get_exchange', { id: exchange })
    assert(!/test-secret|test-key|test-cookie|fixture-only/.test(JSON.stringify(detail)))
    const body = await invoke('get_body', { id: exchange, side: 'request' })
    assert(body.text.includes('你好🌍'))
    console.error('Codex app-server discovered and called all four ReqFox tools.')
  } finally {
    if (server && server.exitCode === null && !server.signalCode) {
      const closed = once(server, 'close')
      server.kill()
      await closed
    }
    rmSync(home, { recursive: true, force: true })
  }
}
