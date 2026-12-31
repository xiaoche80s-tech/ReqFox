import { useLayoutEffect, useRef, useState } from 'react'
import { Check, X } from 'lucide-react'
import { changeNode, nodeValue, parseJsonView, type JsonTree } from './json'
import type { JsonTarget } from './JsonView'

const defaults = { 字符串: '', 数字: '0', 布尔值: 'true', null: 'null', 对象: '{}', 数组: '[]' }
type Kind = keyof typeof defaults

function kindOf(raw: string): Kind {
  if (raw.startsWith('"')) return '字符串'
  if (raw.startsWith('{')) return '对象'
  if (raw.startsWith('[')) return '数组'
  if (raw === 'null') return 'null'
  if (raw === 'true' || raw === 'false') return '布尔值'
  return '数字'
}

export function JsonEdit({
  tree,
  target,
  hint,
  apply,
  close,
}: {
  tree: JsonTree
  target: JsonTarget
  hint: string
  apply: (tree: JsonTree) => void
  close: () => void
}) {
  const { line, type } = target
  const addKey = type === 'add' && line.value.startsWith('{')
  const [initial] = useState(() => {
    const raw = type === 'edit' ? nodeValue(tree, line.number) : '""'
    const kind = kindOf(raw)
    const value: string = kind === '字符串' ? JSON.parse(raw) : parseJsonView(raw)!.text
    return { kind, value }
  })
  const [kind, setKind] = useState(initial.kind)
  const [value, setValue] = useState(initial.value)
  const [key, setKey] = useState('')
  const [error, setError] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const label = type === 'delete' ? '确认删除' : type === 'add' ? '添加节点' : '保存修改'
  const unmodified = type === 'edit' && kind === initial.kind && value === initial.value
  useLayoutEffect(() => {
    const row = ref.current!
    const input = row.querySelector<HTMLElement>('input, textarea, select, button')!
    input.focus({ preventScroll: true })
    if (input instanceof HTMLTextAreaElement) input.select()
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [])
  const save = () => {
    if (unmodified) return close()
    try {
      if (type === 'delete') return apply(changeNode(tree, line.number, { type }))
      const raw = kind === '字符串' ? JSON.stringify(value) : value.trim()
      if (kindOf(raw) !== kind) throw Error('请输入有效的' + kind)
      apply(changeNode(tree, line.number, { type, key, value: raw }))
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <div
      ref={ref}
      className="node-editor"
      role="group"
      aria-label={type === 'delete' ? '删除节点' : type === 'add' ? '新增节点' : '编辑节点值'}
      onInput={() => setError('')}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
        } else if (e.key === 'Enter' && !e.shiftKey && e.target instanceof HTMLTextAreaElement) {
          e.preventDefault()
          save()
        } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
          e.preventDefault()
          ref.current?.querySelector<HTMLElement>('textarea, select')?.focus()
        }
      }}
    >
      <div className="node-fields" style={{ paddingLeft: 'min(10cqw, ' + line.depth * 2 + 'ch)' }}>
        {type === 'delete' ? (
          <span className="delete-label ellipsis">
            {line.key || line.value}
            {line.end ? ' 及子节点' : ''}
          </span>
        ) : (
          <>
            {addKey ? (
              <input
                aria-label="字段名"
                placeholder="新字段名"
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
            ) : type === 'edit' && line.key ? (
              <span className="key ellipsis" title={line.key}>
                {line.key}:
              </span>
            ) : null}
            {kind === '布尔值' ? (
              <select aria-label="节点值" value={value} onChange={(e) => setValue(e.target.value)}>
                <option>true</option>
                <option>false</option>
              </select>
            ) : (
              kind !== 'null' && (
                <textarea
                  aria-label="节点值"
                  placeholder={type === 'add' ? '新增值' : '节点值'}
                  spellCheck={false}
                  rows={Math.min(5, value.split('\n', 5).length)}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                />
              )
            )}
            <select
              aria-label="值类型"
              value={kind}
              onChange={(e) => {
                const next = e.target.value as Kind
                setKind(next)
                setValue(next === initial.kind ? initial.value : defaults[next])
                setError('')
              }}
            >
              {Object.keys(defaults).map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </>
        )}
        <button className="small flat" aria-label="取消" title="取消 (Esc)" onClick={close}>
          <X />
        </button>
        <button
          className={type === 'delete' ? 'small danger' : 'small primary'}
          aria-label={label}
          title={label + ' · ' + hint}
          disabled={unmodified}
          onClick={save}
        >
          {type === 'delete' ? label : <Check />}
        </button>
      </div>
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
    </div>
  )
}
