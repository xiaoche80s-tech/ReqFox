import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, Pencil, Plus, Trash2 } from 'lucide-react'
import { visibleLines, type JsonHits, type JsonLine, type NodeChange } from './json'

export type FoldControls = {
  folded: ReadonlySet<number>
  onFold: (lines: Set<number>) => void
}

export type JsonTarget = { line: JsonLine; type: NodeChange['type'] }

function highlighted(text: string, spans: number[], current: number) {
  if (!spans.length) return text
  const parts: ReactNode[] = []
  // Keep a large repeating string from creating millions of DOM elements.
  const start = Math.max(0, Math.min(current - 128, spans.length / 2 - 256))
  let offset = 0
  for (let i = start; i < Math.min(start + 256, spans.length / 2); i++) {
    const from = spans[i * 2]
    const to = spans[i * 2 + 1]
    parts.push(text.slice(offset, from))
    parts.push(
      <mark key={i} aria-current={i === current}>
        {text.slice(from, to)}
      </mark>,
    )
    offset = to
  }
  parts.push(text.slice(offset))
  return parts
}

export function JsonView({
  lines,
  folded,
  onFold,
  hits,
  current,
  edit,
  target,
  children,
}: {
  lines: JsonLine[]
  hits: JsonHits
  current: number
  edit?: (target: JsonTarget) => void
  target?: JsonTarget
  children?: ReactNode
} & FoldControls) {
  const ref = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => visibleLines(lines, folded), [lines, folded])
  const gutter = 'calc(' + Math.max(3, String(lines.length).length) + 'ch + 2.55rem)'
  const large = lines.length > 500
  const editing = target ? rows.indexOf(target.line) : -1
  const virtual = useVirtualizer({
    enabled: large,
    count: rows.length,
    getScrollElement: () => ref.current,
    estimateSize: () => 21,
    overscan: 12,
    // Keep the input (and unfinished text) mounted when scrolling a large body.
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range)
      if (editing >= 0 && !indices.includes(editing)) {
        if (editing < range.startIndex) indices.unshift(editing)
        else indices.push(editing)
      }
      return indices
    },
  })

  useLayoutEffect(() => {
    const number = hits.locations[current]
    const viewport = ref.current
    if (!number || !viewport) return
    const index = rows === lines ? number - 1 : rows.findIndex((row) => row.number === number)
    if (index < 0) return
    if (large) virtual.scrollToIndex(index, { align: 'center' })
    else viewport.scrollTop = (index + 1) * 21 - viewport.clientHeight / 2
    const frame = requestAnimationFrame(() => {
      viewport
        .querySelector('mark[aria-current=true]')
        ?.scrollIntoView({ block: 'nearest', inline: 'center' })
    })
    return () => cancelAnimationFrame(frame)
  }, [hits, current, rows, lines, large, virtual])

  const render = (line: JsonLine, index: number, top?: number) => {
    const { number, depth, key, value, count, end } = line
    const closed = end > 0 && folded.has(number)
    const toggle = () => {
      const next = new Set(folded)
      if (closed) next.delete(number)
      else next.add(number)
      onFold(next)
    }
    const label = (closed ? '展开' : '折叠') + '第 ' + number + ' 行'
    const match = hits.rows.get(number)
    const active = number === hits.locations[current]
    const row = (
      <div className={'json-row' + (active ? ' active' : '')} data-root={number === 1 || undefined}>
        <span className="line" style={{ width: gutter }}>
          {number}
          {end > 0 && (
            <button
              className="flat json-toggle"
              disabled={!!target}
              aria-expanded={!closed}
              aria-label={label}
              title={label}
              onClick={toggle}
            >
              <ChevronDown />
            </button>
          )}
        </span>
        <span style={{ paddingLeft: depth * 2 + 'ch' }}>
          {key && (
            <>
              <span className="key">{match ? highlighted(key, match.key, current - match.first) : key}</span>
              {': '}
            </>
          )}
          {'{}[]'.includes(value[0]) ? (
            value
          ) : (
            <span
              className="literal"
              title={edit && '点击编辑值'}
              onClick={
                edit &&
                (() => {
                  if (window.getSelection()?.isCollapsed) edit({ line, type: 'edit' })
                })
              }
            >
              {match ? highlighted(value, match.value, current - match.first - match.key.length / 2) : value}
            </span>
          )}
          {closed && (
            <>
              <button
                className="json-summary"
                onClick={toggle}
                title={label}
                aria-expanded={false}
                disabled={!!target}
              >
                {count.toLocaleString()}
                {value === '{' ? ' 个字段' : ' 项'}
              </button>
              {lines[end - 1].value}
            </>
          )}
          {(closed ? lines[end - 1].comma : line.comma) && ','}
        </span>
        {edit && value !== '}' && value !== ']' && (
          <span className="node-actions">
            {'{['.includes(value[0]) && (
              <button
                className="flat"
                title="新增节点"
                aria-label={'在第 ' + number + ' 行新增节点'}
                onClick={() => edit({ line, type: 'add' })}
              >
                <Plus />
              </button>
            )}
            <button
              className="flat"
              title="编辑值"
              aria-label={'编辑第 ' + number + ' 行的值'}
              onClick={() => edit({ line, type: 'edit' })}
            >
              <Pencil />
            </button>
            {depth > 0 && (
              <button
                className="flat"
                title="删除节点"
                aria-label={'删除第 ' + number + ' 行节点'}
                onClick={() => edit({ line, type: 'delete' })}
              >
                <Trash2 />
              </button>
            )}
          </span>
        )}
      </div>
    )
    return (
      <div
        key={number}
        data-index={index}
        ref={large ? virtual.measureElement : undefined}
        style={top === undefined ? undefined : { position: 'absolute', top }}
      >
        {(editing !== index || target?.type === 'add') && row}
        {editing === index && (
          <div className="json-edit-row">
            <span className="line" style={{ width: gutter }}>
              {target?.type === 'add' ? '+' : number}
            </span>
            {children}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="code json-code" ref={ref} role="region" aria-label="JSON 正文">
      <div className="json-lines" style={large ? { height: virtual.getTotalSize() } : undefined}>
        {large
          ? virtual.getVirtualItems().map((item) => render(rows[item.index], item.index, item.start))
          : rows.map((line, index) => render(line, index))}
      </div>
    </div>
  )
}
