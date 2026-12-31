import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright'
import { preview } from 'vite'

const requests = []
const origin = createServer(async (req, res) => {
  const parts = []
  for await (const chunk of req) parts.push(chunk)
  const body = Buffer.concat(parts).toString()
  requests.push({ body, headers: req.headers })
  res.writeHead(requests.length === 1 ? 200 : 400, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ response: { received: JSON.parse(body), count: requests.length } }))
})
origin.listen(0, '127.0.0.1')
await once(origin, 'listening')
const url = 'http://127.0.0.1:' + origin.address().port + '/orders'
const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
const runner = spawn(
  process.execPath,
  ['scripts/desktop.mjs', 'test', 'library_ui_bridge', '--', '--ignored', '--nocapture'],
  {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, FLOWLENS_LIBRARY_FIXTURE: url },
  },
)
const exit = once(runner, 'exit')
const lines = createInterface({ input: runner.stdout })
const queue = []
const ready = Promise.withResolvers()
lines.on('line', (line) => {
  if (line.includes('FLOWLENS_READY')) ready.resolve()
  const pos = line.indexOf('FLOWLENS_RESULT ')
  if (pos < 0) return
  const result = JSON.parse(line.slice(pos + 'FLOWLENS_RESULT '.length))
  const pending = queue.shift()
  if ('Err' in result) pending.reject(new Error(result.Err))
  else pending.resolve(result.Ok)
})
exit.then(() => {
  ready.reject(Error('Test process exited before opening the library'))
  for (const q of queue) q.reject(Error('Test process exited'))
})
let browser, page
const errors = []
const button = (name, parent = page) => parent.getByRole('button', { name, exact: true })
const click = (name, parent) => button(name, parent).click()
const input = (name, parent = page) => parent.getByLabel(name, { exact: true })
const layoutReady = () =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
const shot = async (file) => {
  if (process.env.FLOWLENS_SCREENSHOTS && page) {
    await page.screenshot({
      animations: 'disabled',
      path: process.env.FLOWLENS_SCREENSHOTS + '/' + file + '.png',
    })
  }
}
const viewport = async (width, height, name) => {
  await page.setViewportSize({ width, height })
  await layoutReady()
  await shot(name)
  const overflow = await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        '.brand,.debug-header,.settings-nav,.library-header,.library-title,.library-tabs,.library-split,.library-tree,.usage,.request-bar,.detail-title,.send-split',
      ),
    ]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className),
  )
  assert.deepEqual(overflow, [], 'horizontal overflow at ' + width + 'px')
}
try {
  await ready.promise
  browser = await chromium.launch({ channel: 'chrome' })
  page = await browser.newPage({ viewport: { width: 1320, height: 820 } })
  page.setDefaultTimeout(6000)
  await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }))
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (msg) => {
    if (['warning', 'error'].includes(msg.type())) errors.push(msg.text())
  })
  let sessions = []
  await page.exposeFunction('invokeTest', async (command, args) => {
    const promise = Promise.withResolvers()
    queue.push(promise)
    runner.stdin.write(JSON.stringify({ command, args }) + '\n')
    const result = await promise.promise
    if (command === 'snapshot') result.sessions = sessions
    return result
  })
  await page.addInitScript(() => {
    window.__TAURI_INTERNALS__ = { invoke: window.invokeTest }
  })
  await page.goto(server.resolvedUrls.local[0])
  assert.equal(await page.title(), 'ReqFox')
  assert(page.url().startsWith(server.resolvedUrls.local[0]))
  await button('网络调试').waitFor()
  assert.equal(await page.locator('.brand').innerText(), 'ReqFox')
  await page.locator('.brand img').evaluate((icon) => icon.decode())
  await page.bringToFront()
  await layoutReady()
  assert.equal(await page.locator('vite-error-overlay').count(), 0)
  console.log('Page and primary controls ready at ' + page.url())
  const dialog = page.getByRole('dialog')
  const tree = page.locator('.library-tree')
  const item = (name) => tree.locator('button.tree-request').filter({ hasText: name })
  const open = async (name) => {
    await item(name).first().click()
    await page.locator('.library-title input').waitFor()
  }

  const notes = '适用于订单状态异常。\n核对订单号，勿重复提交。'
  const usage = page.locator('.usage summary')
  const instructions = page.locator('.usage textarea')
  const handle = (name) => page.getByRole('separator', { name, exact: true }).first()
  const drag = async (name, pixels) => {
    const bar = handle(name)
    await layoutReady()
    const start = await bar.boundingBox()
    assert(start, name + ' must have a resize handle')
    const x = start.x + start.width / 2,
      y = start.y + start.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + pixels, y, { steps: 8 })
    await page.mouse.up()
    await layoutReady()
    const end = await bar.boundingBox()
    assert(Math.abs(end.x - start.x - pixels) < 3, name + ' drag moved ' + (end.x - start.x))
  }
  await page.locator('.inspector .pairs').first().waitFor()
  await drag('导航与工作区', 28)
  await drag('抓包列表与详情', 45)
  await drag('字段与值', 30)
  await drag('时间列宽', 12)
  await drag('方法列宽', 14)
  await drag('名称列宽', -20)
  await drag('状态列宽', 8)
  await shot('network')
  await handle('时间列宽').dblclick()
  await handle('导航与工作区').dblclick()
  // Resetting the navigation pane also resizes the adjacent grid on the next layout pass.
  await page.waitForFunction(() => {
    const grid = document.querySelector('.inspect-split')
    const ratio = Number(localStorage.getItem('flowlens.layout.traffic'))
    return (
      !localStorage.getItem('flowlens.layout.sidebar') &&
      Math.abs(grid.firstElementChild.getBoundingClientRect().width - grid.clientWidth * ratio) < 1
    )
  })
  const splitX = (await handle('抓包列表与详情').boundingBox()).x
  await page.reload()
  await page.locator('.inspector .pairs').first().waitFor()
  assert(Math.abs((await handle('抓包列表与详情').boundingBox()).x - splitX) < 2)
  await handle('抓包列表与详情').press('ArrowLeft')
  assert(Math.abs((await handle('抓包列表与详情').boundingBox()).x - splitX + 8) < 2)
  await handle('抓包列表与详情').press('Enter')
  await viewport(920, 600, 'network-small')
  await handle('导航与工作区').press('End')
  await handle('抓包列表与详情').press('Home')
  await viewport(920, 600, 'network-min')
  await handle('导航与工作区').press('Enter')
  await handle('抓包列表与详情').press('Enter')
  await viewport(1320, 820, 'network-default')

  // Exercise the real replay pipeline against the isolated loopback fixture.
  await click('编辑并重发')
  await click('发送')
  await click('确认发送', dialog)
  await handle('重发编辑与结果').waitFor()
  await page.locator('.compose .inspector .pairs').first().waitFor()
  assert.equal(requests.length, 1)
  const replay = requests.shift()
  assert.equal(JSON.parse(replay.body).orders[0].name, 'first')
  assert.equal(replay.headers.cookie, undefined)
  await drag('重发编辑与结果', 60)
  await viewport(1320, 820, 'replay')
  await viewport(920, 600, 'replay-small')
  await handle('导航与工作区').press('End')
  await handle('重发编辑与结果').press('Home')
  await viewport(920, 600, 'replay-min')
  await handle('导航与工作区').press('Enter')
  await handle('重发编辑与结果').press('Enter')
  await page.setViewportSize({ width: 1320, height: 820 })
  await click('查看原请求', page.locator('.compose .editor'))
  await page.locator('.inspector .pairs').first().waitFor()

  // Collect the original pair, including a protected JSON prefix, and an incomplete upload.
  await click('保存到运维请求')
  await input('请求名称', dialog).fill('查询订单')
  await input('使用说明', dialog).fill('先核对订单号')
  await shot('collect')
  await dialog.getByTitle('新建收藏夹').click()
  await input('新收藏夹名称', dialog).fill('商城项目')
  await click('创建收藏夹', dialog)
  await click('保存', dialog)
  await dialog.waitFor({ state: 'detached' })
  await page.getByRole('option').filter({ hasText: '/upload' }).click()
  await click('保存到运维请求')
  await dialog.getByText(/缺少请求正文、响应正文/).waitFor()
  await input('请求名称', dialog).fill('导入表格')
  await click('保存', dialog)
  await dialog.waitFor({ state: 'detached' })
  await click('清空记录')
  await click('清空记录', dialog)
  await click('运维请求')
  await open('导入表格')
  assert(await button('发送').isDisabled())
  await input('完整正文文件').setInputFiles({
    name: 'payload.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from([0, 255, 35]),
  })
  await page.getByText(/已导入正文/).waitFor()
  await click('保存')
  await page.getByText('已保存', { exact: true }).waitFor()
  await click('发送历史 (1)')
  await page.getByText(/本次记录缺少请求正文、响应正文/).waitFor()
  await open('查询订单')
  await drag('运维目录与请求', 35)
  await drag('请求头名称与值', 26)
  await usage.click()
  assert.equal(await instructions.inputValue(), '先核对订单号')
  await instructions.fill(notes)
  await click('设置')
  await input('所有域名').check()
  await shot('capture')
  await input('清除后自动继续捕获').uncheck()
  if (process.env.FLOW_MY_PORT) {
    await click('数据库与历史')
    await input('设置当前数据库').selectOption({ index: 1 })
    await dialog.getByText('放弃未保存的草稿？').waitFor()
    await click('取消', dialog)
    assert.equal(await input('设置当前数据库').inputValue(), 'local')
  }
  await click('MCP 共享')
  await button('开启共享').waitFor()
  const picker = input('共享会话')
  assert(await picker.isDisabled())
  sessions = ['chrome', 'edge'].map((browser, i) => ({
    id: browser, browser, phase: 'connected', port: 59322 + i,
  }))
  for (const session of sessions) {
    await picker.selectOption(session.id)
    const { appearance, gap } = await picker.evaluate((select) => {
      const style = getComputedStyle(select)
      const textLeft = select.getBoundingClientRect().left + parseFloat(style.paddingLeft)
      return { appearance: style.appearance, gap: textLeft - select.previousElementSibling.getBoundingClientRect().right }
    })
    // Native macOS WebKit selects ignore left padding, even when Chromium honors it.
    assert.equal(appearance, 'none')
    assert(gap > 0, session.browser + ' icon overlaps the session name')
  }
  sessions = []
  await click('界面布局')
  await shot('layout')
  await click('恢复默认布局')
  await page.getByText('已还原', { exact: true }).waitFor()
  await click('运维请求')
  assert.equal(await instructions.inputValue(), notes)
  await click('保存')
  await page.getByText('已保存', { exact: true }).waitFor()
  await input('搜索运维请求').fill('勿重复提交')
  await item('查询订单').waitFor()
  assert.equal(await item('导入表格').count(), 0)
  await input('搜索运维请求').fill('')
  await click('发送历史 (1)')
  await page.getByText('"response"', { exact: true }).waitFor()
  assert.equal(await page.locator('.usage p').textContent(), notes)
  await click('请求')
  await page.getByText('"first"', { exact: true }).waitFor()
  await click('载入草稿')
  await click('正文')
  await page.getByText('"first"', { exact: true }).click()
  await input('节点值').fill('updated')
  await input('节点值').press('Enter')
  await page.keyboard.press('Meta+s')
  await page.getByText('已保存', { exact: true }).waitFor()
  assert.equal(requests.length, 0)
  await click('发送')
  await dialog.getByText(/cookie/i).waitFor()
  assert.equal(await dialog.locator('.review-usage p').textContent(), notes)
  await shot('confirm')
  await click('确认发送')
  await button('发送历史 (2)').waitFor()
  assert.equal(requests.length, 1)
  assert.equal(JSON.parse(requests[0].body).orders[0].name, 'updated')
  assert.equal(requests[0].headers.cookie, undefined)
  assert(!JSON.stringify(requests[0]).includes('勿重复提交'))
  await page.getByText('"updated"', { exact: true }).waitFor()
  await click('请求草稿')
  await click('发送')
  await click('确认发送')
  await button('发送历史 (3)').waitFor()
  await page.getByText('400', { exact: true }).waitFor()
  assert.equal(requests.length, 2)
  await viewport(1320, 820, 'history')
  await viewport(920, 600, 'history-narrow')
  await input('选择发送记录').selectOption({ index: 2 })
  await page.getByText('"response"', { exact: true }).waitFor()
  await click('复制请求')
  await dialog.getByText('1 条历史').waitFor()
  await click('确认复制', dialog)
  await item('查询订单').nth(1).waitFor()
  await open('查询订单')
  await button('发送历史 (1)').waitFor()
  await click('正文')
  await page.getByText('"first"', { exact: true }).waitFor()
  await usage.click()
  assert.equal(await instructions.inputValue(), notes)
  await instructions.fill('仅测试环境')
  await input('请求名称').fill('订单副本')
  await input('请求地址').fill('https://test.example.test/orders')
  await click('保存')
  await item('订单副本').waitFor()
  await click('域名')
  await tree.getByText('test.example.test', { exact: true }).waitFor()
  await click('发送历史 (1)')
  await page.getByText('"response"', { exact: true }).waitFor()
  assert.equal(await item('订单副本').count(), 1)
  await tree.getByText('test.example.test', { exact: true }).waitFor()
  await click('请求草稿')
  await click('正文')
  await viewport(920, 600, 'editor-narrow')
  await handle('导航与工作区').press('End')
  await handle('运维目录与请求').press('End')
  await viewport(920, 600, 'operations-min')
  await handle('导航与工作区').press('Enter')
  await handle('运维目录与请求').press('Enter')
  await viewport(1320, 820, 'domains')
  await click('收藏夹', tree)
  await click('管理收藏夹 商城项目')
  await click('新建子收藏夹')
  await input('收藏夹名称', dialog).fill('订单管理')
  await click('创建', dialog)
  await tree.getByText('订单管理').waitFor()
  await click('新建请求')
  assert.equal(await input('请求方法', page.locator('.library-editor')).inputValue(), 'POST')
  await usage.click()
  await instructions.fill('检查连接后再发送')
  await input('请求名称').fill('未发送草稿')
  await input('请求地址').fill('https://api.example.test/draft')
  await input('所属收藏夹').selectOption({ label: '商城项目 / 订单管理' })
  await page.keyboard.press('Control+s')
  await item('未发送草稿').waitFor()
  assert(await button('发送历史 (0)').isDisabled())
  await page.reload()
  await click('设置')
  assert.equal(await input('清除后自动继续捕获').isChecked(), false)
  assert.equal(await input('所有域名').isChecked(), true)
  assert.equal(
    await page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('flowlens.layout.'))),
    false,
  )
  await click('运维请求')
  await open('未发送草稿')
  await usage.click()
  assert.equal(await instructions.inputValue(), '检查连接后再发送')
  await open('查询订单')
  await usage.click()
  assert.equal(await instructions.inputValue(), notes)
  await click('正文')
  await page.getByText('"updated"', { exact: true }).waitFor()
  await viewport(1320, 820, 'library')
  await viewport(1760, 980, 'wide')
  await viewport(1320, 820, 'draft')
  await click('设置')
  await click('数据库与历史')
  await input('历史保留数量').waitFor()
  await viewport(920, 600, 'settings-small')
  await viewport(1320, 820, 'settings')
  await click('添加数据库')
  await input('数据库类型', dialog).selectOption('postgres')
  assert.equal(await input('端口', dialog).inputValue(), '5432')
  await dialog.getByTitle('关闭').click()
  await input('历史保留数量').fill('1')
  await click('应用上限')
  await dialog.getByText(/查询订单 · 删除 2 条/).waitFor()
  await click('取消', dialog)
  await click('运维请求')
  assert.equal(await button('发送历史 (3)').count(), 1)
  if (process.env.FLOW_MY_PORT) {
    await click('管理收藏夹 商城项目')
    await click('复制收藏夹')
    const db = input('上级收藏夹', dialog)
    await input('目标数据库', dialog).selectOption({ index: 1 })
    await db.waitFor()
    await dialog.getByText('2 个收藏夹').waitFor()
    await dialog.getByText('1 条历史').waitFor()
    await input('包含全部历史', dialog).check()
    await dialog.getByText('3 条历史').waitFor()
    await shot('copy')
    await click('确认复制', dialog)
    await dialog.waitFor({ state: 'detached' })
    await input('当前数据库').selectOption({ index: 1 })
    await item('未发送草稿').first().waitFor()
    await open('查询订单')
    await button('发送历史 (3)').waitFor()
    await usage.click()
    assert.equal(await instructions.inputValue(), notes)
    await click('发送历史 (3)')
    await page.getByText('"updated"', { exact: true }).waitFor()
    await input('当前数据库').selectOption('local')
    await item('订单副本').waitFor()
    await open('查询订单')
  }
  await click('设置')
  await click('数据库与历史')
  await input('历史保留数量').fill('1')
  await click('应用上限')
  await click('确认清理 2 条')
  await dialog.waitFor({ state: 'detached' })
  await click('运维请求')
  await button('发送历史 (1)').waitFor()
  await click('发送历史 (1)')
  await page.getByText('400', { exact: true }).waitFor()
  await click('请求草稿')
  await click('发送')
  await dialog.getByText(/清理最早的 1 条/).waitFor()
  await click('返回编辑')
  assert.equal(requests.length, 2)
  await click('网络调试')
  await click('请求重发')
  await input('请求地址', page.locator('.compose')).fill('https://api.example.test/compose')
  await click('保存草稿到运维请求')
  await input('请求名称', dialog).fill('发送页草稿')
  await input('使用说明', dialog).fill('跨页面复用')
  await click('保存', dialog)
  await dialog.waitFor({ state: 'detached' })
  await click('运维请求')
  await open('发送页草稿')
  await usage.click()
  assert.equal(await instructions.inputValue(), '跨页面复用')
  assert.equal(requests.length, 2)
  assert.equal(await page.locator('vite-error-overlay').count(), 0)
  assert.deepEqual(errors, [])
  console.log(
    'Network replay, operations, instructions, POST history, independent copies, grouping, settings and resizable layouts passed.',
  )
} catch (err) {
  await shot('failed')
  console.error(errors, await page?.locator('dialog,.error,.banner').allTextContents())
  throw err
} finally {
  await browser?.close()
  await server.close()
  runner.stdin.end()
  origin.close()
  await exit
}
