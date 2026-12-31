import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { preview } from 'vite'

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
let browser
try {
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  // Exercise the production UI without giving it a real send command.
  await page.addInitScript(() => {
    window.unexpected = []
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        if (command === 'snapshot') {
          return { sessions: [], installed: [], share: null, changes: { rows: [], revision: 1 } }
        }
        if (command === 'preview') {
          const { url, body } = args.draft
          return { url, bytes: new TextEncoder().encode(body).length, headers: [], removed: [] }
        }
        window.unexpected.push(command)
        throw Error(command)
      },
    }
  })
  await page.goto(server.resolvedUrls.local[0])
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await click('新建请求')
  await page.getByLabel('请求方法').selectOption('POST')
  await page.getByLabel('请求地址').fill('https://example.test/local')
  await click('正文')
  const raw = page.getByLabel('请求正文', { exact: true })
  const prefix = ")]}'\n"
  await raw.fill(prefix + '{"list":[{"name":"NAME one"},{"name":"two"}],"id":9223372036854775807}')
  await click('JSON 预览')
  await click('全部折叠')
  const search = page.getByLabel('搜索 JSON', { exact: true })
  const scope = page.getByLabel('JSON 搜索范围')
  const current = page.locator('mark[aria-current=true]')
  await search.fill('name')
  assert.equal(await page.locator('mark').count(), 3)
  await search.press('Shift+Enter')
  await page.getByText('3 / 3', { exact: true }).waitFor()
  await click('下一个')
  await page.getByText('1 / 3', { exact: true }).waitFor()
  await scope.selectOption('key')
  assert.equal(await page.locator('mark').count(), 2)
  await scope.selectOption('value')
  assert.equal(await current.innerText(), 'NAME')
  await search.press('Escape')
  assert.equal(await page.locator('.json-row').count(), 1)

  await click('全部展开')
  const input = page.getByRole('textbox', { name: '节点值' })
  await page.getByText('"NAME one"', { exact: true }).click()
  await input.waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert(await page.getByRole('button', { name: '发送', exact: true }).isDisabled())
  await input.fill('discard')
  await input.press('Escape')
  await page.getByText('"NAME one"', { exact: true }).click()
  await input.fill('one')
  await input.press('Enter')
  await page.getByText('"one"', { exact: true }).waitFor()
  await click('删除第 6 行节点')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await click('确认删除')
  await click('在第 1 行新增节点')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await page.getByLabel('字段名', { exact: true }).fill('page')
  await page.getByLabel('值类型').selectOption('数字')
  await input.fill('2')
  await click('添加节点')
  await click('发送')
  const review = page.getByRole('dialog', { name: '确认发送请求' })
  await review.getByText('查看待发送的 JSON 正文').click()
  await review.getByLabel('搜索 JSON', { exact: true }).fill('one')
  await review.getByRole('button', { name: '编辑第 4 行的值' }).click()
  assert.equal(await page.getByRole('dialog').count(), 1)
  assert(await review.getByRole('button', { name: '确认发送' }).isDisabled())
  await input.fill('新值')
  await click('保存修改')
  await review.waitFor({ state: 'detached' })
  await click('编辑原文')
  assert.equal(
    await raw.inputValue(),
    prefix + '{"list":[{"name":"新值"}],"id":9223372036854775807,"page": 2}',
  )
  assert.deepEqual(await page.evaluate(() => window.unexpected), [])
  console.log('JSON search, fold restoration, node changes and confirmation return to draft passed.')
} finally {
  await browser?.close()
  await server.close()
}
