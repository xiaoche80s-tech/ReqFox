import test from 'node:test'
import assert from 'node:assert/strict'
import { emptyFilters, filterRequests, indexRequest, newestFirst } from '../src/filters.ts'

function row(id, url, method = 'GET', source = 'Chrome', at = 0) {
  return indexRequest({ id, url, method, source, at, status: 200 })
}

const ids = (rows, filters) => filterRequests(rows, { ...emptyFilters, ...filters }).map((r) => r.id)

test('protocol, method, domain, browser and search intersect without matching a path as a host', () => {
  const rows = [
    row('a', 'http://api.example.test:8000/orders', 'POST'),
    row('b', 'https://api.example.test/orders', 'POST'),
    row('c', 'http://api.example.test/post/orders'),
    row('d', 'http://example.test/api.example.test/orders', 'POST'),
    row('e', 'http://example.test/orders?to=api.example.test', 'POST'),
    row('f', 'http://api.example.test/orders', 'POST', 'Edge'),
  ]
  const filters = { protocol: 'http', method: 'POST', domain: ' API.EXAMPLE ', browser: 'chrome' }
  assert.deepEqual(ids(rows, { ...filters, search: 'orders 200' }), ['a'])
  assert.deepEqual(ids(rows, { ...filters, search: 'https' }), [])
  assert.deepEqual(ids(rows, { domain: 'api.example', search: 'HTTP post' }), ['a', 'f'])
  assert.deepEqual(ids(rows, { search: 'https post orders' }), ['b'])
  assert.deepEqual(ids(rows, {}), ['a', 'b', 'c', 'd', 'e', 'f'])
})

test('static file filtering ignores query strings and keeps API requests', () => {
  const rows = [
    row('script', 'https://static.test/app.JS?v=123'),
    row('style', 'http://static.test/theme.css?name=abc#top'),
    row('font', 'https://static.test/font.woff2', 'HEAD'),
    row('icon', 'https://static.test/icon.svg'),
    row('query', 'https://api.test/download?name=theme.css'),
    row('json', 'https://api.test/products.json'),
    row('post', 'https://api.test/update.js', 'POST'),
  ]
  assert.deepEqual(ids(rows, { hideStatic: true }), ['query', 'json', 'post'])
  assert.equal(ids(rows, {}).length, rows.length)
})

test('newest first, with stable arrival order for ties and late response updates', () => {
  const cache = new Map()
  for (const [id, at] of [['first', 200], ['second', 200], ['delayed', 100]]) {
    cache.set(id, row(id, 'https://example.test/', 'GET', 'Chrome', at))
  }
  cache.set('first', { ...cache.get('first'), status: 201 })
  assert.deepEqual(newestFirst(cache).map((r) => r.id), ['second', 'first', 'delayed'])
  assert.equal(newestFirst(cache)[1].status, 201)
})
