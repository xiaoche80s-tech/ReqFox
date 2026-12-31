import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  BookOpen,
  TerminalSquare,
  Check,
  ChevronDown,
  Copy,
  Database,
  FolderPlus,
  History,
  LoaderCircle,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
} from 'lucide-react'
import { Editor, makeTab, type Tab } from './Compose'
import { Inspector } from './Inspect'
import { Divider } from './Divider'
import { LibraryTree, type TreeAction } from './LibraryTree'
import {
  Confirm,
  CopyDialog,
  DbPicker,
  FavoriteDialog,
  FolderDialog,
  FolderPicker,
  StorageSettings,
  UsageInput,
} from './LibraryDialogs'
import {
  dbName,
  library,
  missingParts,
  requestData,
  type Catalog,
  type CopySource,
  type Entry,
  type Favorite,
  type Folder,
  type Item,
  type Key,
  type Profiles,
} from './libraryModel'
import type { Detail, Summary } from './model'

type Session = {
  key: Key
  tab: Tab
  history: Summary[]
  run: string
  dirty: boolean
  result?: Detail
  warning?: string
}
type Question = { title: string; text: string; action: string; accept: () => Promise<void> }
const empty: Catalog = { folders: [], items: [], limit: 100, revision: 0 }

function fromEntry(key: Key, entry: Entry, run = ''): Session {
  const tab = makeTab(entry.draft)
  if (tab.original) tab.original.url = entry.origin
  return { key: { ...key, revision: entry.draft.id }, tab, history: entry.history, run, dirty: false }
}

function stamp(r: Summary & { missing?: string[] }) {
  const date = new Date(r.at).toLocaleString('zh-CN', { hour12: false })
  return (
    date +
    ' · ' +
    r.method +
    ' · ' +
    (r.status ?? (r.error ? '失败' : '结果未知')) +
    (r.missing?.length ? ' · 缺少' + r.missing.join('、') : '')
  )
}

function HistoryDetail({
  db,
  item,
  run,
  result,
  load,
  openCert,
}: {
  db: string
  item: string
  run: string
  result?: Detail
  load: (d: Detail, body?: string) => void
  openCert: () => void
}) {
  const [data, set] = useState<Detail>()
  const [error, fail] = useState('')
  useEffect(() => {
    if (result?.id === run) return
    let ignore = false
    library
      .history(db, item, run)
      .then((d) => {
        if (!ignore) set(d)
      })
      .catch((e) => {
        if (!ignore) fail(String(e))
      })
    return () => {
      ignore = true
    }
  }, [db, item, run, result])
  const d = result?.id === run ? result : data
  if (!d) return <p className="muted no-results">{error || '正在读取历史…'}</p>
  const missing = missingParts(d)
  return (
    <>
      {d.duration === null ? (
        <p className="history-warning">结果未知，可能仍在发送或等待补存。请检查服务端状态，避免重复发送。</p>
      ) : (
        !!missing.length && (
          <p className="history-warning">本次记录缺少{missing.join('、')}，已保留其余内容。</p>
        )
      )}
      <Inspector row={d} stored={d} replay={load} parent={() => {}} openCert={openCert} />
    </>
  )
}

export function Operations({
  visible,
  storage,
  favorite,
  closeFavorite,
  openCert,
}: {
  visible: boolean
  storage: boolean
  favorite?: Favorite
  closeFavorite: () => void
  openCert: () => void
}) {
  const [db, setDb] = useState('local')
  const [profiles, setProfiles] = useState<Profiles>({ connections: [], pending: {} })
  const [catalog, setCatalog] = useState<Catalog>()
  const [session, setSession] = useState<Session>()
  const [message, notify] = useState('')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [question, ask] = useState<Question>()
  const [folder, editFolder] = useState<Folder>()
  const [copy, setCopy] = useState<CopySource>()
  const active = visible || storage
  const lock = useRef(false)
  const seq = useRef(0)
  const waiting = Object.values(profiles.pending).reduce((a, b) => a + b, 0)
  const disabled = busy || !!session?.tab.running || editing
  const current = session?.key
  const run = session?.run
  const canSave = !!session && !run && !disabled && !!current?.name.trim() && !!session.tab.url.trim()
  const prune = session && catalog ? Math.max(0, session.history.length + 1 - catalog.limit) : 0

  const refresh = async (target = db) => {
    const n = ++seq.current
    fail('')
    try {
      const p = await library.profiles()
      if (n !== seq.current) return
      setProfiles(p)
      const data = await library.catalog(target)
      if (n === seq.current) setCatalog(data)
    } catch (e) {
      if (n === seq.current) fail(String(e))
    }
  }
  useEffect(() => {
    if (active && session?.warning) void reload()
    else if (active) void refresh(db)
    return () => {
      ++seq.current
    }
  }, [active, db])
  useEffect(() => {
    if (!message) return
    const timer = window.setTimeout(() => notify(''), 3300)
    return () => clearTimeout(timer)
  }, [message])
  // Keep an already edited draft in memory when the user visits another page.
  const patch = (next: Partial<Session>) => setSession((s) => s && { ...s, ...next })
  const act = async (action: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    fail('')
    try {
      await action()
    } catch (e) {
      fail(String(e))
    } finally {
      setBusy(false)
      lock.current = false
    }
  }
  const guard = (next: () => void) => {
    if (session?.dirty) {
      ask({
        title: '放弃未保存的草稿？',
        text: '当前请求有未保存的修改，离开前可以先返回运维请求保存草稿。',
        action: '放弃修改',
        accept: async () => {
          ask(undefined)
          next()
        },
      })
    } else next()
  }
  const changeDb = (target: string) => {
    if (target === db) return
    setSession(undefined)
    setCatalog(undefined)
    setDb(target)
  }
  const open = (item: Item) =>
    guard(
      () =>
        void act(async () => {
          const entry = await library.item(db, item.id)
          if (entry.draft.id !== item.revision) {
            await refresh()
            throw Error('请求有更新，列表已刷新，请重新选择')
          }
          setSession(
            fromEntry(
              { id: item.id, name: item.name, folder: item.folder, instructions: item.instructions },
              entry,
            ),
          )
        }),
    )
  const create = () =>
    guard(() => {
      setSession({
        key: { name: '', folder: '', instructions: '' },
        tab: { ...makeTab(), method: 'POST' },
        history: [],
        run: '',
        dirty: false,
      })
      fail('')
    })
  const save = () => {
    if (!session || !canSave) return
    void act(async () => {
      const { key, tab } = session
      const saved = await library.save(db, requestData(tab, key))
      const next = { ...key, ...saved, name: key.name.trim() }
      patch({ key: next, dirty: false })
      notify('草稿已保存')
      await refresh()
      const entry = await library.item(db, saved.id)
      const stored = fromEntry(next, entry)
      stored.tab.key = tab.key
      setSession(stored)
    })
  }
  useLayoutEffect(() => {
    if (!visible) return
    const shortcut = (e: KeyboardEvent) => {
      if (
        !(e.metaKey || e.ctrlKey) ||
        (e.key.toLowerCase() !== 's' && e.code !== 'KeyS') ||
        e.altKey ||
        e.shiftKey
      )
        return
      e.preventDefault()
      if (!document.querySelector('dialog[open]')) save()
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  })

  const reload = (retry = false) =>
    act(async () => {
      let recovery = ''
      if (retry) {
        try {
          await library.retry()
        } catch (err) {
          recovery = String(err)
        }
      }
      await refresh()
      if (session && current?.id && !session.tab.running) {
        const entry = await library.item(db, current.id)
        if (entry.draft.id === current.revision) {
          const selected = entry.history.find((r) => r.id === run)
          if (
            !session.result ||
            entry.history.some((r) => r.id === session.result!.id && r.duration !== null)
          ) {
            patch({ history: entry.history, run: selected?.id ?? '', warning: undefined, result: undefined })
          }
        }
      }
      if (recovery) fail(recovery)
    })
  useEffect(() => {
    if (!active || !waiting || disabled) return
    const timer = window.setInterval(async () => {
      const next = await library.profiles().catch(() => undefined)
      if (next && JSON.stringify(next.pending) !== JSON.stringify(profiles.pending)) void reload()
    }, 5000)
    return () => clearInterval(timer)
  }, [active, waiting, disabled, session, profiles])

  const send = async (operation: string) => {
    if (!session) return
    const reply = await library.send(db, requestData(session.tab, session.key), operation, prune)
    const key = { ...session.key, ...reply.saved, name: session.key.name.trim() }
    // Sending succeeded even if a subsequent read fails. Keep the returned result locally.
    const detail = reply.detail ?? undefined
    const history = detail ? [detail, ...session.history].slice(0, catalog?.limit) : session.history
    const original = session.tab.original
    patch({
      key,
      dirty: false,
      history,
      result: detail,
      warning: reply.warning,
      run: detail?.id ?? '',
      tab: { ...session.tab, original: original && { ...original, id: key.revision }, running: operation },
    })
    if (reply.warning) {
      void refresh()
      return
    }
    notify('已保存发送记录')
    await refresh()
    try {
      const entry = await library.item(db, reply.saved.id)
      setSession(fromEntry(key, entry, reply.run))
    } catch (err) {
      fail('已发送。读取最新记录失败，请刷新。' + String(err))
    }
  }
  const updateTab = (key: string, changes: Partial<Tab>) => {
    const modified = ['method', 'url', 'body', 'raw', 'headers'].some((k) => k in changes)
    setSession((s) =>
      s?.tab.key === key
        ? {
            ...s,
            tab: { ...s.tab, ...changes },
            dirty: s.dirty || modified,
          }
        : s,
    )
  }
  const remove = () => {
    if (!session || !current?.id || !current.revision) return
    const item: Item = {
      id: current.id,
      revision: current.revision,
      name: current.name,
      instructions: current.instructions,
      folder: current.folder,
      method: session.tab.method,
      url: session.tab.url,
      missing: false,
      count: session.history.length,
    }
    ask({
      title: '删除运维请求？',
      action: '删除请求',
      text: '将删除「' + item.name + '」的草稿和 ' + item.count + ' 条发送记录。其他副本不受影响。',
      accept: async () => {
        await library.remove(db, item)
        ask(undefined)
        setSession(undefined)
        await refresh()
      },
    })
  }
  const manage = (action: TreeAction, f: Folder) => {
    if (action === 'add') editFolder({ id: '', parent: f.id, name: '' })
    if (action === 'edit') editFolder(f)
    if (action === 'copy') setCopy({ id: f.id, name: f.name, folder: true })
    if (action === 'remove')
      ask({
        title: '删除空收藏夹？',
        text: '将移除「' + f.name + '」。仅可删除空收藏夹。',
        action: '删除收藏夹',
        accept: async () => {
          await library.deleteFolder(db, f.id)
          ask(undefined)
          await refresh()
        },
      })
  }
  const copyRequest = () => {
    if (!session || !current?.id) return
    setCopy({
      id: current.id,
      name: current.name,
      folder: false,
      run: run || undefined,
      latest: !run ? session.history[0] : undefined,
    })
  }
  const tab = session?.tab
  const saveFavorite = (text: string) => {
    closeFavorite()
    notify(text)
    if (visible) void refresh()
  }
  return (
    <>
      {message && (
        <div className="library-toast" role="status">
          <Check />
          {message}
        </div>
      )}
      {favorite && <FavoriteDialog source={favorite} initial={db} close={closeFavorite} saved={saveFavorite} />}
      <div className="request-library" hidden={!active}>
        {visible && (
          <header className="library-header">
            <h1>运维请求</h1>
            <span className="count">{catalog?.items.length ?? ''}</span>
            <div className="db-switch">
              <Database />
              <DbPicker
                profiles={profiles}
                db={db}
                disabled={disabled}
                pick={(id) => guard(() => changeDb(id))}
              />
              <ChevronDown />
            </div>
            <button
              className="icon"
              disabled={disabled}
              title="刷新运维请求"
              aria-label="刷新运维请求"
              onClick={() => reload()}
            >
              <RefreshCw className={busy ? 'spinner' : ''} />
            </button>
            <button
              disabled={disabled || !catalog}
              title="新建收藏夹"
              aria-label="新建收藏夹"
              onClick={() => editFolder({ id: '', parent: '', name: '' })}
            >
              <FolderPlus />
              <span>新建收藏夹</span>
            </button>
            <button className="primary" disabled={disabled || !catalog} onClick={create}>
              <Plus />
              新建请求
            </button>
          </header>
        )}
        {error && (
          <div className="banner">
            {error}
            <button className="icon flat" onClick={() => fail('')}>
              <X />
            </button>
          </div>
        )}
        {waiting > 0 && (
          <div className="library-pending">
            {waiting} 条发送结果暂存在本机，原库恢复后自动补存。
            <button className="link" disabled={disabled} onClick={() => reload(true)}>
              立即重试
            </button>
          </div>
        )}
        {storage && (
          <StorageSettings
            key={db}
            db={db}
            profiles={profiles}
            catalog={catalog}
            locked={disabled}
            dirty={!!session?.dirty}
            switchDb={(id) => guard(() => changeDb(id))}
            changed={(next, text) => {
              notify(text)
              if (next !== db) {
                void refresh()
                guard(() => changeDb(next))
              } else void reload()
            }}
          />
        )}
        <div className="library-split" data-split hidden={!visible}>
          <LibraryTree
            catalog={catalog ?? empty}
            selected={current?.id}
            disabled={disabled}
            open={open}
            act={manage}
          />
          <Divider panel="operations" />
          {session && current && tab ? (
            <section className="library-detail">
              <div className="library-title">
                <input
                  aria-label="请求名称"
                  placeholder="输入请求名称"
                  key={current.id ?? 'new'}
                  autoFocus={!current.id}
                  value={current.name}
                  maxLength={200}
                  disabled={disabled || !!run}
                  onChange={(e) => patch({ key: { ...current, name: e.target.value }, dirty: true })}
                />
                <FolderPicker
                  folders={catalog?.folders ?? []}
                  id={current.folder}
                  disabled={disabled || !!run}
                  pick={(id) => patch({ key: { ...current, folder: id }, dirty: true })}
                />
                {!run && (
                  <button title="保存草稿 ⌘S" disabled={!canSave} onClick={save}>
                    <Save />
                    保存
                  </button>
                )}
                {current.id && (
                  <>
                    <button
                      className="icon"
                      aria-label="复制请求"
                      title={session.dirty ? '请先保存草稿和使用说明' : '复制请求'}
                      disabled={disabled || session.dirty || !!session.warning}
                      onClick={copyRequest}
                    >
                      <Copy />
                    </button>
                    <button
                      className="icon"
                      disabled={disabled || !!session.warning}
                      title="删除请求"
                      aria-label="删除请求"
                      onClick={remove}
                    >
                      <Trash2 />
                    </button>
                  </>
                )}
              </div>
              <details className="usage" key={current.id ?? tab.key}>
                <summary>
                  <BookOpen />
                  使用说明
                  <span className="ellipsis">
                    {current.instructions.trim() || (run ? '尚未填写' : '添加用途、操作步骤和注意事项')}
                  </span>
                  <ChevronDown />
                </summary>
                {run ? (
                  <p>{current.instructions || '可在请求草稿中填写使用说明。'}</p>
                ) : (
                  <>
                    <UsageInput
                      value={current.instructions}
                      disabled={disabled}
                      change={(instructions) => patch({ key: { ...current, instructions }, dirty: true })}
                    />
                    <small>说明随请求保存，不会发送给目标服务器。</small>
                  </>
                )}
              </details>
              <div className="tabs library-tabs">
                <button className={!run ? 'on' : ''} disabled={disabled} onClick={() => patch({ run: '' })}>
                  请求草稿{session.dirty && <i title="尚未保存" />}
                </button>
                <button
                  className={run ? 'on' : ''}
                  disabled={disabled || !session.history.length}
                  onClick={() => patch({ run: session.history[0].id })}
                >
                  <History />
                  发送历史 ({session.history.length})
                </button>
                {run && (
                  <select
                    value={run}
                    aria-label="选择发送记录"
                    onChange={(e) => patch({ run: e.target.value })}
                  >
                    {session.history.map((r) => (
                      <option value={r.id} key={r.id}>
                        {stamp(r)}
                      </option>
                    ))}
                  </select>
                )}
                {!run && <small>{session.dirty ? '未保存' : current.id ? '已保存' : '⌘S 保存草稿'}</small>}
              </div>
              {session.warning && <p className="history-warning">{session.warning}</p>}
              {run && current.id ? (
                <HistoryDetail
                  key={run + String(session.history.find((r) => r.id === run)?.duration)}
                  db={db}
                  item={current.id}
                  run={run}
                  result={session.result}
                  openCert={openCert}
                  load={(d, body) => guard(() => patch({ tab: makeTab(d, body), run: '', dirty: true }))}
                />
              ) : (
                <fieldset className="library-editor" disabled={busy || !catalog}>
                  <Editor
                    tab={tab}
                    key={tab.key}
                    set={(changes) => updateTab(tab.key, changes)}
                    stored={{
                      prune,
                      instructions: current.instructions,
                      onEditing: setEditing,
                      send,
                      preview: () => {
                        if (!current.name.trim()) throw Error('请先填写请求名称')
                        return library.preview(db, requestData(tab, current))
                      },
                    }}
                  />
                </fieldset>
              )}
            </section>
          ) : (
            <section className="empty">
              <div className="empty-mark">
                {!catalog && !error ? <LoaderCircle className="spinner" /> : <TerminalSquare />}
              </div>
              <h2>
                {!catalog
                  ? error
                    ? '无法读取运维请求'
                    : '正在打开运维请求'
                  : catalog.items.length
                    ? '选择一条运维请求'
                    : '新建运维请求'}
              </h2>
              <p>
                {catalog
                  ? catalog.items.length
                    ? '查看使用说明，调整参数后发送，或检查历史响应。'
                    : '在这里模拟 POST 等请求，或从网络调试中保存已有请求。'
                  : error
                    ? '检查连接后刷新，或切换到本机 SQLite。'
                    : dbName(db, profiles)}
              </p>
              {catalog && !catalog.items.length && (
                <button className="primary" onClick={create} disabled={disabled}>
                  <Plus />
                  创建 POST 请求
                </button>
              )}
            </section>
          )}
        </div>
        {question && (
          <Confirm
            title={question.title}
            action={question.action}
            accept={question.accept}
            close={() => ask(undefined)}
          >
            <p>{question.text}</p>
          </Confirm>
        )}
        {folder && catalog && (
          <FolderDialog
            db={db}
            initial={folder}
            folders={catalog.folders}
            close={() => editFolder(undefined)}
            saved={() => {
              editFolder(undefined)
              void refresh()
            }}
          />
        )}
        {copy && (
          <CopyDialog
            db={db}
            source={copy}
            profiles={profiles}
            close={() => setCopy(undefined)}
            done={(dest) => {
              setCopy(undefined)
              notify('已复制到 ' + dbName(dest, profiles))
              void refresh()
            }}
          />
        )}
      </div>
    </>
  )
}
