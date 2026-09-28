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
  /** Missing cards left out of the list by the filters, and their total cost. */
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

/** Parse a filter box: a plain number (comma decimals ok). null = empty, 'invalid' otherwise. */
export function parseNumberBox(text: string, allowNegative = false): number | null | 'invalid' {
  const t = text.trim().replace(',', '.')
  if (!t) return null
  const n = Number(t)
  return Number.isFinite(n) && (allowNegative || n >= 0) ? n : 'invalid'
}

/** Which missing cards to leave out of the lists. Owned cards always count. */
export interface Filters {
  /** € — drop missing cards priced above this (unpriced cards are kept). */
  maxPrice: number | null
  /** Percent, as EDHREC shows it — drop missing cards with lower synergy. */
  minSynergy: number | null
}
export const NO_FILTERS: Filters = { maxPrice: null, minSynergy: null }

/** Split off missing cards that fail a filter. */
export function excludeMissing(list: ListCard[], cards: CardsData, f: Filters) {
  if (f.maxPrice == null && f.minSynergy == null) return { kept: list, excluded: [] as ListCard[] }
  const kept: ListCard[] = []
  const excluded: ListCard[] = []
  for (const l of list) {
    const p = l.owned ? null : price(cards, l.card)
    const tooPricey = f.maxPrice != null && p != null && p > f.maxPrice
    const lowSynergy = !l.owned && f.minSynergy != null && l.synergy * 100 < f.minSynergy
    if (tooPricey || lowSynergy) excluded.push(l)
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
  filters: Filters = NO_FILTERS,
): Score {
  const { kept: list, excluded } = excludeMissing(listCards(c, owned, scope), cards, filters)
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
