// Only touches the disposable profile written by the test build.
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright'
import assert from 'node:assert/strict'

const profile = readFileSync(process.argv[2], 'utf8')
const [port] = readFileSync(profile + '/DevToolsActivePort', 'utf8').split('\n')
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 8000 })
const page = browser.contexts()[0].pages()[0]
const url = 'https://example.com/'
const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 18000 })
assert.equal(response.status(), 200)
assert.match(await response.text(), /Example Domain/)
assert(Object.keys(await response.request().allHeaders()).length > 0)
assert(Object.keys(await response.allHeaders()).length > 0)
console.log('Browser received a verified HTTPS 200 response for example.com')
process.exit(0)
