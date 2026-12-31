import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FoldVertical,
  Paperclip,
  Search,
  UnfoldVertical,
  X,
} from 'lucide-react'
import { findJson, parseJsonView, revealMatches, type JsonScope, type JsonTree } from './json'
import { JsonView, type FoldControls, type JsonTarget } from './JsonView'
import { JsonEdit } from './JsonEdit'
import { Divider } from './Divider'
import type { FormField, Summary } from './model'

export function Method({ name }: { name: string }) {
  return <span className={'method ' + name.toLowerCase()}>{name}</span>
}

export function Status({ row, detail = false }: { row: Summary; detail?: boolean }) {
  const { status, error, method } = row
  if (method === 'CONNECT') return <span className="muted">隧道</span>
  return (
    <span
      className={
        'status ' + (error || (status && status >= 400) ? 'bad' : status && status >= 300 ? 'warn' : '')
      }
    >
      {detail && status === 200 ? '200 OK' : (status ?? (error ? '失败' : '…'))}
    </span>
  )
}

export function CopyButton({ text, label = false }: { text: string; label?: boolean }) {
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const temp = document.createElement('textarea')
      temp.value = text
      temp.style.position = 'fixed'
      temp.style.opacity = '0'
      document.body.append(temp)
      temp.select()
      const ok = document.execCommand('copy')
      temp.remove()
      if (!ok) {
        setFailed(true)
        return
      }
    }
    setFailed(false)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <button className="small" title={failed ? '复制失败，请手动选取文本' : '复制'} onClick={copy}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {failed ? '请手动复制' : label && (copied ? '已复制' : '复制')}
    </button>
  )
}

export function JsonPreview({
  tree: original,
  controls,
  children,
  onChange,
  onRestore,
  onEditing,
  disabled,
  hint = '仅编辑可复制的本地副本',
}: {
  tree: JsonTree
  controls?: FoldControls
  children?: ReactNode
  onChange?: (next: JsonTree) => void
  onRestore?: () => void
  onEditing?: (editing: boolean) => void
  disabled?: boolean
  hint?: string
}) {
  const [copy, setCopy] = useState<JsonTree>()
  const tree = copy ?? original
  const [local, setLocal] = useState(() => new Set<number>())
  const { folded: saved, onFold: saveFolds } = controls ?? { folded: local, onFold: setLocal }
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<JsonScope>('all')
  const [index, setIndex] = useState(0)
  const [manual, setManual] = useState<Set<number>>()
  const [target, setTarget] = useState<JsonTarget>()
  useLayoutEffect(() => {
    if (!target || !onEditing) return
    onEditing(true)
    return () => onEditing(false)
  }, [target, onEditing])
  const hits = useMemo(() => findJson(tree.lines, query, scope), [tree.lines, query, scope])
  const count = hits.locations.length
  const current = Math.min(index, count - 1)
  const revealed = useMemo(() => revealMatches(tree.lines, saved, hits), [tree.lines, saved, hits])
  const folded = manual ?? revealed
  const onFold = query ? setManual : saveFolds
  const move = (step: number) => {
    setIndex(step && count ? (current + step + count) % count : 0)
    setManual(undefined)
  }
  const search = (text: string) => {
    setQuery(text)
    move(0)
  }
  const apply = (next: JsonTree) => {
    if (!target) return
    const { line, type } = target
    const end = line.end || line.number
    const delta = next.lines.length - tree.lines.length
    const keep = new Set<number>()
    for (const n of saved) {
      if (n === line.number || (type !== 'add' && n > line.number && n <= end)) continue
      const mapped = n > end ? n + delta : n
      if (next.lines[mapped - 1]?.end) keep.add(mapped)
    }
    saveFolds(keep)
    setManual(undefined)
    setTarget(undefined)
    if (onChange) onChange(next)
    else setCopy(next)
  }
  return (
    <>
      <div className="body-tools">
        {tree.branches.length > 0 && (
          <div className="json-actions">
            <button
              className="small"
              title="全部折叠"
              aria-label="全部折叠"
              disabled={!!target || folded.size === tree.branches.length}
              onClick={() => onFold(new Set(tree.branches))}
            >
              <FoldVertical />
              <span>全部折叠</span>
            </button>
            <button
              className="small"
              title="全部展开"
              aria-label="全部展开"
              disabled={!!target || !folded.size}
              onClick={() => onFold(new Set())}
            >
              <UnfoldVertical />
              <span>全部展开</span>
            </button>
          </div>
        )}
        {children}
        <CopyButton text={tree.text} />
      </div>
      {tree.prefix && (
        <small className="json-prefix">
          JSON 预览和复制已忽略原文前缀 <code>{tree.prefix.trim() || 'BOM'}</code>
        </small>
      )}
      {(copy || onRestore) && (
        <div className="json-modified">
          <small>{hint}</small>
          <button
            className="link"
            disabled={!!target}
            onClick={() => {
              setCopy(undefined)
              onRestore?.()
              saveFolds(new Set())
              move(0)
            }}
          >
            还原
          </button>
        </div>
      )}
      <div className="json-panel">
        <div className="json-find" role="search" aria-label="JSON 搜索">
          <label>
            <Search />
            <input
              type="search"
              disabled={!!target}
              aria-label="搜索 JSON"
              placeholder={
                scope === 'key' ? '搜索字段名' : scope === 'value' ? '搜索内容' : '搜索字段名或内容'
              }
              maxLength={4096}
              value={query}
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  move(e.shiftKey ? -1 : 1)
                } else if (e.key === 'Escape' && query) {
                  e.preventDefault()
                  search('')
                }
              }}
            />
          </label>
          <select
            aria-label="JSON 搜索范围"
            disabled={!!target}
            value={scope}
            onChange={(e) => {
              setScope(e.target.value as JsonScope)
              move(0)
            }}
          >
            <option value="all">全部</option>
            <option value="key">字段名</option>
            <option value="value">内容</option>
          </select>
          <span role="status">{query && (count ? current + 1 + ' / ' + count : '无匹配')}</span>
          <button
            className="flat"
            aria-label="上一个"
            title="上一个 (Shift + Enter)"
            disabled={!!target || !count}
            onClick={() => move(-1)}
          >
            <ChevronUp />
          </button>
          <button
            className="flat"
            aria-label="下一个"
            title="下一个 (Enter)"
            disabled={!!target || !count}
            onClick={() => move(1)}
          >
            <ChevronDown />
          </button>
        </div>
        <JsonView
          lines={tree.lines}
          folded={folded}
          onFold={onFold}
          hits={hits}
          current={current}
          edit={disabled || target ? undefined : setTarget}
          target={target}
        >
          {target && (
            <JsonEdit
              tree={tree}
              target={target}
              hint={hint}
              apply={apply}
              close={() => setTarget(undefined)}
            />
          )}
        </JsonView>
      </div>
    </>
  )
}

export function Modal({ title, children, close, busy = false }: {
  title: string; children: ReactNode; close: () => void; busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog ref={ref} aria-label={title} aria-busy={busy} onCancel={(e) => busy ? e.preventDefault() : close()}>
      <div className="between">
        <h2>{title}</h2>
        <button className="icon flat" title="关闭" onClick={close} disabled={busy}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function FormFields({ fields }: { fields: FormField[] }) {
  return (
    <>
      <Pairs
        rows={fields.slice(0, 256).map(({ name, value, filename, size, contentType }) => [
          name,
          filename === null ? (
            value
          ) : (
            <div className="attachment">
              <Paperclip />
              <span>{filename || '未选择文件'}</span>
              <small>
                {size === null ? '文件内容未确认' : size.toLocaleString() + ' B'}
                {contentType && ' · ' + contentType}
              </small>
            </div>
          ),
        ])}
      />
      {fields.length > 256 && <small>仅预览前 256 项</small>}
    </>
  )
}

function FieldValue({ value }: { value: string }) {
  const [raw, setRaw] = useState(false)
  const [copy, setCopy] = useState<JsonTree>()
  const tree = useMemo(() => (/^\s*(?:[{[]|\)\]\}')/.test(value) ? parseJsonView(value) : null), [value])
  if (!tree || !'{['.includes(tree.lines[0].value[0])) return value
  const toggle = (
    <button className="small" onClick={() => setRaw(!raw)}>
      {raw ? 'JSON 预览' : '原文'}
    </button>
  )
  return (
    <div className="json-field">
      {raw ? (
        <>
          <div className="body-tools">
            {toggle}
            <CopyButton text={value} />
          </div>
          {value}
        </>
      ) : (
        <JsonPreview
          tree={copy ?? tree}
          onChange={setCopy}
          onRestore={copy ? () => setCopy(undefined) : undefined}
        >
          {toggle}
        </JsonPreview>
      )}
    </div>
  )
}

export function Pairs({ rows }: { rows: [string, ReactNode][] }) {
  if (!rows.length) return <p className="muted">无字段</p>
  return (
    <table className="pairs" data-split>
      <thead>
        <tr>
          <th>
            字段
            <Divider panel="fields" />
          </th>
          <th>值</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([key, val], i) => (
          <tr key={i}>
            <td>{key}</td>
            <td>{typeof val === 'string' ? <FieldValue value={val} /> : val}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
