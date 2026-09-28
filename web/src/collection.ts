import Papa from 'papaparse'
import { printingKey, type Data } from './data'
import { norm } from './names'

export interface Unmatched {
  name: string
  set: string
  qty: number
}

export interface Collection {
  fileName: string
  rows: number
  cardCount: number
  owned: Set<number>
  /** Copies owned per card. */
  qty: Map<number, number>
  /** Tokens, emblems, art cards: recognised but irrelevant for decks. */
  ignored: number
  unmatched: Unmatched[]
}

export type Row = Record<string, string>

export function sumQty(maps: Map<number, number>[]): Map<number, number> {
  const out = new Map<number, number>()
  for (const m of maps) for (const [k, v] of m) out.set(k, (out.get(k) ?? 0) + v)
  return out
}

/** Union of several uploads (e.g. one ManaBox export per binder). */
export function mergeCollections(cols: Collection[]): Collection {
  const unmatched = new Map<string, Unmatched>()
  for (const u of cols.flatMap((c) => c.unmatched)) {
    const key = `${u.name}|${u.set}`
    const prev = unmatched.get(key)
    unmatched.set(key, prev ? { ...prev, qty: prev.qty + u.qty } : { ...u })
  }
  return {
    fileName: cols.map((c) => c.fileName).join(' + '),
    rows: cols.reduce((n, c) => n + c.rows, 0),
    cardCount: cols.reduce((n, c) => n + c.cardCount, 0),
    owned: new Set(cols.flatMap((c) => [...c.owned])),
    qty: sumQty(cols.map((c) => c.qty)),
    ignored: cols.reduce((n, c) => n + c.ignored, 0),
    unmatched: [...unmatched.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name)),
  }
}

export function parseCsv(file: File): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    Papa.parse<Row>(file, {
      header: true,
      skipEmptyLines: true,
      worker: true,
      complete: (res) => resolve(res.data),
      error: (err) => reject(err),
    })
  })
}

function column(headers: string[], ...candidates: string[]): string | undefined {
  const lower = new Map(headers.map((h) => [h.trim().toLowerCase(), h]))
  for (const c of candidates) {
    const h = lower.get(c)
    if (h) return h
  }
  return undefined
}

/** Match ManaBox rows to card ids: Scryfall printing id first, then name. */
export function matchRows(rows: Row[], data: Data, fileName = ''): Collection {
  const headers = rows.length ? Object.keys(rows[0]) : []
  const nameCol = column(headers, 'name', 'card name')
  if (!nameCol) throw new Error(`No "Name" column found. Columns: ${headers.join(', ') || '(none)'}`)
  const idCol = column(headers, 'scryfall id', 'scryfall_id')
  const qtyCol = column(headers, 'quantity', 'qty', 'count')
  const setCol = column(headers, 'set code', 'set')

  const owned = new Set<number>()
  const qtyByCard = new Map<number, number>()
  const unmatched = new Map<string, Unmatched>()
  let ignored = 0
  let cardCount = 0

  for (const row of rows) {
    const name = (row[nameCol] ?? '').trim()
    if (!name) continue
    const qty = Math.max(1, parseInt(qtyCol ? row[qtyCol] : '1', 10) || 1)
    cardCount += qty
    let idx: number | undefined
    const sid = idCol ? row[idCol]?.trim() : ''
    if (sid) idx = data.printings[printingKey(sid)]
    if (idx === -1) {
      ignored += qty
      continue
    }
    if (idx === undefined) idx = data.nameIndex.get(norm(name))
    if (idx === undefined) {
      const set = setCol ? (row[setCol] ?? '') : ''
      const key = `${name}|${set}`
      const u = unmatched.get(key)
      if (u) u.qty += qty
      else unmatched.set(key, { name, set, qty })
      continue
    }
    owned.add(idx)
    qtyByCard.set(idx, (qtyByCard.get(idx) ?? 0) + qty)
  }

  return {
    fileName,
    rows: rows.length,
    cardCount,
    owned,
    qty: qtyByCard,
    ignored,
    unmatched: [...unmatched.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name)),
  }
}
