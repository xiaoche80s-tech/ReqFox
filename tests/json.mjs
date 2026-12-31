import assert from 'node:assert/strict'
import test from 'node:test'
import { changeNode, findJson, nodeValue, parseJsonView, revealMatches, visibleLines } from '../src/json.ts'

test('editing one occurrence preserves guard, duplicate keys, whitespace and exact number tokens elsewhere', () => {
  const raw = ")]}',\r\n" + '{ "a" : 9223372036854775807, "a" : "old", "raw":1.300e+5, "str":"\\u4e2d" }'
  const tree = parseJsonView(raw)
  const next = changeNode(tree, 3, { type: 'edit', value: '"新的内容"' })
  assert.equal(next.prefix + next.source, raw.replace('"old"', '"新的内容"'))
  assert.equal(tree.prefix + tree.source, raw)
  assert.equal(nodeValue(next, 3), '"新的内容"')
  assert.deepEqual(findJson(next.lines, '新的内容', 'value').locations, [3])
})

test('add fields and array children, edit nested containers and remove complete siblings', () => {
  let tree = parseJsonView('{"items":[  ], "data":{  }}')
  tree = changeNode(tree, 3, { type: 'add', key: 'a"b', value: 'false' })
  tree = changeNode(tree, 2, { type: 'add', value: '{"title":"中文"}' })
  tree = changeNode(tree, 2, { type: 'add', value: 'null' })
  assert.deepEqual(JSON.parse(tree.source), { items: [{ title: '中文' }, null], data: { 'a"b': false } })
  assert.equal(nodeValue(tree, 3), '{"title":"中文"}')
  tree = changeNode(tree, 3, { type: 'edit', value: '[true,1]' })
  tree = changeNode(tree, 3, { type: 'delete' })
  assert.deepEqual(JSON.parse(tree.source).items, [null])
  tree = changeNode(tree, 3, { type: 'delete' })
  assert.deepEqual(JSON.parse(tree.source).items, [])
  tree = changeNode(tree, 3, { type: 'delete' })
  assert.deepEqual(JSON.parse(tree.source), { items: [] })
  tree = changeNode(tree, 2, { type: 'delete' })
  assert.deepEqual(JSON.parse(tree.source), {})
  assert.equal(changeNode(tree, 1, { type: 'edit', value: 'null' }).text, 'null')
})

test('invalid edits cannot remove the root, inject siblings or overwrite an existing field', () => {
  const tree = parseJsonView('{"\\u0061":1,"b":2}')
  assert.throws(() => changeNode(tree, 1, { type: 'delete' }))
  assert.throws(() => changeNode(tree, 1, { type: 'add', key: 'a', value: '42' }))
  assert.throws(() => changeNode(tree, 2, { type: 'edit', value: '0,"x":1' }))
  assert.throws(() => changeNode(tree, 2, { type: 'add', value: 'null' }))
  assert.throws(() => changeNode(tree, 2, { type: 'edit', value: '01' }))
  assert.equal(tree.source, '{"\\u0061":1,"b":2}')
})

test('search follows document order, counts occurrences, and scopes keys and values separately', () => {
  const { lines } = parseJsonView(
    ")]}'\n" + '{"AppName":"app APP","app":{"label":"Application"},"other":[true,null,987]}',
  )
  const both = findJson(lines, 'app', 'all')
  assert.deepEqual(both.locations, [2, 2, 2, 3, 4])
  assert.deepEqual(both.rows.get(2), { first: 0, key: [1, 4], value: [1, 4, 5, 8] })
  assert.deepEqual(findJson(lines, 'APP', 'key').locations, [2, 3])
  assert.deepEqual(findJson(lines, 'app', 'value').locations, [2, 2, 4])
  assert.deepEqual(findJson(lines, 'TRue', 'value').locations, [7])
  assert.deepEqual(findJson(lines, 'null', 'all').locations, [8])
  assert.deepEqual(findJson(lines, '987', 'all').locations, [9])
  for (const term of ['', 'missing', ':', '{', ']', '10']) {
    assert.deepEqual(findJson(lines, term, 'all').locations, [])
  }
})

test('a literal match in a collapsed branch opens only its path, without changing saved folds', () => {
  const { lines, branches } = parseJsonView('{"items":[{"label":"a.*[中]"}],"other":{"ignore":1}}')
  const folded = new Set(branches)
  const hits = findJson(lines, '.*[中]', 'value')
  assert.deepEqual(hits.locations, [4])
  assert.deepEqual([...revealMatches(lines, folded, hits)], [7])
  assert.deepEqual([...revealMatches(lines, folded, findJson(lines, 'items', 'key'))], [3, 7])
  assert.deepEqual([...revealMatches(lines, folded, findJson(lines, 'none', 'all'))], branches)
  assert.deepEqual([...folded], branches)
})

test('search maps escaped JSON strings back to their original displayed spans', () => {
  const { lines } = parseJsonView('{"\\u540d称":"\\u4E2D文 \\"a\\" 😀","名称":"中文"}')
  assert.deepEqual(findJson(lines, '名称', 'key').locations, [2, 3])
  assert.deepEqual(findJson(lines, '中文', 'value').rows.get(2).value, [1, 8])
  assert.deepEqual(findJson(lines, '"a"', 'all').rows.get(2).value, [9, 14])
  assert.deepEqual(findJson(lines, '😀', 'value').rows.get(2).value, [15, 17])
})

test('matches stay in document order as array entries are added, changed and deleted', () => {
  let tree = parseJsonView('{"group":[{"item":"x"},{"item":"x"}],"tail":"x"}')
  const positions = () => findJson(tree.lines, 'x', 'value').locations
  assert.deepEqual(positions(), [4, 7, 10])
  tree = changeNode(tree, 2, { type: 'add', value: '{"item":"xx"}' })
  assert.deepEqual(positions(), [4, 7, 10, 10, 13])
  tree = changeNode(tree, 7, { type: 'edit', value: 'false' })
  assert.deepEqual(positions(), [4, 10, 10, 13])
  tree = changeNode(tree, 3, { type: 'delete' })
  assert.deepEqual(positions(), [7, 7, 10])
  assert.deepEqual(JSON.parse(tree.source), { group: [{ item: false }, { item: 'xx' }], tail: 'x' })
})

test('prefixed JSON responses format and fold without including the guard in JSON copies', () => {
  const payload = '{"response":{"apps":[{"id":9223372036854775807}],"ok":true}}'
  const plain = parseJsonView(payload)
  for (const prefix of [")]}'\n", ")]}',\r\n", ")]}'", '\uFEFF', "\uFEFF  )]}',\n"]) {
    const view = parseJsonView(prefix + payload)
    assert.ok(view, JSON.stringify(prefix))
    assert.equal(view.prefix, prefix)
    assert.equal(view.text, plain.text)
    assert.deepEqual(view.lines, plain.lines)
    assert.deepEqual(
      visibleLines(view.lines, new Set([3])).map((line) => line.number),
      [1, 2, 3, 8, 9, 10],
    )
    assert.equal(JSON.parse(view.text).response.ok, true)
    assert.match(view.prefix + view.text, /9223372036854775807/)
  }
})

test('only a leading JSON guard is recognized and the entire remaining body must be valid', () => {
  for (const text of [
    ")]}'\n",
    ")]}'\n{bad}",
    ")]}'\n{}\ntrailer",
    'error\n{"a":1}',
    'callback({})',
    '[]\n[]',
  ]) {
    assert.equal(parseJsonView(text), null)
  }
  const literal = JSON.stringify({ value: ")]}'\n{}" })
  assert.equal(parseJsonView(literal).prefix, '')
  assert.deepEqual(JSON.parse(parseJsonView(literal).text), JSON.parse(literal))
})

test('collapsing objects and arrays keeps sibling positions, original line numbers and full copy', () => {
  const source = { request: { apps: [{ events: [{ ok: true }] }, { enabled: false }], id: 7 }, next: null }
  const view = parseJsonView(JSON.stringify(source))
  assert.equal(view.text, JSON.stringify(source, null, 2))
  const { lines, branches } = view
  const numbers = (...folds) => visibleLines(lines, new Set(folds)).map((line) => line.number)
  assert.deepEqual(branches, [1, 2, 3, 4, 5, 6, 11])
  assert.equal(lines[1].count, 2)
  assert.equal(lines[2].count, 2)
  assert.equal(lines[2].end, 14)
  assert.equal(lines[13].comma, true)
  assert.deepEqual(numbers(3), [1, 2, 3, 15, 16, 17, 18])
  assert.deepEqual(numbers(2, 3, 5), [1, 2, 17, 18])
  assert.deepEqual(numbers(...branches), [1])
  assert.deepEqual(numbers(...branches.slice(1)), [1, 2, 17, 18])
  assert.deepEqual(numbers(5), [1, 2, 3, 4, 5, 10, 11, 12, 13, 14, 15, 16, 17, 18])
  assert.equal(numbers().length, 18)
  assert.equal(view.text, JSON.stringify(source, null, 2))
})

test('brackets inside strings, escaped quotes, duplicate names and large IDs stay intact', () => {
  const source = String.raw`{"field":"a } \" , { [ ] \\ \n", "field":[{},[]], "id":9223372036854775807, "price":1.20e+4}`
  const view = parseJsonView(source)
  assert.deepEqual(view.branches, [1, 3])
  assert.equal(view.lines[0].count, 4)
  assert.equal(view.lines[2].count, 2)
  assert.match(view.text, /9223372036854775807/)
  assert.match(view.text, /1\.20e\+4/)
  assert.equal(view.text.match(/"field"/g).length, 2)
  assert.deepEqual(JSON.parse(view.text), JSON.parse(source))
})

test('empty structures and scalars have no fold controls, non-JSON stays text', () => {
  for (const text of ['null', 'false', '12', '"[{}]"', '[]', '{}']) {
    const view = parseJsonView(text)
    assert.equal(view.text, text)
    assert.deepEqual(view.branches, [])
  }
  for (const text of [null, '', '   ', 'oops', '[1,]', '{"a":']) assert.equal(parseJsonView(text), null)
})

test('large arrays can be collapsed without renumbering later fields', () => {
  const view = parseJsonView(JSON.stringify({ items: Array.from({ length: 5000 }, (_, i) => i), ok: true }))
  assert.deepEqual(
    visibleLines(view.lines, new Set([2])).map((line) => line.number),
    [1, 2, 5004, 5005],
  )
})

test('a large field does not disable folding in the rest of the document', () => {
  const source = JSON.stringify({ payload: 'x'.repeat(600_000), result: { ok: true } })
  const view = parseJsonView(source)
  assert.deepEqual(view.branches, [1, 3])
  assert.equal(JSON.parse(view.text).payload.length, 600_000)
})
