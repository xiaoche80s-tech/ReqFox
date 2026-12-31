import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import chrome from '@browser-logos/chrome/chrome_64x64.png'
import edge from '@browser-logos/edge/edge_64x64.png'
import { indexRequest, newestFirst, type RequestRow } from './filters'

export const hasKeychain = navigator.platform.startsWith('Mac')

export const browsers = {
  chrome: { name: 'Chrome', icon: chrome },
  edge: { name: 'Edge', icon: edge },
}
export type Browser = keyof typeof browsers
export type CaptureMode = 'browser' | 'selected' | 'all' | 'system'
export const browserKeys = Object.keys(browsers) as Browser[]
export type View = 'network' | 'library' | 'send' | 'settings'
export type Pair = [string, string]
export type Session = {
  browser: Browser
  id: string
  port: number | null
  tls: boolean
  uploadAll: boolean
  uploadHosts: string[]
  phase: 'starting' | 'connected' | 'stopping' | 'error'
  error: string | null
}
export type Certificate = { fingerprint: string; trusted: boolean }
export type Grant = {
  sessionId: string
  browser: string
  bodies: boolean
  executable: string
  socket: string
}
export type Summary = {
  id: string
  sessionId: string | null
  source: string
  parentId: string | null
  method: string
  url: string
  at: number
  status: number | null
  duration: number | null
  error: string | null
  replayable: boolean
}
export type Message = {
  version: string
  headers: Pair[]
  body: string | null
  decoded: boolean
}
export type FormField = {
  name: string
  value: string | null
  filename: string | null
  contentType: string | null
  size: number | null
}
export type Detail = Summary & {
  request: Message
  form: FormField[] | null
  response: Message | null
  requestText: string | null
  responseText: string | null
}
export type Snapshot = {
  installed: Browser[]
  sessions: Session[]
  share: Grant | null
  changes: { revision: number; reset: boolean; paused: boolean; rows: Summary[] }
}
export type Preview = { url: string; headers: Pair[]; crossOrigin: boolean; removed: string[]; bytes: number }

export const api = {
  snapshot: (since: number) => invoke<Snapshot>('snapshot', { since }),
  certificate: () => invoke<Certificate>('certificate'),
  showCert: (keychain: boolean) => invoke<void>('show_certificate', { keychain }),
  start: (browser: Browser, mode: CaptureMode, hosts: string) => {
    const uploadHosts =
      mode === 'selected'
        ? hosts
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
        : []
    if (mode === 'selected' && !uploadHosts.length) throw Error('请先在「设置 → 抓包与证书」中填写上传抓包域名')
    return invoke<string>('start_session', {
      browser,
      tls: mode === 'system',
      uploadAll: mode === 'all',
      uploadHosts,
    })
  },
  stop: (id: string) => invoke<void>('stop_session', { id }),
  record: (paused: boolean, clear = false) => invoke<void>('recording', { paused, clear }),
  share: (id: string | null, bodies: boolean) => invoke<Grant | null>('set_share', { id, bodies }),
  detail: (id: string) => invoke<Detail>('detail', { id }),
  preview: (draft: object) => invoke<Preview>('preview', { draft }),
  send: (draft: object) => invoke<string>('send_request', { draft }),
  cancel: (id: string) => invoke<void>('cancel_request', { id }),
}

export function urlParts(value: string) {
  try {
    const url = new URL(value)
    return { name: url.pathname + url.search, host: url.host, origin: url.origin }
  } catch {
    return { name: value, host: '', origin: '' }
  }
}

export function useTraffic() {
  const [state, setState] = useState<Snapshot>()
  const [rows, setRows] = useState<RequestRow[]>([])
  const [error, setError] = useState('')
  const cache = useRef(new Map<string, RequestRow>())
  const version = useRef(0)
  const pending = useRef<Promise<void> | null>(null)
  const refresh = useCallback(async () => {
    while (pending.current) await pending.current
    pending.current = api
      .snapshot(version.current)
      .then((next) => {
        const { reset, rows, revision } = next.changes
        if ((reset && cache.current.size) || rows.length) {
          if (reset) cache.current.clear()
          rows.forEach((row) => cache.current.set(row.id, indexRequest(row)))
          setRows(newestFirst(cache.current))
        }
        version.current = revision
        setState((prev) =>
          prev &&
          prev.changes.revision === revision &&
          prev.changes.paused === next.changes.paused &&
          JSON.stringify(prev.sessions) === JSON.stringify(next.sessions) &&
          prev.share?.socket === next.share?.socket
            ? prev
            : next,
        )
        setError('')
      })
      .catch((err) => setError(String(err)))
      .finally(() => {
        pending.current = null
      })
    return pending.current
  }, [])
  useEffect(() => {
    let done = false
    let timer: number
    async function poll() {
      await refresh()
      if (!done) timer = window.setTimeout(poll, document.hidden ? 1200 : 350)
    }
    void poll()
    return () => {
      done = true
      clearTimeout(timer)
    }
  }, [refresh])
  return { state, rows, error, refresh }
}
