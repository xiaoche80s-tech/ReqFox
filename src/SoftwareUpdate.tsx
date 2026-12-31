import { useEffect, useEffectEvent, useState } from 'react'
import { Channel, invoke, isTauri } from '@tauri-apps/api/core'
import { Download, FolderOpen, LoaderCircle, PackageOpen, RefreshCw } from 'lucide-react'
import { Modal } from './Shared'
import appIcon from '../src-tauri/icons/mark.svg'

type Update = {
  version: string
  notes: string
  size: number
  fileName: string
  ready: boolean
}
type Status = { current: string; update: Update | null }

const mb = (bytes: number) => (bytes / 1_000_000).toFixed(1) + ' MB'

export function SoftwareUpdate({ visible }: { visible: boolean }) {
  const [status, setStatus] = useState<Status>()
  const [task, setTask] = useState<'check' | 'download' | 'open'>()
  const [prompt, setPrompt] = useState<'pending' | 'open'>()
  const [received, setReceived] = useState(0)
  const [checkError, setCheckError] = useState('')
  const [error, setError] = useState('')
  const update = status?.update
  const queuePrompt = () => setPrompt((current) => current ?? 'pending')

  const check = async (startup = false) => {
    if (task || prompt) return
    setTask('check')
    setCheckError('')
    setError('')
    let previous = update
    try {
      if (startup) {
        // A missing local installer must not prevent the online check.
        const cached = await invoke<Status>('update_status').catch(() => undefined)
        if (cached) {
          setStatus(cached)
          previous = cached.update
        }
      }
      const latest = await invoke<Status>('check_update')
      setStatus(latest)
      // Resolve the version before opening the dialog so its primary action can't change mid-click.
      if (latest.update && (startup || !previous?.ready || latest.update.version !== previous.version)) {
        queuePrompt()
      }
    } catch (err) {
      setCheckError(String(err))
      if (startup && previous?.ready) queuePrompt()
    } finally {
      setTask(undefined)
    }
  }

  const autoCheck = useEffectEvent(check)
  useEffect(() => {
    if (!isTauri()) return
    void autoCheck(true)
    const timer = window.setInterval(() => void autoCheck(), 24 * 60 * 60 * 1000)
    return () => clearInterval(timer)
  }, [])

  // Don't layer an automatic reminder over a confirmation or an editor.
  useEffect(() => {
    if (prompt !== 'pending') return
    const show = () => {
      if (!document.hidden && !document.querySelector('dialog[open]')) setPrompt('open')
    }
    show()
    const timer = window.setInterval(show, 500)
    return () => clearInterval(timer)
  }, [prompt])

  const close = () => setPrompt(undefined)
  const download = async () => {
    if (!update || task) return
    setTask('download')
    setError('')
    setReceived(0)
    try {
      const onProgress = new Channel<number>(setReceived)
      const ready = await invoke<Update>('download_update', { version: update.version, onProgress })
      setStatus({ ...status, update: ready })
    } catch (err) {
      setError(String(err))
    } finally {
      setTask(undefined)
      queuePrompt()
    }
  }
  const open = async (reveal: boolean) => {
    if (!update || task) return
    setTask('open')
    setError('')
    try {
      await invoke('open_update', { version: update.version, reveal })
      close()
    } catch (err) {
      setError(String(err))
      if (String(err).includes('重新下载')) {
        setStatus({ ...status, update: { ...update, ready: false } })
      }
    } finally {
      setTask(undefined)
    }
  }

  const modal = prompt === 'open'
  const downloading = task === 'download'
  const title = update?.ready ? '安装包已就绪' : downloading ? '正在下载更新' : '发现新版本'
  const details = update && (
    <div className="update-details">
      <p>
        <b>ReqFox {update.version}</b> · {mb(update.size)}
        <br />
        <small>{update.fileName}</small>
      </p>
      <p className="update-notes">{update.notes || '此版本未提供更新说明。'}</p>
      {downloading && (
        <div role="status">
          <progress aria-label="下载进度" max={update.size} value={received} />
          {received >= update.size ? '正在校验安装包…' : mb(received) + ' / ' + mb(update.size)}
        </div>
      )}
      {update.ready && (
        <p className="warn">
          {update.fileName.endsWith('.zip') && '打开 ZIP 后，请将解压出的 ReqFox 拖入「应用程序」替换旧版。'}
          退出 ReqFox 会清空抓包记录，请先保留需要的内容。
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className={modal ? 'dialog-buttons' : 'actions'}>
        {modal && (
          <button disabled={task === 'open'} onClick={close}>
            {downloading ? '后台下载' : update.ready ? '稍后安装' : '稍后提醒'}
          </button>
        )}
        {update.ready && (!modal || error) && (
          <button disabled={!!task} onClick={() => open(true)}>
            <FolderOpen />
            显示文件位置
          </button>
        )}
        {update.ready ? (
          <button className="primary" disabled={!!task} onClick={() => open(false)}>
            {task ? <LoaderCircle className="spinner" /> : <PackageOpen />}
            立即安装
          </button>
        ) : !downloading && (
          <button className="primary" disabled={!!task} onClick={download}>
            <Download />
            {error ? '重新下载' : '立即下载'}
          </button>
        )}
      </div>
    </div>
  )
  return (
    <>
      {visible && (
        <section className="settings" aria-label="软件更新">
          <div className="between update-header">
            <img src={appIcon} alt="" />
            <div>
              <h3>ReqFox {status?.current}</h3>
              <p role="status">
                {task === 'check' ? '正在检查更新…' : !update && !checkError && status ? '已是最新版本' : '当前版本'}
              </p>
            </div>
            <button disabled={!!task} onClick={() => check()}>
              {task === 'check' ? <LoaderCircle className="spinner" /> : <RefreshCw />}
              检查更新
            </button>
          </div>
          {checkError && (
            <p className="error" role="alert">
              {checkError}
            </p>
          )}
          {update && !modal && (
            <div className="setting">
              <h3>{title}</h3>
              {details}
            </div>
          )}
          <div className="setting">
            <h3>自动检查更新</h3>
            <p>启动时及运行期间每 24 小时检查一次 GitHub 上的正式版本。确认后才会下载适合本机的安装包。</p>
          </div>
        </section>
      )}
      {modal && update && (
        <Modal title={title} close={close} busy={task === 'open'}>
          {details}
        </Modal>
      )}
    </>
  )
}
