import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, FolderOpen, LockKeyhole, RefreshCw, Share2, Terminal } from 'lucide-react'
import { api, browsers, hasKeychain, type CaptureMode, type Certificate, type Grant, type Session } from './model'
import { CopyButton, JsonPreview } from './Shared'
import { parseJsonView } from './json'

const windows = navigator.platform.startsWith('Win')
const quote = (v: string) => "'" + v.replaceAll("'", windows ? "''" : "'\\''") + "'"

export function Sharing({
  sessions,
  share,
  refresh,
}: {
  sessions: Session[]
  share: Grant | null
  refresh: () => Promise<void>
}) {
  const [selected, choose] = useState('')
  const [bodies, allow] = useState(false)
  const [error, fail] = useState('')
  const [working, setWorking] = useState(false)
  const active = sessions.filter((s) => s.phase === 'connected')
  const id = share?.sessionId ?? active.find((s) => s.id === selected)?.id ?? active[0]?.id
  useEffect(() => {
    allow(false)
  }, [id])
  const command =
    share && 'codex mcp add flowlens -- ' + quote(share.executable) + ' --mcp ' + quote(share.socket)
  const configText =
    share &&
    JSON.stringify({
      mcpServers: { flowlens: { command: share.executable, args: ['--mcp', share.socket] } },
    })
  const config = useMemo(() => parseJsonView(configText), [configText])
  const apply = async () => {
    setWorking(true)
    try {
      await api.share(share ? null : id, bodies)
      allow(false)
      fail('')
      await refresh()
    } catch (err) {
      fail(String(err))
    } finally {
      setWorking(false)
    }
  }
  return (
    <section className="settings">
      <h3>MCP 共享</h3>
      <p>允许本机 MCP 客户端只读查询一个浏览器会话。共享包含该会话的已有记录和后续请求。</p>
      <div className="setting">
        <h3>会话（浏览器）</h3>
        <div className="session-select">
          {active
            .filter((s) => s.id === id)
            .map((s) => (
              <img key={s.id} src={browsers[s.browser].icon} alt="" />
            ))}
          <select
            aria-label="共享会话"
            value={id ?? ''}
            disabled={!!share || !active.length}
            onChange={(e) => {
              choose(e.target.value)
              allow(false)
            }}
          >
            {!active.length && <option value="">请先从左侧启动调试浏览器</option>}
            {active.map((s) => (
              <option key={s.id} value={s.id}>
                {browsers[s.browser].name} · 127.0.0.1:{s.port}
              </option>
            ))}
          </select>
          <ChevronDown aria-hidden="true" />
        </div>
      </div>
      <div className="setting">
        <h3>访问权限</h3>
        <div className="permission">
          <LockKeyhole />
          请求列表和详情（只读）
        </div>
        <label>
          <input
            type="checkbox"
            checked={share?.bodies ?? bodies}
            disabled={!!share || !id}
            onChange={(e) => allow(e.target.checked)}
          />
          允许读取正文（请求与响应体）
        </label>
        <p className="muted">
          默认隐藏查询值和敏感头。路径和正文可能包含隐私信息，授权内容可能进入外部模型上下文。MCP
          无法发送或重放请求。
        </p>
        {error && <p className="error">{error}</p>}
        <button
          disabled={working || (!share && !id)}
          className={share ? 'danger wide' : 'primary wide'}
          onClick={apply}
        >
          <Share2 />
          {share ? '停止共享' : '开启共享'}
        </button>
      </div>
      {share && command && config && (
        <div className="setting">
          <h3>连接命令</h3>
          <div className="command">
            <div className="between">
              <b>
                <Terminal />
                Codex{windows && ' · PowerShell'}
              </b>
              <CopyButton text={command} label />
            </div>
            <pre>{command}</pre>
          </div>
          <details>
            <summary>其他客户端的 JSON 配置</summary>
            <JsonPreview key={configText} tree={config} />
          </details>
          <p>停止共享或结束调试会使本次连接失效。重新开启后，请复制新的命令并重新连接客户端。</p>
        </div>
      )}
    </section>
  )
}

export function Certificates({
  mode,
  change,
  hosts,
  setHosts,
  resume,
  setResume,
}: {
  resume: boolean
  setResume: (checked: boolean) => void
  mode: CaptureMode
  change: (mode: CaptureMode) => void
  hosts: string
  setHosts: (value: string) => void
}) {
  const [cert, setCert] = useState<Certificate>()
  const [error, fail] = useState('')
  const [pending, setPending] = useState(false)
  const check = async () => {
    setPending(true)
    fail('')
    try {
      const info = await api.certificate()
      setCert(info)
    } catch (err) {
      fail(String(err))
    } finally {
      setPending(false)
    }
  }
  useEffect(() => {
    if (mode === 'system') void check()
  }, [])
  useEffect(() => {
    if (mode === 'system' && cert && !cert.trusted) change('browser')
  }, [mode, cert, change])
  return (
    <section className="settings">
      <h3>抓包记录</h3>
      <label className="resume-setting">
        <input type="checkbox" checked={resume} onChange={(e) => setResume(e.target.checked)} />
        清除后自动继续捕获
      </label>
      <p>关闭后，清空抓包记录会保持原有的暂停或捕获状态。</p>
      <div className="setting">
        <h3>文件上传抓包</h3>
        <p>适用于新启动的 Chrome 和 Edge 调试窗口。已打开的窗口需停止后重开。</p>
        <div className="upload-options" role="radiogroup" aria-label="文件上传抓包">
          {(
            [
              ['browser', '普通模式'],
              ['selected', '指定域名'],
              ['all', '所有域名'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className={mode === key ? 'on' : ''}>
              <input type="radio" name="capture" checked={mode === key} onChange={() => change(key)} />
              {label}
            </label>
          ))}
        </div>
        {mode === 'selected' && (
          <>
            <textarea
              className="upload-hosts"
              aria-label="上传抓包域名"
              placeholder={'upload.example.com\napi.example.com'}
              value={hosts}
              spellCheck={false}
              onChange={(e) => setHosts(e.target.value)}
            />
            <p>每行一个完整域名，不包含子域名。域名列表只在本次运行有效。</p>
          </>
        )}
        {mode === 'browser' ? (
          <p>通过浏览器读取 HTTPS 请求和响应。上传时可能只能看到表单字段和文件名。</p>
        ) : mode === 'system' ? (
          <p>当前使用本机 CA。选择上方任一模式即可停止在新窗口中使用本机 CA。</p>
        ) : (
          <>
            {mode === 'all' && <p className="saved-scope">已记住「所有域名」，下次启动仍会生效。</p>}
            <p>
              每个调试窗口使用独立的临时证书，不改系统信任。范围内的 HTTPS 流量均由本地代理解密，直连地址除外。
            </p>
            <p>文件、表单和登录信息可能保留在本机内存中。单条请求正文上限为 8 MiB，包含文件和表单字段。</p>
          </>
        )}
      </div>
      {hasKeychain && (
        <div className="setting">
          <div className="between">
            <h3>钥匙串证书（可选）</h3>
            <button disabled={pending} onClick={check}>
              <RefreshCw />
              {cert ? '重新检查' : '检查本机 CA'}
            </button>
          </div>
          {!cert && !pending && <p>以上三种模式均无需安装证书。仅在需要使用钥匙串中的本机 CA 时检查。</p>}
          {(cert || pending) && (
            <div className="permission">
              <LockKeyhole />
              {pending ? '正在检查…' : cert?.trusted ? '已检测到本机信任' : '尚未检测到信任'}
            </div>
          )}
          {error && <p className="error">{error}</p>}
          {cert && (
            <>
              <div className="command">
                <div className="between">
                  <b>SHA-256 指纹</b>
                  <CopyButton text={cert.fingerprint} label />
                </div>
                <pre>{cert.fingerprint.match(/.{2}/g)?.join(' ')}</pre>
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={mode === 'system'}
                  disabled={!cert?.trusted || pending}
                  onChange={(e) => change(e.target.checked ? 'system' : 'browser')}
                />
                新会话改用本机 CA 解密 HTTPS
              </label>
              <p className="muted">设置仅在本次运行有效。已打开的调试窗口需要停止后重开。</p>
            </>
          )}
        </div>
      )}
      {hasKeychain && cert && (
        <div className="setting">
          <h3>管理证书</h3>
          <p className="warn">
            钥匙串信任可能影响本机其他应用，关闭窗口不会移除信任。仅在自己的测试环境中使用。
          </p>
          <ol>
            <li>定位并双击公开证书 mitmproxy-ca-cert.pem，导入登录钥匙串。不要分享同目录的私钥文件。</li>
            <li>在钥匙串访问中找到 mitmproxy，核对 SHA-256 指纹，确认后设置信任。返回这里重新检查。</li>
            <li>撤销时先停止相关会话，在钥匙串中仅移除指纹匹配的证书，再重新检查。</li>
          </ol>
          <div className="actions">
            <button disabled={!cert} onClick={() => api.showCert(false).catch((e) => fail(String(e)))}>
              <FolderOpen />
              定位公开证书
            </button>
            <button onClick={() => api.showCert(true).catch((e) => fail(String(e)))}>
              <LockKeyhole />
              打开钥匙串访问
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
