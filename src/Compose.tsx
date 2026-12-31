import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Info, Paperclip, Plus, Send, Square, Star, Trash2, X } from 'lucide-react'
import { api, urlParts, type Detail, type Pair, type Preview, type Summary } from './model'
import { FormFields, JsonPreview, Method, Modal, Pairs } from './Shared'
import { parseJsonView } from './json'
import { Inspector } from './Inspect'
import { Divider } from './Divider'
import type { Favorite } from './libraryModel'

export type Tab = {
  key: string
  method: string
  url: string
  original?: Pick<Detail, 'id' | 'url' | 'requestText' | 'form'> & { missing: boolean }
  headers: Pair[]
  body: string | null
  raw?: string
  credentials: boolean
  running?: string
  result?: string
  error?: string
}

type Submission = Pick<Tab, 'method' | 'url' | 'headers' | 'body' | 'credentials'> & {
  parentId: string | null
  operation: string
  confirmed: boolean
}

export function makeTab(detail?: Detail, editedBody?: string): Tab {
  return {
    key: crypto.randomUUID(),
    original: detail && {
      id: detail.id,
      url: detail.url,
      requestText: detail.requestText,
      missing: detail.request.body === null,
      form: detail.form,
    },
    method: detail?.method ?? 'GET',
    url: detail?.url ?? '',
    headers: detail?.request.headers.map(([k, v]) => [k, v] as Pair) ?? [['', '']],
    body: editedBody ?? (detail ? null : ''),
    credentials: false,
  }
}

export function Compose({
  tabs,
  active,
  select,
  add,
  close,
  update,
  rows,
  locate,
  openCert,
  favorite,
}: {
  tabs: Tab[]
  active: string
  select: (key: string) => void
  add: (d?: Detail, editedBody?: string) => void
  close: (key: string) => void
  update: (id: string, changes: Partial<Tab>) => void
  rows: Summary[]
  locate: (id: string) => void
  openCert: () => void
  favorite: (source: Favorite) => void
}) {
  const tab = tabs.find((t) => t.key === active) ?? tabs[0]
  const result = tab && rows.find((row) => row.id === (tab.running ?? tab.result))
  return (
    <div className="compose">
      <div className="draft-tabs">
        {tabs.map((t) => (
          <div key={t.key} className={t === tab ? 'draft on' : 'draft'}>
            <button className="flat" onClick={() => select(t.key)}>
              <Method name={t.method} />
              <span className="ellipsis">{urlParts(t.url).name || '新请求'}</span>
            </button>
            <button
              title="关闭标签"
              className="icon flat"
              disabled={!!t.running}
              onClick={() => close(t.key)}
            >
              <X />
            </button>
          </div>
        ))}
        <button className="icon" title="新建标签" onClick={() => add()}>
          <Plus />
        </button>
      </div>
      {tab && (
        <div className={'send-split' + (result ? ' result' : '')} data-split>
          <Editor
            key={tab.key}
            tab={tab}
            set={(changes) => update(tab.key, changes)}
            locate={locate}
            favorite={() => favorite({ tab })}
          />
          {result && <Divider panel="replay" />}
          {result && (
            <Inspector
              key={result.id}
              row={result}
              replay={add}
              parent={locate}
              openCert={openCert}
              favorite={(capture) => favorite({ capture })}
            />
          )}
        </div>
      )}
    </div>
  )
}

export function Editor({
  tab,
  set,
  locate,
  favorite,
  stored,
}: {
  tab: Tab
  set: (values: Partial<Tab>) => void
  locate?: (id: string) => void
  favorite?: () => void
  stored?: {
    preview: () => Promise<Preview>
    send: (operation: string) => Promise<void>
    onEditing: (value: boolean) => void
    prune: number
    instructions: string
  }
}) {
  const showBody = tab.original ? tab.body !== null || tab.original.missing : !!stored
  const [section, setSection] = useState<'headers' | 'body'>(showBody ? 'body' : 'headers')
  const [reviewed, setReviewed] = useState<{
    preview: Preview
    payload: Submission
    commit?: (operation: string) => Promise<void>
  }>()
  const [showPreview, setShowPreview] = useState(!!tab.original)
  const preview = reviewed?.preview
  const [checking, setChecking] = useState(false)
  const [editingJson, setEditingJson] = useState(false)
  const [reading, setReading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const onEditing = stored?.onEditing
  useLayoutEffect(() => {
    onEditing?.(editingJson || checking || reading)
    return () => onEditing?.(false)
  }, [editingJson, checking, reading, onEditing])
  const locked = useRef(false)
  const { url, method, headers, original, body, running, raw } = tab
  const missing = original?.missing && body === null && raw === undefined
  const text = body ?? original?.requestText ?? ''
  const form = body === null && raw === undefined ? original?.form : null
  const source = reviewed ? reviewed.payload.body : body
  const jsonText =
    (section === 'body' || reviewed) && raw === undefined ? (source ?? (original?.form ? null : original?.requestText)) : null
  const json = useMemo(() => parseJsonView(jsonText ?? null), [jsonText])
  const formatted = json && json.prefix + json.text
  const cross = original && urlParts(url).origin !== urlParts(original.url).origin
  const draft = (): Submission => ({
    method,
    url,
    headers: headers.filter(([k, v]) => k || v),
    body,
    parentId: original?.id ?? null,
    credentials: !cross && tab.credentials,
    operation: crypto.randomUUID(),
    confirmed: false,
  })
  const send = async (payload: Submission, commit?: (operation: string) => Promise<void>) => {
    if (locked.current || running) return
    locked.current = true
    setReviewed(undefined)
    set({ running: payload.operation, error: '', result: undefined })
    try {
      let result: string | undefined
      if (commit) await commit(payload.operation)
      else result = await api.send({ ...payload, confirmed: true })
      set({ running: undefined, result })
    } catch (err) {
      set({ running: undefined, error: String(err) })
    } finally {
      locked.current = false
    }
  }
  const review = async () => {
    if (checking || locked.current || running) return
    setChecking(true)
    try {
      const payload = draft()
      const preview = await (stored ? stored.preview() : api.preview(payload))
      set({ error: '' })
      if (stored || original || !['GET', 'HEAD', 'OPTIONS'].includes(method)) setReviewed({ preview, payload, commit: stored?.send })
      else await send(payload)
    } catch (err) {
      set({ error: String(err) })
    } finally {
      setChecking(false)
    }
  }
  const replace = (i: number, entry: Pair) => set({ headers: headers.map((h, n) => (n === i ? entry : h)) })
  const binary = raw !== undefined || (original && original.requestText === null && body === null && !missing)
  const importBody = (file: File) => {
    if (file.size > 8 * 1024 * 1024) return set({ error: '正文超过 8 MiB' })
    setReading(true)
    const reader = new FileReader()
    reader.onerror = () => set({ error: '无法读取正文文件' })
    reader.onload = () => set({ raw: String(reader.result).split(',')[1], body: null, error: '' })
    reader.onloadend = () => setReading(false)
    reader.readAsDataURL(file)
  }
  const editText = (
    <button className="small" disabled={editingJson} onClick={() => setShowPreview(false)}>
      编辑原文
    </button>
  )
  return (
    <section className="editor" inert={checking && !running || reading}>
      {original && locate && (
        <div className="source-line">
          <button className="link" onClick={() => locate(original.id)}>
            查看原请求
          </button>
          修改副本不会影响原记录
        </div>
      )}
      <div className="request-bar">
        <select
          aria-label="请求方法"
          value={method}
          disabled={!!running}
          onChange={(e) => set({ method: e.target.value })}
        >
          {[...new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', method])].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <input
          aria-label="请求地址"
          placeholder="https://example.com/api"
          value={url}
          disabled={!!running}
          onChange={(e) => set({ url: e.target.value, credentials: false })}
        />
        {running ? (
          <button
            className="danger"
            onClick={() => api.cancel(running).catch((e) => set({ error: String(e) }))}
          >
            <Square size={15} />
            取消
          </button>
        ) : (
          <button className="primary" disabled={!url || checking || editingJson || missing || reading} onClick={review}>
            <Send size={16} />
            发送
          </button>
        )}
        {favorite && (
          <button
            className="icon"
            aria-label="保存草稿到运维请求"
            title="保存草稿到运维请求"
            disabled={!url || checking || editingJson || !!running}
            onClick={favorite}
          >
            <Star />
          </button>
        )}
      </div>
      {tab.error && <p className="error">{tab.error}</p>}
      {missing && <p className="warn">请求正文缺失。请在正文中补写内容、导入完整正文或明确设为空。</p>}
      {original && (
        <div className="credential-row">
          {cross ? (
            <span className="warn">目标已更改，将移除凭证头。请检查查询参数和正文。</span>
          ) : (
            <label>
              <input
                type="checkbox"
                disabled={!!running}
                checked={tab.credentials}
                onChange={(e) => set({ credentials: e.target.checked })}
              />
              沿用原请求中的 Cookie 和认证头
            </label>
          )}
        </div>
      )}
      <div className="tabs">
        <button className={section === 'headers' ? 'on' : ''} onClick={() => setSection('headers')}>
          请求头
        </button>
        <button className={section === 'body' ? 'on' : ''} onClick={() => setSection('body')}>
          正文
        </button>
      </div>
      {section === 'headers' ? (
        <div className="header-editor" data-split>
          <div className="edit-row titles">
            <b>
              字段
              <Divider panel="headers" />
            </b>
            <b>值</b>
          </div>
          {headers.map(([k, v], i) => (
            <div key={i} className="edit-row">
              <input
                placeholder="名称"
                value={k}
                aria-label={'字段 ' + (i + 1)}
                disabled={!!running}
                onChange={(e) => replace(i, [e.target.value, v])}
              />
              <input
                placeholder="值"
                value={v}
                aria-label={'值 ' + (i + 1)}
                disabled={!!running}
                onChange={(e) => replace(i, [k, e.target.value])}
              />
              <button
                className="icon flat"
                disabled={!!running}
                title="删除字段"
                onClick={() => set({ headers: headers.filter((_, n) => n !== i) })}
              >
                <Trash2 />
              </button>
            </div>
          ))}
          <button
            className="add-row"
            disabled={!!running}
            onClick={() => set({ headers: [...headers, ['', '']] })}
          >
            <Plus />
            添加一行
          </button>
        </div>
      ) : (
        <div className="body-editor">
          {stored && (
            <div className="body-tools">
              <input hidden type="file" ref={fileInput} aria-label="完整正文文件" onChange={(e) => {
                const file = e.target.files?.[0]
                if (file) importBody(file)
                e.target.value = ''
              }} />
              <button className="small" disabled={!!running || reading || editingJson} onClick={() => fileInput.current?.click()}>
                <Paperclip />导入完整正文
              </button>
              {missing && <button className="small" onClick={() => set({ body: '' })}>确认为空正文</button>}
              {(form || headers.some(([k, v]) => k.toLowerCase() === 'content-type' && /^multipart\//i.test(v))) &&
                <small>上传表单需包含分隔符和全部字段，单个文件不能还原整份表单。</small>}
            </div>
          )}
          {form && missing && <FormFields fields={form} />}
          {form && !missing && (binary || showPreview) ? (
            <>
              {!binary && <div className="body-tools">{editText}</div>}
              <FormFields fields={form} />
            </>
          ) : binary ? (
            <p>{raw !== undefined ? '已导入正文，将按文件原始字节发送。' : '这是二进制或非 UTF-8 内容。重发时将保留原始字节。'}</p>
          ) : showPreview && json ? (
            <JsonPreview
              tree={json}
              disabled={!!running || checking}
              onEditing={setEditingJson}
              hint="修改会写入当前请求草稿"
              onChange={(next) => set({ body: next.prefix + next.source })}
            >
              {editText}
            </JsonPreview>
          ) : (
            <>
              <div className="body-tools">
                {!form && (
                  <button
                    className="small"
                    disabled={!!running || !formatted || formatted === text}
                    onClick={() => formatted && set({ body: formatted })}
                  >
                    格式化 JSON
                  </button>
                )}
                <button className="small" disabled={missing || (!form && !json)} onClick={() => setShowPreview(true)}>
                  {form ? '表单预览' : 'JSON 预览'}
                </button>
              </div>
              <textarea
                aria-label="请求正文"
                spellCheck={false}
                placeholder="填写请求正文"
                value={text}
                disabled={!!running}
                onChange={(e) => {
                  setShowPreview(false)
                  set({ body: e.target.value })
                }}
              />
            </>
          )}
          {(original || raw !== undefined) && (
            <div className="between">
              <small>{missing ? '原记录仍保留缺失标记' : raw !== undefined ? '已替换正文' : body === null ? '保留原始字节和内容编码' : '将按 UTF-8 发送修改后的正文'}</small>
              {binary ? (
                <button disabled={!!running || reading} onClick={() => set({ body: '', raw: undefined })}>
                  替换为文本
                </button>
              ) : null}
              {original && (raw !== undefined || !binary) && (
                <button
                  className="link"
                  disabled={!!running || editingJson || reading || (body === null && raw === undefined)}
                  onClick={() => {
                    setShowPreview(true)
                    set({ body: null, raw: undefined })
                  }}
                >
                  还原正文
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <p className="aside-tip">
        <Info size={16} />
        发送时自动计算主机和正文长度，不自动跟随重定向或重试。
      </p>
      {reviewed && preview && (
        <Modal title={original ? '确认重发请求' : '确认发送请求'} close={() => setReviewed(undefined)}>
          <p className="preview-url">
            <Method name={reviewed.payload.method} /> {preview.url}
          </p>
          <p>将发送 {preview.bytes} 字节正文。此操作会访问真实服务器，可能修改数据。</p>
          {stored?.instructions.trim() && (
            <div className="review-usage">
              <b>使用说明</b>
              <p>{stored.instructions}</p>
            </div>
          )}
          {stored && stored.prune > 0 && (
            <p className="warn">
              历史已达上限。确认发送将清理最早的 {stored.prune} 条发送记录。可返回后在「设置 →
              数据库与历史」中提高上限。
            </p>
          )}
          {raw === undefined &&
            reviewed.payload.body === null &&
            original?.form?.some((f) => f.filename !== null) && (
              <p className="warn">将重新上传原表单中的文件，请确认目标地址和文件内容。</p>
            )}
          {preview.crossOrigin && <p className="warn">目标与原请求不同，请确认地址、参数和正文。</p>}
          {preview.removed.length > 0 && (
            <p className="muted">已剔除或自动重建的字段包括 {preview.removed.join('、')}</p>
          )}
          <details>
            <summary>查看待发送的请求头</summary>
            <Pairs rows={preview.headers} />
          </details>
          {json && (
            <details>
              <summary>查看待发送的 JSON 正文</summary>
              <JsonPreview
                tree={json}
                hint="保存后返回草稿，需重新确认发送"
                onEditing={setEditingJson}
                onChange={(next) => {
                  setReviewed(undefined)
                  set({ body: next.prefix + next.source })
                  setSection('body')
                  setShowPreview(true)
                }}
              />
            </details>
          )}
          <div className="dialog-buttons">
            <button onClick={() => setReviewed(undefined)}>返回编辑</button>
            <button className="primary" disabled={editingJson} onClick={() => send(reviewed.payload, reviewed.commit)}>
              确认发送
            </button>
          </div>
        </Modal>
      )}
    </section>
  )
}
