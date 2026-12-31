import type { Browser, Summary } from './model'

export const emptyFilters = {
  browser: '' as Browser | '',
  search: '',
  protocol: '',
  method: '',
  domain: '',
  hideStatic: false,
}

export type Filters = typeof emptyFilters
export const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const staticPath = /\.(?:[cm]?js|css|map|wasm|png|jpe?g|gif|svgz?|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp[34]|webm|wav|ogg|webmanifest)$/i

// Parse only changed records. The list can hold 10,000 entries.
export function indexRequest(row: Summary) {
  let url: URL | undefined
  try {
    const tunnel = row.method === 'CONNECT' && !row.url.includes('://')
    url = new URL(tunnel ? 'https://' + row.url : row.url)
  } catch {
    // Keep malformed URLs visible in the unfiltered list.
  }
  return {
    ...row,
    protocol: url?.protocol.slice(0, -1) ?? '',
    domain: url?.hostname ?? '',
    staticAsset: (row.method === 'GET' || row.method === 'HEAD') && staticPath.test(url?.pathname ?? ''),
  }
}

export type RequestRow = ReturnType<typeof indexRequest>

export function newestFirst(cache: Map<string, RequestRow>) {
  // Within one millisecond, show the last arrival first. Response updates keep their position.
  return [...cache.values()].reverse().sort((a, b) => b.at - a.at)
}

export function filterRequests(rows: RequestRow[], filters: Filters) {
  const domain = filters.domain.trim().toLowerCase()
  let { protocol, method } = filters
  const words: string[] = []
  for (const word of filters.search.trim().toLowerCase().split(/\s+/)) {
    if (word === 'http' || word === 'https') {
      if (protocol && protocol !== word) return []
      protocol = word
    } else if (methods.includes(word.toUpperCase())) {
      if (method && method !== word.toUpperCase()) return []
      method = word.toUpperCase()
    } else if (word) words.push(word)
  }
  return rows.filter((row) => {
    if (filters.browser && row.source.toLowerCase() !== filters.browser) return false
    if (protocol && row.protocol !== protocol) return false
    if (method && row.method !== method) return false
    if (domain && !row.domain.includes(domain)) return false
    if (filters.hideStatic && row.staticAsset) return false
    if (!words.length) return true
    const text = [row.method, row.status, row.url, row.source].join(' ').toLowerCase()
    return words.every((word) => text.includes(word))
  })
}
