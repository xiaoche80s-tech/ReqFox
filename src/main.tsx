import { useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Columns2,
  Database,
  Download,
  Radar,
  RotateCcw,
  Settings,
  TerminalSquare,
  LoaderCircle,
  LockKeyhole,
  Pause,
  Play,
  Plus,
  Search,
  Share2,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import {
  api,
  browserKeys,
  browsers,
  useTraffic,
  type Browser,
  type CaptureMode,
  type Detail,
  type View,
} from './model'
import { Inspector, TrafficFilters, TrafficTable } from './Inspect'
import { emptyFilters, filterRequests, type Filters } from './filters'
import { Compose, makeTab, type Tab } from './Compose'
import { Operations } from './Library'
import { Divider, resetLayout } from './Divider'
import type { Favorite } from './libraryModel'
import { Certificates, Sharing } from './Access'
import { SoftwareUpdate } from './SoftwareUpdate'
import { Modal } from './Shared'
import appIcon from '../src-tauri/icons/mark.svg'
import './style.css'
import './library.css'

const settingsPages = [
  { id: 'capture', name: '抓包与证书', icon: LockKeyhole },
  { id: 'storage', name: '数据库与历史', icon: Database },
  { id: 'share', name: 'MCP 共享', icon: Share2 },
  { id: 'layout', name: '界面布局', icon: Columns2 },
  { id: 'updates', name: '软件更新', icon: Download },
] as const
type SettingsPage = (typeof settingsPages)[number]['id']
const phases = { starting: '连接中', connected: '已连接', stopping: '结束中', error: '连接失败' }

function App() {
  const { state, rows, error, refresh } = useTraffic()
  const [view, show] = useState<View>('network')
  const [settingsPage, setSettingsPage] = useState<SettingsPage>('capture')
  const debugging = view === 'network' || view === 'send'
  const settings = view === 'settings' ? settingsPage : undefined
  const openCaptureSettings = () => {
    setSettingsPage('capture')
    show('settings')
  }
  const [favorite, collect] = useState<Favorite>()
  const [filters, setFilters] = useState(emptyFilters)
  const browserFilter = filters.browser
  const filter = (patch: Partial<Filters>) => setFilters((prev) => ({ ...prev, ...patch }))
  const [chosen, choose] = useState('')
  const [mode, setMode] = useState<CaptureMode>(() =>
    localStorage.getItem('reqfox.uploadScope') === 'all' ? 'all' : 'browser',
  )
  const [hosts, setHosts] = useState('')
  const changeMode = (next: CaptureMode) => {
    if (next === 'all') localStorage.setItem('reqfox.uploadScope', next)
    else localStorage.removeItem('reqfox.uploadScope')
    setMode(next)
  }
  const [busy, setBusy] = useState<Browser>()
  const [message, notify] = useState('')
  const [confirm, ask] = useState<{ title: string; text: string; action: string; accept: () => void }>()
  const [resume, setResume] = useState(() => localStorage.getItem('reqfox.resumeAfterClear') !== 'false')
  const [tabs, setTabs] = useState<Tab[]>([])
  const [tabKey, select] = useState('')
  const sessions = state?.sessions ?? []
  const active = sessions.filter((s) => s.phase === 'connected')
  const paused = !!state?.changes.paused
  const matching = useMemo(() => filterRequests(rows, filters), [rows, filters])
  const current =
    matching.find((r) => r.id === chosen) ?? matching.find((r) => r.method !== 'CONNECT') ?? matching[0]
  const act = async (handler: () => Promise<unknown>) => {
    notify('')
    try {
      await handler()
      await refresh()
    } catch (err) {
      notify(String(err))
    }
  }
  const start = async (browser: Browser) => {
    setBusy(browser)
    await act(async () => {
      await api.start(browser, mode, hosts)
      if (view === 'network') {
        filter({ browser: '' })
        choose('')
      }
    })
    setBusy(undefined)
  }
  const add = (detail?: Detail, editedBody?: string) => {
    const tab = makeTab(detail, editedBody)
    setTabs((prev) => [...prev, tab])
    select(tab.key)
    show('send')
  }
  const close = (key: string) => {
    const next = tabs.filter((t) => t.key !== key)
    if (!next.length) {
      setTabs([])
      show('network')
      return
    }
    if (tabKey === key) select(next.at(-1)!.key)
    setTabs(next)
  }
  const locate = (id: string) => {
    if (!rows.some((r) => r.id === id)) {
      notify('原记录已清除')
      return
    }
    setFilters(emptyFilters)
    choose(id)
    show('network')
  }
  const launch = (key: Browser) => {
    const { name, icon } = browsers[key]
    const installed = state?.installed.includes(key)
    return (
      <button
        key={key}
        disabled={!installed || !!busy || sessions.some((s) => s.browser === key && s.phase !== 'error')}
        onClick={() => start(key)}
      >
        <img src={icon} alt="" />
        {!installed ? name + ' 未安装' : '启动 ' + name}
      </button>
    )
  }
  return (
    <div className="app-shell" data-split>
      <aside>
        <div className="brand">
          <img src={appIcon} alt="" />
          ReqFox
        </div>
        <nav aria-label="主导航">
          <button
            aria-label="网络调试"
            className={debugging ? 'on' : ''}
            aria-current={debugging ? 'page' : undefined}
            onClick={() => show('network')}
          >
            <Radar />
            网络调试
          </button>
          <button
            aria-label="运维请求"
            className={view === 'library' ? 'on' : ''}
            aria-current={view === 'library' ? 'page' : undefined}
            onClick={() => show('library')}
          >
            <TerminalSquare />
            运维请求
          </button>
          <button
            aria-label="设置"
            className={settings ? 'on' : ''}
            aria-current={settings ? 'page' : undefined}
            onClick={() => show('settings')}
          >
            <Settings />
            设置
            {state?.share && <i className="dot" title="MCP 正在共享" />}
          </button>
        </nav>
        <div className="browser-list">
          <h4>调试浏览器</h4>
          {browserKeys.map((key) => {
            const s = sessions.find((x) => x.browser === key)
            const installed = state?.installed.includes(key)
            const loading = busy === key || s?.phase === 'starting' || s?.phase === 'stopping'
            const connected = s?.phase === 'connected'
            const { name, icon } = browsers[key]
            return (
              <div
                key={key}
                className={'browser' + (browserFilter === key && view === 'network' ? ' selected' : '')}
              >
                <button
                  className="flat browser-label"
                  title={s ? '仅查看 ' + name + ' 的请求' : '启动 ' + name}
                  disabled={!installed || loading}
                  onClick={() => {
                    if (!s || s.phase === 'error') {
                      void start(key)
                      return
                    }
                    show('network')
                    filter({ browser: browserFilter === key ? '' : key })
                    choose('')
                  }}
                >
                  <img src={icon} alt="" />
                  <span>
                    {name}
                    <small>
                      <i className={'dot ' + (connected ? '' : 'idle')} />
                      {!state
                        ? '检查中'
                        : !installed
                          ? '未安装'
                          : s
                            ? phases[s.phase]
                            : busy === key
                              ? '连接中'
                              : '未启动'}
                    </small>
                  </span>
                </button>
                <button
                  className="small start"
                  aria-label={(connected ? '停止 ' : '启动 ') + name}
                  title={connected ? '停止调试' : '启动独立调试窗口'}
                  disabled={!installed || !!busy || loading}
                  onClick={() =>
                    connected && s
                      ? ask({
                          title: '停止 ' + name + ' 调试？',
                          text: '将关闭本工具启动的窗口，清除临时登录状态并撤销关联共享。已捕获的记录将保留。',
                          action: '停止调试',
                          accept: () => void act(() => api.stop(s.id)),
                        })
                      : start(key)
                  }
                >
                  {loading ? (
                    <LoaderCircle className="spinner" />
                  ) : connected ? (
                    <Square fill="currentColor" size={12} />
                  ) : (
                    <Plus />
                  )}
                </button>
              </div>
            )
          })}
        </div>
      </aside>
      <Divider panel="sidebar" />
      <main>
        {debugging && (
          <header className="debug-header">
            <h1>网络调试</h1>
            <div className="mode-tabs" role="group" aria-label="网络调试模式">
              <button aria-pressed={view === 'network'} aria-label="抓包记录" onClick={() => show('network')}>
                抓包记录<span>{matching.length}</span>
              </button>
              <button
                aria-pressed={view === 'send'}
                aria-label="请求重发"
                onClick={() => (tabs.length ? show('send') : add())}
              >
                请求重发{!!tabs.length && <span>{tabs.length}</span>}
              </button>
            </div>
            {view === 'network' && (
              <>
                <label className="search">
                  <Search />
                  <input
                    type="search"
                    aria-label="筛选请求"
                    placeholder="筛选 URL、方法或状态码"
                    value={filters.search}
                    onChange={(e) => filter({ search: e.target.value })}
                  />
                </label>
                <button
                  className="icon"
                  disabled={!state}
                  aria-label={paused ? '继续记录' : '暂停记录'}
                  title={paused ? '继续记录' : '暂停记录'}
                  onClick={() => act(() => api.record(!paused))}
                >
                  {paused ? <Play /> : <Pause />}
                </button>
                <button
                  className="icon"
                  title="清空记录"
                  aria-label="清空记录"
                  disabled={!rows.length}
                  onClick={() =>
                    ask({
                      title: '清空全部记录？',
                      text: '发送草稿会保留。清除原记录后，与其关联的草稿将无法重发。',
                      action: '清空记录',
                      accept: () =>
                        void act(async () => {
                          await api.record(resume ? false : paused, true)
                          choose('')
                        }),
                    })
                  }
                >
                  <Trash2 />
                </button>
              </>
            )}
            <button className="primary add-request" aria-label="新建请求" onClick={() => add()}>
              <Plus />
              新建请求
            </button>
          </header>
        )}
        {settings && (
          <>
            <header>
              <h1>设置</h1>
            </header>
            <div className="tabs settings-nav" role="group" aria-label="设置分类">
              {settingsPages.map(({ id, name, icon: Icon }) => (
                <button
                  key={id}
                  className={settings === id ? 'on' : ''}
                  aria-pressed={settings === id}
                  onClick={() => setSettingsPage(id)}
                >
                  <Icon />
                  {name}
                  {id === 'share' && state?.share && <i className="dot" />}
                </button>
              ))}
            </div>
          </>
        )}
        {(error || message) && (
          <div className="banner">
            {error ? '无法连接本地桌面进程，请在 ReqFox 应用中打开。' : message}
            {!error && (
              <button className="icon flat" onClick={() => notify('')}>
                <X />
              </button>
            )}
          </div>
        )}
        {sessions
          .filter((s) => s.error)
          .map((s) => (
            <div className="banner" key={s.id}>
              {browsers[s.browser].name} · {s.error}
              <button className="icon flat" onClick={() => act(() => api.stop(s.id))}>
                <X />
              </button>
            </div>
          ))}
        <Operations
          storage={settings === 'storage'}
          visible={view === 'library'}
          favorite={favorite}
          closeFavorite={() => collect(undefined)}
          openCert={openCaptureSettings}
        />
        {view === 'network' && <TrafficFilters rows={rows} filters={filters} filter={filter} />}
        {view === 'network' &&
          (rows.length ? (
            <div className="inspect-split" data-split>
              <TrafficTable
                rows={matching}
                current={current?.id}
                chosen={chosen}
                choose={choose}
                filters={filters}
              />
              <Divider panel="traffic" />
              {current && (
                <Inspector
                  key={current.id}
                  row={current}
                  pin={() => choose(current.id)}
                  replay={add}
                  favorite={(capture) => collect({ capture })}
                  parent={locate}
                  openCert={openCaptureSettings}
                />
              )}
            </div>
          ) : (
            <div className="empty">
              <img className="empty-logo" src={appIcon} alt="" />
              <h2>
                {paused
                  ? '已暂停记录'
                  : active.length
                    ? '等待浏览器请求'
                    : busy || sessions.some((s) => s.phase === 'starting')
                      ? '正在连接调试窗口…'
                      : '启动独立调试窗口'}
              </h2>
              <p>
                {paused
                  ? '请求仍正常转发，恢复记录后会显示新请求。'
                  : active.length
                    ? '在调试窗口访问网址，请求会显示在这里。'
                    : '仅记录调试窗口的流量，不影响日常浏览器。'}
              </p>
              <div className="actions">
                {paused ? (
                  <button className="primary" onClick={() => act(() => api.record(false))}>
                    继续记录
                  </button>
                ) : (
                  !active.length && browserKeys.map(launch)
                )}
              </div>
              {!active.length && (
                <button className="link" onClick={openCaptureSettings}>
                  <LockKeyhole size={14} />
                  {mode === 'all'
                    ? '文件上传抓包 · 所有域名'
                    : mode === 'selected'
                      ? '文件上传抓包 · 指定域名'
                      : mode === 'system'
                        ? '使用本机 CA 解密 HTTPS'
                        : '浏览器明细 · 设置文件上传抓包'}
                </button>
              )}
            </div>
          ))}
        {view === 'send' && (
          <Compose
            favorite={collect}
            tabs={tabs}
            active={tabKey}
            select={select}
            add={add}
            close={close}
            rows={rows}
            update={(id, v) => setTabs((prev) => prev.map((t) => (t.key === id ? { ...t, ...v } : t)))}
            locate={locate}
            openCert={openCaptureSettings}
          />
        )}
        {settings === 'share' && <Sharing sessions={sessions} share={state?.share ?? null} refresh={refresh} />}
        {settings === 'capture' && (
          <Certificates
            mode={mode}
            change={changeMode}
            hosts={hosts}
            setHosts={setHosts}
            resume={resume}
            setResume={(checked) => {
              localStorage.setItem('reqfox.resumeAfterClear', String(checked))
              setResume(checked)
            }}
          />
        )}
        {settings === 'layout' && <LayoutSettings />}
        <SoftwareUpdate visible={settings === 'updates'} />
      </main>
      <footer>
        <span>
          <i className={'dot ' + (!paused && active.length ? '' : 'idle')} />
          {paused ? '已暂停记录' : active.length ? '正在捕获请求' : '未启动调试'}
        </span>
        {active.map((s) => (
          <span key={s.id} title={s.uploadAll ? '文件上传抓包 · 所有域名' : s.uploadHosts?.join('、')}>
            {browsers[s.browser].name} · 127.0.0.1:{s.port} ·{' '}
            {s.uploadAll
              ? '全域抓包'
              : s.uploadHosts?.length
                ? '指定域名抓包'
                : s.tls
                  ? '代理解密'
                  : '浏览器明细'}
          </span>
        ))}
        <span>
          {rows.length} 条请求（{rows.filter((r) => r.error || Number(r.status) >= 400).length} 失败）
        </span>
        {state?.share && (
          <button
            className="link shared-state"
            onClick={() => {
              setSettingsPage('share')
              show('settings')
            }}
          >
            <Share2 />
            MCP 正在共享
          </button>
        )}
      </footer>
      {confirm && (
        <Modal title={confirm.title} close={() => ask(undefined)}>
          <p>{confirm.text}</p>
          <div className="dialog-buttons">
            <button onClick={() => ask(undefined)}>取消</button>
            <button
              className="danger"
              onClick={() => {
                ask(undefined)
                confirm.accept()
              }}
            >
              {confirm.action}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function LayoutSettings() {
  const [reset, setReset] = useState(false)
  return (
    <section className="settings">
      <h3>分栏与表格列宽</h3>
      <p>拖动竖向分隔线调整宽度，ReqFox 会在本机记住各个页面的布局。双击分隔线可还原该处的默认比例。</p>
      <div className="setting">
        <h3>键盘调整</h3>
        <p>用 Tab 选中分隔线，再按 ← 或 → 调整。按住 Shift 可以加快调整，按 Enter 恢复默认宽度。</p>
      </div>
      <div className="setting">
        <h3>恢复布局</h3>
        <p>还原导航栏、工作区分栏和表格列宽。抓包设置、数据库和已保存的运维请求都会保留。</p>
        <div className="actions">
          <button
            onClick={() => {
              resetLayout()
              setReset(true)
            }}
          >
            <RotateCcw />
            恢复默认布局
          </button>
          {reset && (
            <span role="status" className="status">
              已还原
            </span>
          )}
        </div>
      </div>
    </section>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
