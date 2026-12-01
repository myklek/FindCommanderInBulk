import { norm } from './names'

/** Columnar card table; a card's index is its id everywhere else. */
export interface CardsData {
  types: string[]
  roles: string[]
  name: string[]
  type: number[]
  ci: string[]
  /** Cheapest paper printing in euro cents; null when unknown. */
  eur: (number | null)[]
  /** 1 when `eur` was estimated from the USD price. */
  est: number[]
  roles_mask: number[]
  /** Mana value, rounded. Missing in exports made before it was added. */
  mv?: number[]
  /** Lands: colors made or fetched (WUBRG order); "" for other cards. */
  produces?: string[]
  /** Card indices not legal in Commander. */
  illegal?: number[]
  /** EDHREC global play stats, sparse: parallel arrays keyed by `card` index. */
  played: { card: number[]; decks: number[]; potential: number[]; rank: number[] }
  /** Scryfall printing id for the preview image; null for cards the app never shows. */
  img: (string | null)[]
  alt: Record<string, number>
}

/** One EDHREC commander (or pair); per-card arrays are parallel to `c`. */
export interface Commander {
  slug: string
  name: string
  decks: number
  rank: number
  ci: string
  cmd: number[]
  c: number[]
  /** synergy × 1000 */
  s: number[]
  /** inclusion × 1000 */
  i: number[]
  /** bitmask: 1 = main page, 2 = budget page */
  src: number[]
  sec: number[]
}

export interface Meta {
  built_at: string
  commanders: number
  cards: number
  eur_per_usd: number
  unresolved_edhrec_names: number
}

export interface CommandersData {
  meta: Meta
  sections: string[]
  commanders: Commander[]
}

export interface Data {
  cards: CardsData
  printings: Record<string, number>
  commanders: CommandersData
  nameIndex: Map<string, number>
  landType: number
  basicType: number
}

export function buildNameIndex(cards: CardsData): Map<string, number> {
  // Full names win over face names, which win over flavor names (same as the crawler).
  const idx = new Map<string, number>()
  cards.name.forEach((n, i) => idx.set(norm(n), i))
  cards.name.forEach((n, i) => {
    if (!n.includes(' // ')) return
    for (const face of n.split(' // ')) {
      const k = norm(face)
      if (!idx.has(k)) idx.set(k, i)
    }
  })
  for (const [alt, i] of Object.entries(cards.alt)) {
    const k = norm(alt)
    if (!idx.has(k)) idx.set(k, i)
  }
  return idx
}

/** Card image on Scryfall's CDN (no API call, no rate limit). */
export function imageUrl(printingId: string): string {
  return `https://cards.scryfall.io/normal/front/${printingId[0]}/${printingId[1]}/${printingId}.jpg`
}

export function printingKey(scryfallId: string): string {
  return scryfallId.replaceAll('-', '').slice(0, 12).toLowerCase()
}

const DATA_BASE = import.meta.env.BASE_URL + 'data/'

/** Small file rewritten on every export; polled to pick up new data. */
export async function fetchMeta(): Promise<Meta | null> {
  try {
    const r = await fetch(DATA_BASE + 'meta.json', { cache: 'no-store' })
    return r.ok ? ((await r.json()) as Meta) : null
  } catch {
    return null
  }
}

export async function loadData(): Promise<Data> {
  const base = DATA_BASE
  const get = async <T>(f: string): Promise<T> => {
    const r = await fetch(base + f, { cache: 'no-cache' })
    if (!r.ok) throw new Error(`${f}: HTTP ${r.status} — run the crawler build first`)
    return r.json() as Promise<T>
  }
  const [cards, printings, commanders] = await Promise.all([
    get<CardsData>('cards.json'),
    get<Record<string, number>>('printings.json'),
    get<CommandersData>('commanders.json'),
  ])
  return {
    cards,
    printings,
    commanders,
    nameIndex: buildNameIndex(cards),
    landType: cards.types.indexOf('Land'),
    basicType: cards.types.indexOf('Basic'),
  }
}
