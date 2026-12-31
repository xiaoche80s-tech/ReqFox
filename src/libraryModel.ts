import { invoke } from '@tauri-apps/api/core'
import type { Detail, Preview, Summary } from './model'
import type { Tab } from './Compose'

export type Folder = { id: string; parent: string; name: string }
export type Key = { name: string; folder: string; instructions: string; id?: string; revision?: string }
export type Item = Required<Key> & { method: string; url: string; count: number; missing: boolean }
export type Catalog = { folders: Folder[]; items: Item[]; limit: number; revision: number }
export type Saved = { id: string; revision: string }
export type Entry = { draft: Detail; history: Summary[]; origin: string }
export type Options = {
  kind: 'mysql' | 'postgres'
  name: string
  host: string
  port: number
  username: string
  database: string
  tls: boolean
}
export type Profile = Options & { id: string; protected: boolean }
export type Profiles = { connections: Profile[]; pending: Record<string, number> }
export type Estimate = {
  revision: number
  limit: number
  folders: number
  items: number
  records: number
  skipped: number
  bytes: number
  largest: number
  missing: number
}
export type CopySource = { id: string; name: string; folder: boolean; run?: string; latest?: Summary }
export type Favorite = { capture: Detail } | { tab: Tab }
export type Sent = { saved: Saved; run: string; warning: string; detail: Detail | null }
export type Work = Pick<Tab, 'method' | 'url' | 'headers' | 'body' | 'credentials' | 'raw'> & {
  key: Key
  base?: string
  capture?: string
}

export function requestData(tab: Tab, key: Key): Work {
  const { method, url, body, credentials, raw } = tab
  const headers = tab.headers.filter(([k, v]) => k || v)
  const source = tab.original?.id
  return {
    key,
    method,
    url,
    headers,
    body,
    credentials,
    raw,
    ...(key.id ? { base: source } : { capture: source }),
  }
}

function command<T>(db: string, action: string, data?: object) {
  return invoke<T>('library_command', { db, payload: { action, ...data } })
}

export const library = {
  profiles: () => command<Profiles>('local', 'profiles'),
  configure: (options: Options, password: string, test: boolean, previous?: string) =>
    command<string>('local', 'configure', { options, password, test, previous }),
  forget: (db: string) => command<void>(db, 'forget'),
  retry: () => command<void>('local', 'retry'),
  catalog: (db: string) => command<Catalog>(db, 'catalog'),
  folder: (db: string, name: string, parent: string, id?: string) =>
    command<string>(db, 'folder', { name, parent, id }),
  deleteFolder: (db: string, id: string) => command<void>(db, 'deleteFolder', { id }),
  remove: (db: string, { id, revision, count }: Item) => command<void>(db, 'delete', { id, revision, count }),
  limit: (db: string, limit: number, approved: number, revision: number) =>
    command<void>(db, 'limit', { limit, approved, revision }),
  capture: (db: string, key: Key, capture: string) =>
    command<Saved>(db, 'capture', { ...key, capture }),
  save: (db: string, work: Work) => command<Saved>(db, 'save', { work }),
  item: (db: string, id: string) => command<Entry>(db, 'item', { id }),
  history: (db: string, id: string, run: string) => command<Detail>(db, 'history', { id, run }),
  preview: (db: string, work: Work) => command<Preview>(db, 'preview', { work }),
  send: (db: string, work: Work, operation: string, approved: number) =>
    command<Sent>(db, 'send', { work, operation, approved }),
  estimate: (db: string, spec: object) => command<{ estimate: Estimate }>(db, 'copy', { spec }),
  copy: (db: string, spec: object, confirm: Estimate) =>
    command<{ id: string }>(db, 'copy', { spec: { ...spec, confirm } }),
}

export const dbName = (db: string, profiles: Profiles) =>
  db === 'local' ? '本机 SQLite' : (profiles.connections.find((p) => p.id === db)?.name ?? '外部数据库')

export const missingParts = (d: Detail) => [
  ...(d.request.body === null ? ['请求正文'] : []),
  ...(!d.response ? ['响应'] : d.response.body === null ? ['响应正文'] : []),
]

// Traverse iteratively so even a deeply nested directory never consumes the call stack.
export function folderPaths(folders: Folder[]) {
  const children = new Map<string, Folder[]>()
  for (const folder of folders) {
    if (!children.has(folder.parent)) children.set(folder.parent, [])
    children.get(folder.parent)!.push(folder)
  }
  const paths = new Map<string, { path: string; depth: number; folder: Folder }>()
  const todo = [...(children.get('') ?? [])].reverse()
  while (todo.length) {
    const folder = todo.pop()!
    if (paths.has(folder.id)) continue
    const parent = paths.get(folder.parent)
    const path = parent ? parent.path + ' / ' + folder.name : folder.name
    paths.set(folder.id, { folder, path, depth: parent ? parent.depth + 1 : 0 })
    const list = children.get(folder.id) ?? []
    for (let i = list.length - 1; i >= 0; --i) todo.push(list[i])
  }
  return paths
}
