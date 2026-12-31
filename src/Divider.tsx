import { type PointerEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

const panels = {
  sidebar: { label: '导航与工作区', ratio: 0.158, min: 158, right: 650, max: 360 },
  traffic: { label: '抓包列表与详情', ratio: 0.46, min: 284, right: 310 },
  replay: { label: '重发编辑与结果', ratio: 0.51, min: 330, right: 310 },
  operations: { label: '运维目录与请求', ratio: 0.285, min: 188, right: 386 },
  fields: { label: '字段与值', ratio: 0.38, min: 64, right: 122 },
  headers: { label: '请求头名称与值', ratio: 0.32, min: 68, right: 130 },
}
type Panel = keyof typeof panels
const prefix = 'flowlens.layout.'
const eventName = 'flowlens-layout'
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))

function subscribe(listener: () => void) {
  window.addEventListener(eventName, listener)
  return () => window.removeEventListener(eventName, listener)
}

// Share widths across all instances of the same table, including newly opened details.
function useWidth(key: Panel | 'columns') {
  const id = prefix + key
  const value = useSyncExternalStore(subscribe, () => localStorage.getItem(id))
  return [
    value,
    (next?: string) => {
      if (next === undefined) localStorage.removeItem(id)
      else localStorage.setItem(id, next)
      window.dispatchEvent(new Event(eventName))
    },
  ] as const
}

export function resetLayout() {
  for (const key of [...Object.keys(panels), 'columns']) localStorage.removeItem(prefix + key)
  window.dispatchEvent(new Event(eventName))
}

type HandleProps = {
  label: string
  value: number
  min: number
  max: number
  change: (pixels: number) => void
  reset: () => void
}

function Handle({ label, value, min, max, change, reset }: HandleProps) {
  const drag = useRef<{ pointerId: number; start: number; width: number } | undefined>(undefined)
  // Pointer moves can be coalesced. Use the press position and apply the release once more.
  const move = (event: PointerEvent<HTMLSpanElement>) => {
    const origin = drag.current
    if (!origin || origin.pointerId !== event.pointerId) return
    const delta = origin.width + (event.clientX - origin.start) - value
    if (Math.abs(delta) >= 0.5) change(delta)
  }
  return (
    <span
      className="resize-handle"
      tabIndex={0}
      role="separator"
      aria-orientation="vertical"
      title={label + ' · 拖动调整，双击还原'}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      aria-valuetext={Math.round(value) + ' 像素'}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { pointerId: e.pointerId, start: e.clientX, width: value }
      }}
      onPointerMove={move}
      onPointerUp={move}
      onLostPointerCapture={() => {
        drag.current = undefined
      }}
      onDoubleClick={reset}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 32 : 8
        const delta = { ArrowLeft: -step, ArrowRight: step, Home: min - value, End: max - value }[e.key]
        if (e.key === 'Enter') reset()
        else if (delta !== undefined) change(delta)
        else return
        e.preventDefault()
      }}
    />
  )
}

// The host can be a two-pane grid, a fixed-layout table, or an editable header grid.
export function Divider({ panel }: { panel: Panel }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [saved, store] = useWidth(panel)
  const [width, setWidth] = useState(0)
  const config = panels[panel]
  const min = Math.min(config.min, width * 0.45)
  const max = Math.max(min, Math.min('max' in config ? config.max : width, width - config.right))
  const initial =
    panel === 'sidebar'
      ? clamp(width * config.ratio, 180, 248)
      : panel === 'operations'
        ? clamp(width * config.ratio, 218, 406)
        : width * config.ratio
  const ratio = Number(saved)
  const value = clamp(ratio > 0 && ratio < 1 ? width * ratio : initial, min, max)
  useLayoutEffect(() => {
    const host = ref.current!.closest<HTMLElement>('[data-split]')!
    const measure = () => setWidth(host.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const host = ref.current!.closest<HTMLElement>('[data-split]')!
    host.style.setProperty('--split-width', value + 'px')
    return () => {
      host.style.removeProperty('--split-width')
    }
  }, [value])
  return (
    <span className="splitter" ref={ref}>
      <Handle
        label={config.label}
        value={value}
        min={min}
        max={max}
        change={(delta) => {
          if (width > 0) store(String(clamp(value + delta, min, max) / width))
        }}
        reset={() => store()}
      />
    </span>
  )
}

const minimums = [54, 47, 60, 36, 54]
const columnNames = ['时间', '方法', '名称', '状态', '耗时']

export function useTrafficColumns() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [saved, store] = useWidth('columns')
  useLayoutEffect(() => {
    const el = ref.current!
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const size = Math.max(260, width)
  const compact = size < 432
  const defaults = compact ? [56, 51, 0, 37, 56] : [93, 69, 0, 52, 74]
  defaults[2] = size - defaults.reduce((sum, n) => sum + n, 0)
  const widths = saved?.split(',').map(Number)
  const valid =
    widths?.length === 5 &&
    widths.every((n) => n >= 0 && n <= 1) &&
    Math.abs(widths.reduce((a, b) => a + b) - 1) < 0.0001
  const available = size - minimums.reduce((a, b) => a + b)
  const sizes = valid ? minimums.map((min, i) => min + available * widths[i]) : defaults
  const handle = (i: number) => {
    const value = sizes[i]
    const min = minimums[i]
    const max = value + sizes[i + 1] - minimums[i + 1]
    return (
      <Handle
        label={columnNames[i] + '列宽'}
        min={min}
        max={max}
        value={value}
        reset={() => store()}
        change={(delta) => {
          const next = [...sizes]
          next[i] = clamp(value + delta, min, max)
          next[i + 1] -= next[i] - value
          store(next.map((n, j) => Math.max(0, n - minimums[j]) / available).join(','))
        }}
      />
    )
  }
  return { ref, handle, columns: sizes.map((n) => n + 'fr').join(' '), compact: sizes[0] < 88 }
}
