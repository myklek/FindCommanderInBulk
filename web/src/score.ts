import type { CardsData, Commander } from './data'

/** Which EDHREC list(s) count as the target: bit 1 = main page, bit 2 = budget page. */
export type Scope = 'main' | 'budget' | 'both'
const SCOPE_MASK: Record<Scope, number> = { main: 1, budget: 2, both: 3 }

/** Deck shape used for "cost to build": 100 cards incl. commander(s), 36 lands (basics are free). */
export const DECK_SIZE = 100
export const LAND_SLOTS = 36

/** Card weight for the synergy score: synergy dominates, popularity adds a little so staples still count. */
export function weight(synergy: number, inclusion: number): number {
  return Math.max(synergy, 0) + 0.1 * inclusion
}

export interface CardTypes {
  land: number
  basic: number
}

export interface Score {
  synPct: number
  rawPct: number
  owned: number
  total: number
  /** € to buy the missing cards of a 100-card deck built from owned cards first. */
  deckCost: number
  /** Nonland slots a deck still needs after owned cards. */
  deckBuys: number
  /** € to buy every missing card of the list. */
  fullCost: number
  /** Missing cards (incl. commander) whose price is unknown; counted as €0 in the costs. */
  unknownPrices: number
  /** Nonland slots the list cannot fill even with every card bought. */
  shortfall: number
  cmdOwned: boolean
  /** Missing cards left out of the list by the price filter, and what they would cost. */
  excluded: number
  excludedCost: number
}

export interface ListCard {
  card: number
  synergy: number
  inclusion: number
  weight: number
  owned: boolean
  src: number
  sec: number
}

/** The commander's cards within the scope, heaviest first. */
export function listCards(c: Commander, owned: Set<number>, scope: Scope): ListCard[] {
  const mask = SCOPE_MASK[scope]
  const out: ListCard[] = []
  for (let k = 0; k < c.c.length; k++) {
    if (!(c.src[k] & mask)) continue
    const synergy = c.s[k] / 1000
    const inclusion = c.i[k] / 1000
    out.push({
      card: c.c[k],
      synergy,
      inclusion,
      weight: weight(synergy, inclusion),
      owned: owned.has(c.c[k]),
      src: c.src[k],
      sec: c.sec[k],
    })
  }
  return out.sort((a, b) => b.weight - a.weight)
}

export function price(cards: CardsData, idx: number): number | null {
  const v = cards.eur[idx]
  return v == null ? null : v / 100
}

/** Inclusive € range; missing cards priced inside it are dropped from the target list. */
export interface PriceRange {
  min: number
  max: number
}

const NUM = String.raw`(\d+(?:\.\d+)?)`
const AT_LEAST = new RegExp(String.raw`^(?:>=?|≥)?${NUM}\+?$`)
const AT_MOST = new RegExp(String.raw`^(?:<=?|≤)${NUM}$`)
const BETWEEN = new RegExp(String.raw`^${NUM}(?:-|–|—|to|\.\.)${NUM}$`)

/**
 * Parse the exclusion text box: "10" / "10+" / ">10" → €10 and up, "5-20" → €5 to €20,
 * "<1" → up to €1. Accepts "€" and comma decimals. null = no filter, 'invalid' = unparseable.
 */
export function parsePriceRange(text: string): PriceRange | null | 'invalid' {
  const t = text.toLowerCase().replace(/€|eur/g, '').replace(/,/g, '.').replace(/\s+/g, '')
  if (!t) return null
  let m = t.match(AT_LEAST)
  if (m) return { min: Number(m[1]), max: Infinity }
  if ((m = t.match(AT_MOST))) return { min: 0, max: Number(m[1]) }
  if ((m = t.match(BETWEEN))) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    return { min: Math.min(a, b), max: Math.max(a, b) }
  }
  return 'invalid'
}

/** Split off missing cards whose price is in the range. Owned and unpriced cards are always kept. */
export function excludeByPrice(list: ListCard[], cards: CardsData, range: PriceRange | null) {
  if (!range) return { kept: list, excluded: [] as ListCard[] }
  const kept: ListCard[] = []
  const excluded: ListCard[] = []
  for (const l of list) {
    const p = l.owned ? null : price(cards, l.card)
    if (p != null && p >= range.min && p <= range.max) excluded.push(l)
    else kept.push(l)
  }
  return { kept, excluded }
}

/**
 * Greedy deck plan: fill the nonland slots with owned list cards (most played
 * first), then buy the most played missing cards. Lands are assumed to be
 * basics plus whatever owned lands fit, so they cost nothing.
 */
export function deckPlan(c: Commander, list: ListCard[], cards: CardsData, types: CardTypes) {
  const slots = DECK_SIZE - c.cmd.length - LAND_SLOTS
  const nonland = list.filter((l) => cards.type[l.card] !== types.land && cards.type[l.card] !== types.basic)
  const byInclusion = (a: ListCard, b: ListCard) => b.inclusion - a.inclusion
  const have = nonland.filter((l) => l.owned).sort(byInclusion).slice(0, slots)
  const buy = nonland.filter((l) => !l.owned).sort(byInclusion).slice(0, slots - have.length)
  return { slots, have, buy, shortfall: slots - have.length - buy.length }
}

export function scoreCommander(
  c: Commander,
  cards: CardsData,
  owned: Set<number>,
  scope: Scope,
  types: CardTypes,
  range: PriceRange | null = null,
): Score {
  const { kept: list, excluded } = excludeByPrice(listCards(c, owned, scope), cards, range)
  let wOwned = 0
  let wTotal = 0
  let nOwned = 0
  let fullCost = 0
  let unknown = 0
  for (const l of list) {
    wTotal += l.weight
    if (l.owned) {
      wOwned += l.weight
      nOwned++
    } else {
      const p = price(cards, l.card)
      if (p == null) unknown++
      else fullCost += p
    }
  }

  let cmdCost = 0
  const cmdOwned = c.cmd.length > 0 && c.cmd.every((i) => owned.has(i))
  for (const i of c.cmd) {
    if (owned.has(i)) continue
    const p = price(cards, i)
    if (p == null) unknown++
    else cmdCost += p
  }

  const plan = deckPlan(c, list, cards, types)
  let deckCost = cmdCost
  for (const l of plan.buy) deckCost += price(cards, l.card) ?? 0

  return {
    synPct: wTotal ? (100 * wOwned) / wTotal : 0,
    rawPct: list.length ? (100 * nOwned) / list.length : 0,
    owned: nOwned,
    total: list.length,
    deckCost,
    deckBuys: plan.buy.length,
    fullCost: fullCost + cmdCost,
    unknownPrices: unknown,
    shortfall: plan.shortfall,
    cmdOwned,
    excluded: excluded.length,
    excludedCost: excluded.reduce((sum, l) => sum + (price(cards, l.card) ?? 0), 0),
  }
}

/** Owned / total list cards per role bit (ramp, draw, removal, …). */
export function roleCoverage(list: ListCard[], cards: CardsData): { owned: number; total: number }[] {
  const out = cards.roles.map(() => ({ owned: 0, total: 0 }))
  for (const l of list) {
    const mask = cards.roles_mask[l.card]
    for (let b = 0; b < out.length; b++) {
      if (mask & (1 << b)) {
        out[b].total++
        if (l.owned) out[b].owned++
      }
    }
  }
  return out
}
