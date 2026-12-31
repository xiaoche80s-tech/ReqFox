import { useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Ellipsis,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  Globe,
  Pencil,
  Search,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { Method } from './Shared'
import { folderPaths, type Catalog, type Folder, type Item } from './libraryModel'

const root: Folder = { id: '', parent: '', name: '未分类' }
export type TreeAction = 'add' | 'edit' | 'copy' | 'remove'

function hostname(item: Item) {
  try {
    return new URL(item.url).hostname
  } catch {
    return '未知域名'
  }
}

export function LibraryTree({
  catalog,
  selected,
  open,
  act,
  disabled,
}: {
  catalog: Catalog
  selected?: string
  open: (item: Item) => void
  act: (action: TreeAction, folder: Folder) => void
  disabled: boolean
}) {
  const [byDomain, group] = useState(false)
  const [search, setSearch] = useState('')
  const [closed, collapse] = useState(new Set<string>())
  const [actions, toggleActions] = useState('')
  const paths = useMemo(() => folderPaths(catalog.folders), [catalog.folders])
  const query = search.toLowerCase().trim()
  const groups = useMemo(() => {
    const buckets = new Map<string, Item[]>()
    for (const item of catalog.items) {
      const path = paths.get(item.folder)?.path ?? root.name
      if (
        query &&
        ![item.name, item.url, item.method, path, item.instructions].some((s) =>
          s.toLowerCase().includes(query),
        )
      )
        continue
      const key = byDomain ? hostname(item) : item.folder
      if (!buckets.has(key)) buckets.set(key, [])
      buckets.get(key)!.push(item)
    }
    if (byDomain)
      return [...buckets]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([host, rows]) => ({
          folder: { id: host, parent: '', name: host },
          rows,
          depth: 0,
          count: rows.length,
        }))
    const all = [{ folder: root, depth: 0 }, ...paths.values()].map(({ folder, depth }) => {
      const rows = buckets.get(folder.id) ?? []
      return { folder, depth, rows, count: rows.length }
    })
    // A folder count includes its descendants. A request is rendered only in its own folder.
    const byId = new Map(all.map((row) => [row.folder.id, row]))
    for (let i = all.length - 1; i > 0; --i) {
      const { folder, count } = all[i]
      const parent = folder.parent && byId.get(folder.parent)
      if (parent) parent.count += count
    }
    let skip = Infinity
    return all.filter(({ folder, depth, count }) => {
      if (!folder.id && !count) return false
      if (query && !count && !(paths.get(folder.id)?.path ?? '').toLowerCase().includes(query)) return false
      if (depth > skip) return false
      skip = closed.has(folder.id) ? depth : Infinity
      return true
    })
  }, [catalog, byDomain, paths, query, closed])
  const toggle = (id: string) => {
    const next = new Set(closed)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    collapse(next)
  }
  return (
    <section className="library-tree" aria-label="请求分组">
      <div className="group-buttons">
        <button aria-pressed={!byDomain} onClick={() => group(false)}>
          <FolderClosed />
          收藏夹
        </button>
        <button aria-pressed={byDomain} onClick={() => group(true)}>
          <Globe />
          域名
        </button>
      </div>
      <label className="search">
        <Search />
        <input
          aria-label="搜索运维请求"
          type="search"
          placeholder="搜索名称、说明、URL 或方法"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            collapse(new Set())
          }}
        />
      </label>
      <div className="tree-rows">
        {groups.map(({ folder, depth, rows, count }) => {
          const id = folder.id
          const expanded = !closed.has(id)
          const paddingLeft = 0.3 + Math.min(depth, 6) * 0.9 + 'rem'
          const Icon = byDomain ? Globe : expanded ? FolderOpen : FolderClosed
          return (
            <div className="tree-group" key={id} style={{ paddingLeft }}>
              <div className="group-line">
                <button
                  className="flat"
                  aria-expanded={expanded}
                  title={byDomain ? id : (paths.get(id)?.path ?? root.name)}
                  onClick={() => toggle(id)}
                >
                  {expanded ? <ChevronDown /> : <ChevronRight />}
                  <Icon />
                  <span className="ellipsis">{folder.name}</span>
                  <small>{count}</small>
                </button>
                {!byDomain && id && (
                  <button
                    className="flat icon"
                    aria-label={'管理收藏夹 ' + folder.name}
                    title="管理收藏夹"
                    aria-expanded={actions === id}
                    onClick={() => toggleActions(actions === id ? '' : id)}
                  >
                    <Ellipsis />
                  </button>
                )}
              </div>
              {!byDomain && actions === id && id && (
                <div className="folder-actions">
                  {(
                    [
                      ['add', '新建子收藏夹', FolderPlus],
                      ['edit', '编辑收藏夹', Pencil],
                      ['copy', '复制收藏夹', Copy],
                      ['remove', '删除收藏夹', Trash2],
                    ] as const
                  ).map(([action, label, Icon]) => (
                    <button
                      className="flat icon"
                      key={action}
                      title={label}
                      aria-label={label}
                      disabled={disabled}
                      onClick={() => {
                        toggleActions('')
                        act(action, folder)
                      }}
                    >
                      <Icon />
                    </button>
                  ))}
                </div>
              )}
              {expanded &&
                rows.map((item) => {
                  const sub = byDomain ? (paths.get(item.folder)?.path ?? root.name) : hostname(item)
                  return (
                    <button
                      className="flat tree-request"
                      key={item.id}
                      title={[item.name, item.url, sub, item.instructions].filter(Boolean).join('\n')}
                      aria-current={item.id === selected}
                      disabled={disabled}
                      onClick={() => open(item)}
                    >
                      <Method name={item.method} />
                      <span>
                        <span className="ellipsis">{item.name}</span>
                        <small className="ellipsis">{sub}</small>
                      </span>
                      {item.missing && (
                        <span title="请求正文缺失" className="warn">
                          <TriangleAlert />
                        </span>
                      )}
                    </button>
                  )
                })}
              {expanded && !count && <small className="tree-blank">空收藏夹</small>}
            </div>
          )
        })}
        {!groups.length && (
          <p className="muted no-results">{query ? '没有匹配的请求' : byDomain ? '暂无域名' : '暂无请求'}</p>
        )}
      </div>
    </section>
  )
}
