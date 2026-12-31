export type JsonLine = {
  number: number
  depth: number
  key: string
  value: string
  comma: boolean
  count: number
  end: number
  start: number
  valueStart: number
  valueEnd: number
}

export function parseJsonView(raw: string | null) {
  if (!raw) return null
  // Some endpoints put an anti-XSSI guard before the JSON. Keep it separate
  // from the parsed document so editing and replay can preserve the original.
  const prefix = raw.match(/^\uFEFF?[ \t\r\n]*\)\]\}',?[ \t\r\n]*|^\uFEFF/)?.[0] ?? ''
  const source = raw.slice(prefix.length)
  try {
    JSON.parse(source)
  } catch {
    return null
  }

  // Only use JSON.parse for validation. Rendering the original tokens preserves
  // large numeric IDs, duplicate keys, escape sequences and property order.
  const tokens = /("[^"\\]*(?:\\.[^"\\]*)*"|\{\s*\}|\[\s*\]|[{}[\]]|[^\s{}[\],:"]+)\s*([,:]?)/g
  const lines: JsonLine[] = []
  const stack: JsonLine[] = []
  const branches: number[] = []
  let indentSize = 0
  let key = ''
  let keyStart = 0
  for (const match of source.matchAll(tokens)) {
    const [, token, separator] = match
    // Bound the number of rows, not the length of a single captured string.
    if (lines.length >= 250_000) return null
    if (separator === ':') {
      key = token
      keyStart = match.index
      continue
    }
    const value =
      token.startsWith('{') && token.length > 1
        ? '{}'
        : token.startsWith('[') && token.length > 1
          ? '[]'
          : token

    const number = lines.length + 1
    if (value === '}' || value === ']') stack.pop()!.end = number
    else if (stack.length) stack[stack.length - 1].count++

    const depth = stack.length
    indentSize += depth * 2
    const line = {
      number,
      depth,
      key,
      value,
      comma: separator === ',',
      count: 0,
      end: 0,
      start: key ? keyStart : match.index,
      valueStart: match.index,
      valueEnd: match.index + token.length,
    }
    lines.push(line)
    key = ''
    if (value === '{' || value === '[') {
      branches.push(number)
      stack.push(line)
    }
  }

  // A deep but compact payload can take gigabytes if indentation is repeated.
  const text =
    indentSize > 2_000_000
      ? source
      : lines
          .map(
            ({ depth, key, value, comma }) =>
              '  '.repeat(depth) + (key ? key + ': ' : '') + value + (comma ? ',' : ''),
          )
          .join('\n')
  return { lines, branches, text, prefix, source }
}

export type JsonTree = NonNullable<ReturnType<typeof parseJsonView>>

export type NodeChange =
  { type: 'edit'; value: string } | { type: 'add'; key?: string; value: string } | { type: 'delete' }

export function nodeValue(tree: JsonTree, number: number) {
  const line = tree.lines[number - 1]
  return tree.source.slice(line.valueStart, tree.lines[(line.end || number) - 1].valueEnd)
}

// Splice only this node and the necessary separator. Re-serializing the parsed
// object would round long IDs and drop duplicate properties elsewhere.
export function changeNode(tree: JsonTree, number: number, change: NodeChange) {
  const { lines, source } = tree
  const line = lines[number - 1]
  const last = lines[(line.end || number) - 1]
  let start = line.valueStart
  let end = last.valueEnd
  let insert = ''
  if (change.type === 'delete') {
    if (!line.depth) throw Error('不能删除根节点')
    const prev = lines[number - 2]
    start = !last.comma && prev.comma ? prev.valueEnd : line.start
    if (last.comma) end = lines[last.number].start
  } else {
    insert = change.value.trim()
    try {
      JSON.parse(insert)
    } catch {
      throw Error('请输入有效的 JSON 值')
    }
    if (change.type === 'add') {
      const object = line.value.startsWith('{')
      if (!object && !line.value.startsWith('[')) throw Error('只能在对象或数组中新增节点')
      if (object) {
        if (!change.key) throw Error('请输入字段名')
        if (Object.hasOwn(JSON.parse(nodeValue(tree, number)), change.key)) throw Error('该字段名已存在')
        insert = JSON.stringify(change.key) + ': ' + insert
      }
      if (line.end) {
        insert = ',' + source.slice(start + 1, lines[number].start) + insert
        start = lines[line.end - 2].valueEnd
      } else start++
      end = start
    }
  }
  const next = parseJsonView(tree.prefix + source.slice(0, start) + insert + source.slice(end))
  if (!next) throw Error('修改后的 JSON 超出预览限制')
  return next
}

export type JsonScope = 'all' | 'key' | 'value'
type RowHits = { first: number; key: number[]; value: number[] }

// Match string contents, but mark the corresponding source characters (e.g. \u4e2d).
function tokenHits(token: string, needle: RegExp) {
  const quoted = token.startsWith('"')
  const escaped = quoted && token.includes('\\')
  const text: string = escaped ? JSON.parse(token) : quoted ? token.slice(1, -1) : token
  let raw = quoted ? 1 : 0
  let decoded = 0
  const offset = (index: number) => {
    if (!escaped) return raw + index
    while (decoded < index) {
      raw += token[raw] !== '\\' ? 1 : token[raw + 1] === 'u' ? 6 : 2
      decoded++
    }
    return raw
  }
  const spans: number[] = []
  let match
  while ((match = needle.exec(text))) {
    spans.push(offset(match.index), offset(needle.lastIndex))
  }
  return spans
}

export function findJson(lines: JsonLine[], query: string, scope: JsonScope) {
  const rows = new Map<number, RowHits>()
  const locations: number[] = []
  if (!query) return { rows, locations }
  const needle = new RegExp(query.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'), 'giu')
  for (const line of lines) {
    const key = scope !== 'value' && line.key ? tokenHits(line.key, needle) : []
    const value = scope !== 'key' && !'{}[]'.includes(line.value[0]) ? tokenHits(line.value, needle) : []
    if (!key.length && !value.length) continue
    rows.set(line.number, { first: locations.length, key, value })
    for (let i = 0; i < key.length + value.length; i += 2) locations.push(line.number)
  }
  return { rows, locations }
}

export type JsonHits = ReturnType<typeof findJson>

export function revealMatches(lines: JsonLine[], folded: ReadonlySet<number>, hits: JsonHits) {
  if (!folded.size || !hits.locations.length) return folded
  const visible = new Set(folded)
  let nextHit = Infinity
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (hits.rows.has(line.number)) nextHit = line.number
    if (line.end >= nextHit) visible.delete(line.number)
  }
  return visible
}

export function visibleLines(lines: JsonLine[], folded: ReadonlySet<number>) {
  if (!folded.size) return lines
  const visible: JsonLine[] = []
  for (let i = 0; i < lines.length;) {
    const row = lines[i++]
    visible.push(row)
    if (row.end && folded.has(row.number)) i = row.end
  }
  return visible
}
