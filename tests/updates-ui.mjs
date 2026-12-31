import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { preview } from 'vite'

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
let browser
try {
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 920, height: 600 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const url = server.resolvedUrls.local[0]
  await page.route('**/*', (route) =>
    route.request().url().startsWith(url) ? route.continue() : route.abort(),
  )
  await page.clock.install()
  // Simulate the local cache across restarts. No installer is downloaded or executed.
  await page.addInitScript(() => {
    window.isTauri = true
    window.calls = []
    const update = {
      version: '0.1.2',
      fileName: 'ReqFox_0.1.2_macOS-arm64.zip',
      notes: '测试更新 <b>保留纯文本</b>',
      size: 1048576,
      ready: sessionStorage.ready === 'yes',
    }
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (command, args) => {
        if (command === 'snapshot') {
          return { sessions: [], installed: [], share: null, changes: { rows: [], revision: 1 } }
        }
        window.calls.push([command, args?.version, args?.reveal])
        if (command === 'update_status') return { current: '0.1.1', update: update.ready ? update : null }
        if (command === 'check_update') {
          if (sessionStorage.offline) throw '网络不可用'
          return { current: '0.1.1', update: window.latest ? null : update }
        }
        if (command === 'download_update') {
          args.onProgress.onmessage(update.size / 2)
          await new Promise((resolve) => { window.finishDownload = resolve })
          sessionStorage.ready = 'yes'
          return { ...update, ready: true }
        }
        if (command === 'open_update') {
          if (window.noHandler && !args.reveal) throw '系统无法打开安装包'
          if (window.damaged) throw '安装包已丢失或损坏，请重新下载'
          return
        }
        throw Error(command)
      },
    }
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const settings = async () => {
    await button('设置').click()
    await button('软件更新').click()
    await page.getByRole('heading', { name: 'ReqFox 0.1.1' }).waitFor()
  }
  await page.goto(url)
  await dialog.getByText('测试更新 <b>保留纯文本</b>').waitFor()
  assert.match(await dialog.innerText(), /ReqFox 0\.1\.2/)
  assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await button('稍后提醒').click()
  await settings()
  assert(await page.locator('.settings-nav').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await button('检查更新').click()
  await dialog.waitFor()
  assert.deepEqual(await page.evaluate(() => window.calls.map(([cmd]) => cmd)), [
    'update_status', 'check_update', 'check_update',
  ])
  await button('立即下载').click()
  await page.waitForFunction(() => document.querySelector('progress')?.position === 0.5)
  await page.evaluate(() => window.finishDownload())
  await button('稍后安装').click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await page.evaluate(() => window.calls.slice(3)), [['download_update', '0.1.2', undefined]])

  await page.evaluate(() => { sessionStorage.offline = 'yes' })
  await page.reload()
  await dialog.getByText(/退出 ReqFox 会清空抓包记录/).waitFor()
  await button('立即安装').click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(await page.evaluate(() => window.calls.slice(2)), [['open_update', '0.1.2', false]])
  await settings()
  await page.getByText('网络不可用').waitFor()
  await page.evaluate(() => { window.noHandler = true })
  await button('立即安装').click()
  await button('显示文件位置').click()
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ['open_update', '0.1.2', true])
  await page.evaluate(() => {
    window.noHandler = false
    window.damaged = true
  })
  await button('立即安装').click()
  await button('重新下载').waitFor()
  assert.equal(await button('立即安装').count(), 0)

  await page.evaluate(() => {
    delete sessionStorage.offline
    window.latest = true
  })
  await button('检查更新').click()
  await page.getByText('已是最新版本').waitFor()
  const checks = () => page.evaluate(() => window.calls.filter(([cmd]) => cmd === 'check_update').length)
  await page.clock.fastForward(23 * 60 * 60 * 1000)
  assert.equal(await checks(), 2)
  await page.clock.fastForward(60 * 60 * 1000)
  assert.equal(await checks(), 3)
  assert.equal(await dialog.count(), 0)
  assert.deepEqual(errors, [])
  console.log('Update consent, progress, offline restart, install handoff, corruption and daily checks passed.')
} finally {
  await browser?.close()
  await server.close()
}
