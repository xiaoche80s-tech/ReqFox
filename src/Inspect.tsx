import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTrafficColumns } from './Divider'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ChevronDown, Globe, LockKeyhole, RefreshCw, RotateCcw, Star, X } from 'lucide-react'
import { api, browsers, urlParts, type Detail, type Message, type Summary } from './model'
import { emptyFilters, methods, type Filters, type RequestRow } from './filters'
import { CopyButton, FormFields, JsonPreview, Method, Pairs, Status } from './Shared'
import { parseJsonView, type JsonTree } from './json'
import type { FoldControls } from './JsonView'

export function TrafficFilters({
  rows,
  filters,
  filter,
}: {
  rows: RequestRow[]
  filters: Filters
  filter: (patch: Partial<Filters>) => void
}) {
  const { browser, protocol, method, domain, hideStatic } = filters
  const { domains, options } = useMemo(() => {
    const hosts = new Set<string>()
    const verbs = new Set(methods)
    for (const row of rows) {
      if (row.domain) hosts.add(row.domain)
      verbs.add(row.method)
    }
    if (method) verbs.add(method)
    return { domains: [...hosts].sort(), options: [...verbs] }
  }, [rows, method])
  return (
    <div className="scope" role="group" aria-label="请求筛选">
      <label className="filter-select">
        <select aria-label="协议" value={protocol} onChange={(e) => filter({ protocol: e.target.value })}>
          <option value="">全部协议</option>
          <option value="http">HTTP</option>
          <option value="https">HTTPS</option>
        </select>
        <ChevronDown />
      </label>
      <label className="filter-select">
        <select aria-label="请求方法" value={method} onChange={(e) => filter({ method: e.target.value })}>
          <option value="">全部方法</option>
          {options.map((m) => <option key={m}>{m}</option>)}
        </select>
        <ChevronDown />
      </label>
      <label className="domain-search">
        <Globe />
        <input
          type="search"
          aria-label="域名"
          list="domains"
          autoComplete="off"
          spellCheck={false}
          placeholder="输入或选择域名"
          value={domain}
          onChange={(e) => filter({ domain: e.target.value })}
        />
        <datalist id="domains">
          {domains.map((host) => <option key={host} value={host} />)}
        </datalist>
      </label>
      <label className="static-filter" title="按路径隐藏 JS、CSS、图片、字体等静态文件，保留 POST 等请求">
        <input type="checkbox" checked={hideStatic} onChange={(e) => filter({ hideStatic: e.target.checked })} />
        隐藏静态资源
      </label>
      {browser && (
        <button className="small browser-scope" onClick={() => filter({ browser: '' })} title="移除浏览器筛选">
          {browsers[browser].name}
          <X />
        </button>
      )}
      <button className="link reset" disabled={!Object.values(filters).some(Boolean)} onClick={() => filter(emptyFilters)}>
        <RotateCcw />
        重置筛选
      </button>
    </div>
  )
}

function RequestTime({ at }: { at: number }) {
  const date = new Date(at)
  const time = date.toTimeString().slice(0, 8)
  const millis = '.' + String(date.getMilliseconds()).padStart(3, '0')
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleDateString() + ' ' + time + millis}>
      {time}<span>{millis}</span>
    </time>
  )
}

export function TrafficTable({
  rows,
  current,
  chosen,
  choose,
  filters,
}: {
  rows: Summary[]
  current: string
  chosen: string
  choose: (id: string) => void
  filters: Filters
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  const columns = useTrafficColumns()
  const virtual = useVirtualizer({
    count: rows.length,
    getItemKey: useCallback((index: number) => rows[index].id, [rows]),
    anchorTo: scrolled ? 'end' : 'start',
    getScrollElement: () => ref.current,
    estimateSize: () => 58,
    overscan: 8,
  })
  const selected = rows.findIndex((r) => r.id === current)
  // Follow explicit navigation, never pull the reader back when new records arrive.
  useEffect(() => {
    if (chosen && current === chosen) virtual.scrollToIndex(selected, { align: 'auto' })
    else virtual.scrollToOffset(0)
  }, [virtual, chosen, filters])
  return (
    <section
      className={'traffic' + (columns.compact ? ' compact' : '')}
      style={{ '--traffic-columns': columns.columns } as CSSProperties}
    >
      <div className="tr columns" ref={columns.ref}>
        <span className="time-label" title="按请求开始时间倒序排列">
          时间 <ArrowDown />
          {columns.handle(0)}
        </span>
        <span>方法{columns.handle(1)}</span>
        <span>名称{columns.handle(2)}</span>
        <span>状态{columns.handle(3)}</span>
        <span>耗时</span>
      </div>
      <div
        className="scroll-table"
        ref={ref}
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
        role="listbox"
        aria-label="请求列表"
        tabIndex={0}
        onKeyDown={(e) => {
          if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return
          e.preventDefault()
          const next = rows[selected + (e.key === 'ArrowUp' ? -1 : 1)]
          if (next) choose(next.id)
        }}
      >
        <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
          {virtual.getVirtualItems().map((v) => {
            const row = rows[v.index]
            const url = urlParts(row.url)
            const tunnel = row.method === 'CONNECT'
            return (
              <button
                key={row.id}
                ref={virtual.measureElement}
                data-index={v.index}
                style={{ transform: 'translateY(' + v.start + 'px)' }}
                className="tr data-row"
                role="option"
                tabIndex={-1}
                aria-selected={current === row.id}
                title={row.url}
                onClick={() => choose(row.id)}
              >
                <RequestTime at={row.at} />
                <span className="method-cell">
                  {tunnel ? <LockKeyhole size={16} className="muted" /> : <Method name={row.method} />}
                </span>
                <span className="row-name">
                  <span className="ellipsis">{tunnel ? url.host || row.url : url.name}</span>
                  <small>
                    <span className="ellipsis">{tunnel ? 'HTTPS' : url.host}</span>
                    <span className="source-tag">
                      {row.source === 'library'
                        ? '运维'
                        : row.source === 'replay'
                          ? '重放'
                          : row.source === 'send'
                            ? '手动'
                            : row.source}
                    </span>
                  </small>
                </span>
                <Status row={row} />
                <span>{row.duration === null ? '—' : row.duration + ' ms'}</span>
              </button>
            )
          })}
        </div>
        {!rows.length && <p className="muted no-results">没有符合条件的请求</p>}
      </div>
    </section>
  )
}

function BodyView({
  part,
  text,
  form,
  folded,
  onFold,
  copy,
  setCopy,
  forReplay,
  onEditing,
}: {
  part: Message
  text: string | null
  form: Detail['form']
  copy?: JsonTree
  setCopy: (value?: JsonTree) => void
  forReplay: boolean
  onEditing?: (editing: boolean) => void
} & FoldControls) {
  const json = useMemo(() => copy ?? (form ? null : parseJsonView(text)), [copy, text, form])
  const [selected, setFormat] = useState<string>()
  const format = selected ?? (form ? '表单' : json ? 'JSON' : text !== null ? '文本' : 'Base64')
  if (part.body === null) return <p className="muted">正文未保留，可能为流式传输或超出缓存限制。</p>
  if (!part.body) return <p className="muted">正文为空</p>
  const formats = (
    <select aria-label="正文格式" value={format} onChange={(e) => setFormat(e.target.value)}>
      {form && <option>表单</option>}
      {json && <option>JSON</option>}
      {text !== null && <option>文本</option>}
      <option>Base64</option>
    </select>
  )
  if (format === 'JSON' && json) {
    return (
      <JsonPreview
        tree={json}
        controls={{ folded, onFold }}
        onChange={setCopy}
        onEditing={onEditing}
        onRestore={copy ? () => setCopy() : undefined}
        hint={forReplay ? '编辑请求副本，重发时使用修改后的正文' : '仅编辑可复制的本地副本'}
      >
        {formats}
      </JsonPreview>
    )
  }
  const content = (format === '文本' ? text : null) ?? part.body
  const short = content.length < 90_000 && content.split('\n', 2001).length <= 2000
  return (
    <>
      <div className="body-tools">
        {formats}
        {format !== '表单' && <CopyButton text={content} />}
      </div>
      {form && format === '表单' ? (
        <>
          <p className="form-note muted">已保留原始表单，重发时会一并发送其中的文件。</p>
          <FormFields fields={form} />
        </>
      ) : (
        <>
          <pre className="code">
            {short
              ? content.split('\n').map((line, i) => (
                  <div key={i}>
                    <span className="line">{i + 1}</span>
                    <span>{line}</span>
                  </div>
                ))
              : content.slice(0, 500_000)}
          </pre>
          {content.length > 500_000 && <small>仅预览前 50 万字符。复制可获取完整内容。</small>}
        </>
      )}
    </>
  )
}

export function Inspector({
  row,
  stored,
  favorite,
  pin,
  replay,
  parent,
  openCert,
}: {
  row: Summary
  stored?: Detail
  favorite?: (data: Detail) => void
  pin?: () => void
  replay: (r: Detail, editedBody?: string) => void
  parent: (id: string) => void
  openCert: () => void
}) {
  const [live, setData] = useState<Detail>()
  const data = stored ?? live
  const [failed, setFailed] = useState('')
  const [selectedSide, setSide] = useState<'request' | 'response'>()
  const [folds, setFolds] = useState(() => ({ request: new Set<number>(), response: new Set<number>() }))
  const [copies, setCopies] = useState<{ request?: JsonTree; response?: JsonTree }>({})
  const [editingRequest, setEditingRequest] = useState(false)
  const side = selectedSide ?? (row.sessionId || !row.status ? 'request' : 'response')
  useEffect(() => {
    if (stored) return
    let ignore = false
    api
      .detail(row.id)
      .then((value) => {
        if (!ignore) {
          setData(value)
          setFailed('')
        }
      })
      .catch((err) => {
        if (!ignore) setFailed(String(err))
      })
    return () => {
      ignore = true
    }
  }, [row, stored])
  const tunnel = row.method === 'CONNECT'
  const part = data?.[side]
  const multipart =
    side === 'request' &&
    part?.headers.some(
      ([key, value]) => key.toLowerCase() === 'content-type' && /^multipart\/form-data\s*(;|$)/i.test(value),
    )
  const overLimit =
    Number(part?.headers.find(([k]) => k.toLowerCase() === 'content-length')?.[1]) > 8 * 1024 * 1024
  const size =
    part?.body == null
      ? undefined
      : (part.body.length * 3) / 4 - (part.body.endsWith('==') ? 2 : part.body.endsWith('=') ? 1 : 0)
  const url = urlParts(row.url)
  const query = url.name.includes('?') ? [...new URLSearchParams(url.name.slice(url.name.indexOf('?')))] : []
  const name = side === 'request' ? '请求' : '响应'
  const reason = tunnel
    ? '隧道没有可编辑的 HTTP 请求'
    : !data
      ? '正在加载'
      : row.duration === null
        ? '等待请求完成'
        : row.status === 101 || data.request.headers.some(([k]) => k.toLowerCase() === 'upgrade')
          ? '不支持重发协议升级请求'
          : data.request.body === null
            ? '请求正文没有完整保留'
            : ''
  return (
    <article className="inspector" onFocusCapture={pin} onPointerDownCapture={pin}>
      <div className="detail-title between">
        <h2 title={row.url} className="ellipsis">
          {tunnel ? url.host || row.url : url.name.split('?')[0]}
        </h2>
        {favorite && !tunnel && (
          <button
            className="icon save-capture"
            title="保存请求和响应到运维请求"
            aria-label="保存到运维请求"
            disabled={!data || row.duration === null}
            onClick={() => data && favorite(data)}
          >
            <Star />
          </button>
        )}
        <button
          className="replay"
          disabled={(!stored && !row.replayable) || !data || editingRequest}
          title={stored ? '以这次请求为基础编辑草稿' : reason || (copies.request ? '使用已编辑的 JSON 副本创建重放草稿' : '在新标签页中编辑请求副本')}
          onClick={() => data && replay(data, copies.request && copies.request.prefix + copies.request.source)}
        >
          <RefreshCw size={16} />
          {stored ? '载入草稿' : '编辑并重发'}
        </button>
      </div>
      <div className="url-bar">
        <Status row={row} detail />
        <span>{row.method}</span>
        <span className="ellipsis" title={row.url}>
          {row.url}
        </span>
        {row.duration !== null && <small title={new Date(row.at).toLocaleString()}>{row.duration} ms</small>}
        <CopyButton text={row.url} />
      </div>
      {row.parentId && (
        <button className="link" onClick={() => parent(row.parentId!)}>
          <RotateCcw size={14} />
          查看原请求
        </button>
      )}
      {(failed || row.error) && <p className="error">{failed || row.error}</p>}
      {tunnel ? (
        <div className="note">
          <b>HTTPS 隧道</b>
          <p>此记录只包含连接目标。请在独立调试窗口重新加载页面，选择对应的 GET 或 POST 请求查看详情。</p>
          <button onClick={openCert}>打开抓包与证书设置</button>
        </div>
      ) : (
        <>
          <div className="tabs">
            {(['request', 'response'] as const).map((s) => (
              <button key={s} className={s === side ? 'on' : ''} onClick={() => setSide(s)}>
                {s === 'request' ? '请求' : '响应'}
              </button>
            ))}
              {copies.request && row.replayable && <small>重发将使用已编辑的请求副本</small>}
          </div>
          {data && part ? (
            <div key={side} className="detail-scroll">
              {side === 'request' && query.length > 0 && (
                <details open>
                  <summary>
                    <ChevronDown />
                    查询参数
                  </summary>
                  <Pairs rows={query} />
                </details>
              )}
              <details open={!multipart}>
                <summary>
                  <ChevronDown />
                  {name}头 <small>{part.version}</small>
                </summary>
                <Pairs rows={part.headers} />
              </details>
              <details className="body" open>
                <summary>
                  <ChevronDown />
                  {name}正文
                  {size !== undefined && (
                    <small title={part.decoded ? '浏览器解码后的正文大小' : '原始正文大小'}>
                      {size.toLocaleString()} B
                    </small>
                  )}
                </summary>
                {side === 'response' && row.duration === null ? (
                  <p className="muted">正在接收响应…</p>
                ) : multipart && part.body === null ? (
                  <>
                    <p className="form-note warn">
                      {overLimit
                        ? '包含文件和字段的完整表单超过 8 MiB，未保留正文，无法重放。'
                        : data.form
                          ? '仅预览。浏览器未提供可验证的完整文件，无法重放。'
                          : '未收到完整上传正文，无法重放。请在启用上传抓包的新调试窗口中重新上传。'}
                    </p>
                    {data.form && <FormFields fields={data.form} />}
                    {!overLimit && (
                      <button className="link" onClick={openCert}>
                        查看文件上传抓包设置
                      </button>
                    )}
                  </>
                ) : (
                  <BodyView
                    part={part}
                    copy={copies[side]}
                    setCopy={(value) => setCopies({ ...copies, [side]: value })}
                    forReplay={side === 'request' && row.replayable}
                    onEditing={side === 'request' ? setEditingRequest : undefined}
                    text={data[side === 'request' ? 'requestText' : 'responseText']}
                    form={multipart ? data.form : null}
                    folded={folds[side]}
                    onFold={(next) => setFolds({ ...folds, [side]: next })}
                  />
                )}
              </details>
              {reason && row.duration !== null && !multipart && <p className="muted">{reason}</p>}
            </div>
          ) : (
            <p className="muted no-results">{stored || failed || row.error ? '无可用响应' : '等待数据…'}</p>
          )}
        </>
      )}
    </article>
  )
}
