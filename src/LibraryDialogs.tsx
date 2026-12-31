import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, ChevronLeft, Database, FolderPlus, Plus, Server } from 'lucide-react'
import { Modal } from './Shared'
import {
  dbName,
  folderPaths,
  library,
  missingParts,
  requestData,
  type Catalog,
  type CopySource,
  type Estimate,
  type Favorite,
  type Folder,
  type Options,
  type Profile,
  type Profiles,
} from './libraryModel'
import { hasKeychain, urlParts } from './model'

type DialogProps = { close: () => void }

// Keep the dialog open on a failed write and never submit twice on a fast double click.
function useAction() {
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (action: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err) {
      setError(String(err))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { busy, error, run, setError }
}

export function DbPicker({
  profiles,
  db,
  pick,
  label = '当前数据库',
  disabled,
}: {
  profiles: Profiles
  db: string
  pick: (id: string) => void
  label?: string
  disabled?: boolean
}) {
  return (
    <select aria-label={label} value={db} disabled={disabled} onChange={(e) => pick(e.target.value)}>
      <option value="local">本机 SQLite</option>
      {profiles.connections.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name} · {p.kind === 'mysql' ? 'MySQL' : 'PostgreSQL'}
        </option>
      ))}
    </select>
  )
}

export function FolderPicker({
  folders,
  id,
  pick,
  label = '所属收藏夹',
  exclude,
  disabled,
}: {
  folders: Folder[]
  id: string
  pick: (id: string) => void
  label?: string
  exclude?: string
  disabled?: boolean
}) {
  const paths = useMemo(() => {
    const tree = folderPaths(folders)
    if (exclude) {
      const hidden = new Set([exclude])
      for (const [key, { folder }] of tree) {
        if (hidden.has(folder.parent) || key === exclude) {
          tree.delete(key)
          hidden.add(key)
        }
      }
    }
    return tree
  }, [folders, exclude])
  return (
    <select
      aria-label={label}
      value={id}
      disabled={disabled}
      title={paths.get(id)?.path}
      onChange={(e) => pick(e.target.value)}
    >
      <option value="">{label === '上级收藏夹' ? '顶层' : '未分类'}</option>
      {Array.from(paths, ([key, { path }]) => (
        <option key={key} value={key}>
          {path}
        </option>
      ))}
    </select>
  )
}

export function Confirm({
  title,
  children,
  accept,
  action,
  close,
}: DialogProps & {
  title: string
  children: ReactNode
  accept: () => Promise<void>
  action: string
}) {
  const { busy, error, run } = useAction()
  return (
    <Modal title={title} close={close} busy={busy}>
      {children}
      {error && <p className="error">{error}</p>}
      <div className="dialog-buttons">
        <button onClick={close} disabled={busy}>
          取消
        </button>
        <button className="danger" disabled={busy} onClick={() => run(accept)}>
          {action}
        </button>
      </div>
    </Modal>
  )
}

export function FolderDialog({
  db,
  folders,
  initial,
  saved,
  close,
}: DialogProps & {
  db: string
  folders: Folder[]
  initial: Folder
  saved: (id: string) => void
}) {
  const [name, setName] = useState(initial.name)
  const [parent, pick] = useState(initial.parent)
  const { run, busy, error } = useAction()
  return (
    <Modal title={initial.id ? '编辑收藏夹' : '新建收藏夹'} close={close} busy={busy}>
      <form
        className="library-form"
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => saved(await library.folder(db, name, parent, initial.id || undefined)))
        }}
      >
        <label>
          名称
          <input
            autoFocus
            required
            aria-label="收藏夹名称"
            value={name}
            placeholder="输入收藏夹名称"
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          上级收藏夹
          <FolderPicker folders={folders} id={parent} pick={pick} label="上级收藏夹" exclude={initial.id} />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-buttons">
          <button type="button" onClick={close} disabled={busy}>
            取消
          </button>
          <button className="primary" disabled={busy || !name.trim()}>
            {initial.id ? '保存' : '创建'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export function UsageInput({
  value,
  change,
  disabled,
}: {
  value: string
  change: (text: string) => void
  disabled?: boolean
}) {
  return (
    <textarea
      className="usage-input"
      aria-label="使用说明"
      placeholder="写明适用场景、需要替换的参数、执行风险和预期结果"
      value={value}
      disabled={disabled}
      onChange={(e) => change(e.target.value)}
    />
  )
}

export function FavoriteDialog({
  source,
  initial,
  close,
  saved,
}: DialogProps & {
  source: Favorite
  initial: string
  saved: (message: string) => void
}) {
  const d = 'capture' in source ? source.capture : source.tab
  const [name, setName] = useState(() => (urlParts(d.url).name.split('?')[0] || d.method).slice(0, 200))
  const [profiles, setProfiles] = useState<Profiles>({ connections: [], pending: {} })
  const [db, pick] = useState(initial)
  const [instructions, setInstructions] = useState('')
  const [folder, choose] = useState('')
  const [folders, setFolders] = useState<Folder[]>()
  const [adding, add] = useState(false)
  const [newName, setNewName] = useState('')
  const { run, busy, error, setError } = useAction()
  const missing = 'capture' in source ? missingParts(source.capture) : []
  useEffect(() => {
    let ignore = false
    library
      .profiles()
      .then((p) => {
        if (!ignore) setProfiles(p)
      })
      .catch((e) => setError(String(e)))
    return () => {
      ignore = true
    }
  }, [setError])
  useEffect(() => {
    let ignore = false
    setFolders(undefined)
    choose('')
    setError('')
    library
      .catalog(db)
      .then((c) => {
        if (!ignore) setFolders(c.folders)
      })
      .catch((err) => {
        if (!ignore) setError(String(err))
      })
    return () => {
      ignore = true
    }
  }, [db, setError])
  const save = async () => {
    if (adding) {
      const id = await library.folder(db, newName, folder)
      setFolders([...(folders ?? []), { id, name: newName, parent: folder }])
      choose(id)
      add(false)
      setNewName('')
      return
    }
    const key = { name, folder, instructions }
    if ('capture' in source) await library.capture(db, key, source.capture.id)
    else await library.save(db, requestData(source.tab, key))
    saved('已保存到 ' + dbName(db, profiles) + ' · ' + name)
  }
  return (
    <Modal title={'capture' in source ? '保存到运维请求' : '保存草稿到运维请求'} close={close} busy={busy}>
      <form
        className="library-form"
        onSubmit={(e) => {
          e.preventDefault()
          void run(save)
        }}
      >
        <div className="ellipsis muted" title={d.url}>
          {d.method}　{d.url}
        </div>
        <label>
          请求名称
          <input autoFocus required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          使用说明
          <UsageInput value={instructions} change={setInstructions} disabled={busy} />
        </label>
        <label>
          保存到
          <DbPicker db={db} profiles={profiles} pick={pick} label="目标数据库" disabled={busy} />
        </label>
        <div className="pick-folder">
          <label>
            {adding ? '上级收藏夹' : '所属收藏夹'}
            <FolderPicker
              id={folder}
              pick={choose}
              folders={folders ?? []}
              label={adding ? '上级收藏夹' : '所属收藏夹'}
              disabled={!folders || busy}
            />
          </label>
          {!adding && (
            <button
              type="button"
              className="icon"
              title="新建收藏夹"
              disabled={busy || !folders}
              onClick={() => add(true)}
            >
              <FolderPlus />
            </button>
          )}
        </div>
        {adding && (
          <label>
            新收藏夹名称
            <input
              autoFocus
              value={newName}
              required
              maxLength={200}
              onChange={(e) => setNewName(e.target.value)}
            />
          </label>
        )}
        {!!missing.length && <p className="warn">缺少{missing.join('、')}，将保留可用内容并标记缺失。</p>}
        <p className="storage-notice">
          {'capture' in source
            ? '保留原始请求和响应，包括可用的文件和凭据。'
            : '保存请求和使用说明，不会发送请求或增加历史。'}
          {db === 'local' ? '本机数据库不额外加密。' : '目标库的其他使用者可能看到这些内容。'}
        </p>
        {error && <p className="error">{error}</p>}
        <div className="dialog-buttons">
          <button type="button" disabled={busy} onClick={() => (adding ? add(false) : close())}>
            取消
          </button>
          <button className="primary" disabled={!folders || busy || (adding ? !newName.trim() : !name.trim())}>
            {adding ? '创建收藏夹' : '保存'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

const defaults: Options = {
  kind: 'mysql',
  name: '',
  host: '',
  port: 3306,
  database: '',
  username: '',
  tls: true,
}

function ConnectionForm({
  current,
  back,
  saved,
  action,
}: {
  current?: Profile
  back: () => void
  saved: (id: string) => void
  action: ReturnType<typeof useAction>
}) {
  const [opts, update] = useState<Options>(current ?? defaults)
  const [secret, setSecret] = useState('')
  const [status, setStatus] = useState('')
  const { busy, run, error, setError } = action
  const check = (test: boolean) =>
    run(async () => {
      setStatus('')
      const result = await library.configure(opts, secret, test, current?.id)
      if (test) setStatus(result)
      else saved(result)
    })
  const patch = (change: Partial<Options>) => {
    setStatus('')
    setError('')
    update({ ...opts, ...change })
  }
  return (
    <form
      className="library-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        void check(false)
      }}
    >
      <button type="button" className="link" onClick={back} disabled={busy}>
        <ChevronLeft />
        全部连接
      </button>
      <fieldset className="connection-fields" disabled={busy}>
        <label>
          数据库类型
          <select
            aria-label="数据库类型"
            value={opts.kind}
            disabled={!!current}
            onChange={(e) => {
              const kind = e.target.value as Options['kind']
              patch({ kind, port: kind === 'mysql' ? 3306 : 5432 })
            }}
          >
            <option value="mysql">MySQL</option>
            <option value="postgres">PostgreSQL</option>
          </select>
        </label>
        <label>
          连接名称
          <input
            required
            placeholder="如 测试环境"
            maxLength={80}
            value={opts.name}
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <label>
          主机
          <input
            required
            placeholder="主机名或 IP"
            value={opts.host}
            onChange={(e) => patch({ host: e.target.value.trim() })}
          />
        </label>
        <label>
          端口
          <input
            required
            type="number"
            min="1"
            max="65535"
            value={opts.port || ''}
            onChange={(e) => patch({ port: Number(e.target.value) })}
          />
        </label>
        <label>
          数据库名
          <input required value={opts.database} onChange={(e) => patch({ database: e.target.value })} />
        </label>
        <label>
          用户名
          <input required value={opts.username} onChange={(e) => patch({ username: e.target.value })} />
        </label>
        <label className="span-all">
          连接密码
          <input
            type="password"
            autoComplete="new-password"
            required={!!current?.protected}
            value={secret}
            placeholder={!hasKeychain ? '密码仅用于测试连接，当前系统不支持保存' : current?.protected ? '请重新输入此连接的密码' : '密码保存在 macOS 钥匙串中'}
            onChange={(e) => {
              setSecret(e.target.value)
              setStatus('')
              setError('')
            }}
          />
        </label>
        <label className="span-all check-line">
          <input type="checkbox" checked={opts.tls} onChange={(e) => patch({ tls: e.target.checked })} />
          使用 TLS，验证服务器证书和主机名
        </label>
      </fieldset>
      {!opts.tls && <p className="warn">关闭 TLS 后，连接可能以明文传输敏感数据。仅用于受信任的网络。</p>}
      <p className="storage-notice">
        测试连接只检查可用性。保存时会在指定库中初始化 flowlens_ 开头的表，不会迁移已有请求。
      </p>
      {error && <p className="error">{error}</p>}
      {status && (
        <p className="status" role="status">
          {status}
        </p>
      )}
      <div className="dialog-buttons">
        <button type="button" disabled={busy} onClick={() => check(true)}>
          测试连接
        </button>
        <button className="primary" disabled={busy || (!hasKeychain && !!secret)}>
          保存并使用
        </button>
      </div>
    </form>
  )
}

export function StorageSettings({
  db,
  catalog,
  profiles,
  changed,
  switchDb,
  locked,
  dirty,
}: {
  switchDb: (db: string) => void
  locked: boolean
  dirty: boolean
  db: string
  catalog?: Catalog
  profiles: Profiles
  changed: (db: string, message: string) => void
}) {
  const [page, setPage] = useState<'main' | 'prune' | 'connect' | 'forget'>('main')
  const [selected, select] = useState<Profile>()
  const [edited, setMax] = useState<string>()
  const max = edited ?? String(catalog?.limit ?? 100)
  const action = useAction()
  const { error, busy, run, setError } = action
  const limit = Number(max)
  const affected = catalog?.items.filter((it) => it.count > limit) ?? []
  const total = affected.reduce((n, it) => n + it.count - limit, 0)
  const submit = () =>
    run(async () => {
      if (total && page !== 'prune') return setPage('prune')
      if (!catalog) return
      await library.limit(db, limit, total, catalog.revision)
      back()
      setMax(undefined)
      changed(db, '已将每条请求的历史上限设为 ' + limit + ' 条')
    })
  const back = () => {
    setPage('main')
    setError('')
  }
  const title =
    page === 'connect'
      ? selected
        ? '编辑连接'
        : '添加数据库'
      : page === 'prune'
        ? '确认清理发送历史'
        : page === 'forget'
          ? '移除数据库连接'
          : '数据库与历史'
  return (
    <section className="settings storage-settings" aria-label="数据库与历史">
      {page !== 'main' && (
        <Modal title={title} close={back} busy={busy}>
          {page === 'connect' ? (
            <ConnectionForm
              action={action}
              current={selected}
              back={back}
              saved={(id) => {
                back()
                changed(id, '已保存数据库连接')
              }}
            />
          ) : page === 'prune' ? (
            <>
              <p>
                将 {dbName(db, profiles)} 的每条请求上限设为 {limit} 条。{affected.length} 条请求将永久删除共{' '}
                {total} 条最早的发送记录。
              </p>
              <ul className="prune-list">
                {affected.map((it) => (
                  <li key={it.id}>
                    {it.name} · 删除 {it.count - limit} 条
                  </li>
                ))}
              </ul>
              {error && <p className="error">{error}</p>}
              <div className="dialog-buttons">
                <button onClick={back} disabled={busy}>
                  取消
                </button>
                <button className="danger" disabled={busy} onClick={submit}>
                  确认清理 {total} 条
                </button>
              </div>
            </>
          ) : page === 'forget' && selected ? (
            <>
              <p>
                从本机移除「{selected.name}」的连接和已保存密码。该数据库中的运维请求、说明和发送历史会保留。
              </p>
              {error && <p className="error">{error}</p>}
              <div className="dialog-buttons">
                <button onClick={back} disabled={busy}>
                  取消
                </button>
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await library.forget(selected.id)
                      back()
                      changed(db === selected.id ? 'local' : db, '已移除连接')
                    })
                  }
                >
                  确认移除
                </button>
              </div>
            </>
          ) : null}
        </Modal>
      )}
      <div className="library-form">
        <div className="between">
          <h3>发送历史</h3>
          <DbPicker
            label="设置当前数据库"
            profiles={profiles}
            db={db}
            pick={switchDb}
            disabled={locked || busy}
          />
        </div>
        {catalog ? (
          <>
            <div className="actions limit-row">
              <label>
                每条请求保留最近
                <input
                  type="number"
                  aria-label="历史保留数量"
                  min="1"
                  step="1"
                  value={max}
                  onChange={(e) => setMax(e.target.value)}
                />
                条
              </label>
              <button
                disabled={
                  busy || locked || !Number.isSafeInteger(limit) || limit < 1 || limit === catalog.limit
                }
                onClick={submit}
              >
                应用上限
              </button>
            </div>
            <small>新数据库默认保留 100 条。超过上限时，会在清理旧记录前请你确认。</small>
          </>
        ) : (
          <p className="muted">数据库连接可用后可调整上限。</p>
        )}
        {error && page === 'main' && <p className="error">{error}</p>}
        <div className="between library-section">
          <h3>数据库连接</h3>
          <button
            className="small"
            disabled={busy || locked}
            onClick={() => {
              select(undefined)
              setPage('connect')
            }}
          >
            <Plus />
            添加数据库
          </button>
        </div>
        <div className="connection-list">
          <div>
            <Database />
            <span>
              本机 SQLite<small>仅保存在本机，离线可用</small>
            </span>
            {db === 'local' && <small>当前</small>}
          </div>
          {profiles.connections.map((p) => (
            <div key={p.id}>
              <Server />
              <span className="ellipsis">
                {p.name}
                <small className="ellipsis" title={p.host}>
                  {p.kind === 'mysql' ? 'MySQL' : 'PostgreSQL'} · {p.host}:{p.port} / {p.database}
                </small>
                {!!profiles.pending[p.id] && <small className="warn">{profiles.pending[p.id]} 条待补存</small>}
              </span>
              {db === p.id && <small>当前</small>}
              <button
                className="link"
                disabled={busy || locked}
                onClick={() => {
                  select(p)
                  setPage('connect')
                }}
              >
                编辑
              </button>
              <button
                className="link"
                disabled={busy || locked || (dirty && db === p.id) || !!profiles.pending[p.id]}
                title={dirty && db === p.id ? '请先保存当前请求的修改' : undefined}
                onClick={() => {
                  select(p)
                  setError('')
                  setPage('forget')
                }}
              >
                移除
              </button>
            </div>
          ))}
        </div>
        <p className="storage-notice">
          <AlertTriangle />
          各数据库独立保存。运维请求和断线暂存可能包含 Cookie、令牌及上传文件。本机库不额外加密。
          {hasKeychain && '数据库密码单独保存在 macOS 钥匙串。'}
        </p>
      </div>
    </section>
  )
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / 1024 / 1024).toFixed(2) + ' MiB'
}

export function CopyDialog({
  db,
  profiles,
  source,
  close,
  done,
}: DialogProps & {
  db: string
  profiles: Profiles
  source: CopySource
  done: (target: string) => void
}) {
  const [target, pick] = useState(db)
  const [parent, choose] = useState('')
  const [folders, setFolders] = useState<Folder[]>()
  const [all, include] = useState(false)
  const [draftOnly, useDraft] = useState(false)
  const [revision, setRevision] = useState(0)
  const [refresh, reload] = useState(0)
  const { busy, run, error, setError } = useAction()
  const spec = useMemo(
    () => ({
      id: source.id,
      folder: source.folder,
      run: source.run ?? (draftOnly ? undefined : source.latest?.id),
      target,
      parent,
      all,
      operation: crypto.randomUUID(),
    }),
    [source, target, parent, all, draftOnly],
  )
  const [preview, setPreview] = useState<{ estimate: Estimate; operation: string }>()
  const plan = preview?.operation === spec.operation ? preview.estimate : undefined
  useEffect(() => {
    let ignore = false
    setFolders(undefined)
    setPreview(undefined)
    setError('')
    library
      .catalog(target)
      .then((c) => {
        if (!ignore) {
          setFolders(c.folders)
          setRevision(c.revision)
        }
      })
      .catch((e) => {
        if (!ignore) setError(String(e))
      })
    return () => {
      ignore = true
    }
  }, [target, refresh, setError])
  useEffect(() => {
    let ignore = false
    if (!folders) return
    setError('')
    library
      .estimate(db, spec)
      .then(({ estimate }) => {
        if (!ignore) setPreview({ estimate, operation: spec.operation })
      })
      .catch((e) => {
        if (!ignore) setError(String(e))
      })
    return () => {
      ignore = true
    }
  }, [db, folders, spec, setError])
  const copy = () =>
    run(async () => {
      if (!plan) return
      await library.copy(db, spec, plan)
      done(target)
    })
  return (
    <Modal title={source.folder ? '复制收藏夹' : '复制请求'} close={close} busy={busy}>
      <div className="library-form">
        <div className="ellipsis" title={source.name}>
          来源　{dbName(db, profiles)} / {source.name}
        </div>
        <label>
          目标数据库
          <DbPicker
            profiles={profiles}
            db={target}
            pick={(next) => {
              pick(next)
              choose('')
            }}
            label="目标数据库"
            disabled={busy}
          />
        </label>
        <label>
          目标收藏夹
          <FolderPicker
            id={parent}
            pick={choose}
            folders={folders ?? []}
            disabled={busy || !folders}
            label={source.folder ? '上级收藏夹' : '目标收藏夹'}
          />
        </label>
        {source.latest ? (
          <label>
            复制内容
            <select
              value={draftOnly ? 'draft' : 'latest'}
              disabled={busy}
              onChange={(e) => useDraft(e.target.value === 'draft')}
            >
              <option value="latest">
                最近一次请求和响应 · {new Date(source.latest.at).toLocaleString('zh-CN')}
              </option>
              <option value="draft">当前已保存草稿 · 不带发送历史</option>
            </select>
          </label>
        ) : source.folder ? (
          <label className="check-line">
            <input type="checkbox" checked={all} disabled={busy} onChange={(e) => include(e.target.checked)} />
            包含全部历史
          </label>
        ) : (
          <small>
            {source.run ? '仅复制选中的这次请求和响应。' : '仅复制已保存的草稿，副本没有发送历史。'}
          </small>
        )}
        {source.folder && !all && <small>保留子目录和当前草稿，每条请求只复制最近一次发送记录。</small>}
        {plan ? (
          <>
            <div className="copy-stats">
              {source.folder && <span>{plan.folders} 个收藏夹</span>}
              <span>{plan.items} 条请求</span>
              <span>{plan.records} 条历史</span>
              <span>正文约 {formatBytes(plan.bytes)}</span>
            </div>
            {plan.missing > 0 && (
              <small className="warn">含 {plan.missing} 条内容不完整的请求，副本会保留缺失标记。</small>
            )}
            {plan.skipped > 0 && (
              <div className="copy-limit">
                <p className="warn">
                  目标库每条只保留 {plan.limit} 次，按上限复制将跳过 {plan.skipped} 条较早的历史。源库不受影响。
                </p>
                <button
                  className="small"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await library.limit(target, plan.largest, 0, revision)
                      reload((n) => n + 1)
                    })
                  }
                >
                  将目标库上限提高到 {plan.largest} 条
                </button>
              </div>
            )}
          </>
        ) : (
          !error && <p className="muted">正在统计复制内容…</p>
        )}
        <p className="storage-notice">
          使用说明会随请求复制，副本独立保存。内容可能包含凭据、响应和上传文件。请确认目标库的访问权限。
        </p>
        {error && <p className="error">{error}</p>}
        <div className="dialog-buttons">
          {error && (
            <button disabled={busy} onClick={() => reload((n) => n + 1)}>
              重新预览
            </button>
          )}
          <button disabled={busy} onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy || !plan || !folders} onClick={copy}>
            {busy ? '处理中…' : plan?.skipped ? '按上限复制最近记录' : '确认复制'}
          </button>
        </div>
      </div>
    </Modal>
  )
}
