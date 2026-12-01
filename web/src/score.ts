import type { CardsData, Commander } from './data'

/** Which EDHREC list(s) count as the target: bit 1 = main page, bit 2 = budget page. */
export type Scope = 'main' | 'budget' | 'both'
const SCOPE_MASK: Record<Scope, number> = { main: 1, budget: 2, both: 3 }

/** 100-card deck incl. commander(s). Nonland slots come from DeckOptions; the rest are lands. */
export const DECK_SIZE = 100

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
  /** Owned cards (plus budget buys) as a share of the best deck the list allows, 0–100 (by EDHREC inclusion). */
  quality: number
  /** A budget is set and even the cheapest plan costs more. */
  overBudget: boolean
  /** Role quota slots the list cannot fill even buying. */
  roleShort: number
  avgMv: number | null
  lands: number
  suggestedLands: number | null
  fixers: number
  fixTarget: number
  cmdOwned: boolean
  /** Cards left out of the list by the filters, and what the missing ones among them cost. */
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

/** Which cards to leave out of the lists. */
export interface Filters {
  /** € — drop missing cards priced above this (owned and unpriced cards are kept). */
  maxPrice: number | null
  /** Percent, as EDHREC shows it — drop every card with lower synergy, owned or not. */
  minSynergy: number | null
}
export const NO_FILTERS: Filters = { maxPrice: null, minSynergy: null }

/** Split off the cards that fail a filter. */
export function applyFilters(list: ListCard[], cards: CardsData, f: Filters) {
  if (f.maxPrice == null && f.minSynergy == null) return { kept: list, excluded: [] as ListCard[] }
  const kept: ListCard[] = []
  const excluded: ListCard[] = []
  for (const l of list) {
    const p = l.owned ? null : price(cards, l.card)
    const tooPricey = f.maxPrice != null && p != null && p > f.maxPrice
    const lowSynergy = f.minSynergy != null && l.synergy * 100 < f.minSynergy
    if (tooPricey || lowSynergy) excluded.push(l)
    else kept.push(l)
  }
  return { kept, excluded }
}

// ---- deck plan --------------------------------------------------------------------

/** Roles a deck needs a minimum of; filled before the flex slots. */
export const QUOTA_ROLES = ['ramp', 'draw', 'removal', 'wipe'] as const
export type QuotaRole = (typeof QUOTA_ROLES)[number]

export interface DeckOptions {
  /** Nonland cards beside a single commander; a pair's second commander takes one of them. */
  nonland: number
  /** Minimum cards per role (a card with two roles counts for both). */
  quotas: Record<QuotaRole, number>
  /** € to spend on the deck, commander included; null = just the cheapest deck. */
  budget: number | null
  /** Let owned on-color staples that are not on the commander's list fill slots. */
  generics: boolean
}

export const DEFAULT_DECK: DeckOptions = {
  nonland: 60,
  quotas: { ramp: 10, draw: 10, removal: 10, wipe: 3 },
  budget: null,
  generics: true,
}

/** Owned cards outside a list must be played in at least this share of eligible decks to be used. */
export const GENERIC_MIN_RATE = 0.01
/** Price floor for value-per-euro, so near-free cards don't dominate. */
const MIN_PRICE = 0.25
/** Owned dual/fetch lands to aim for, by number of colors. */
const FIXER_TARGET = [0, 0, 6, 10, 12, 14]

const COLOR_BIT: Record<string, number> = { W: 1, U: 2, B: 4, R: 8, G: 16 }
export function colorMask(colors: string): number {
  let m = 0
  for (const ch of colors) m |= COLOR_BIT[ch] ?? 0
  return m
}
function bits(n: number): number {
  let c = 0
  for (; n; n &= n - 1) c++
  return c
}

/** The collection, prepared once per rescore for every commander's plan. */
export interface OwnedPool {
  /** Owned, Commander-legal nonland cards played in ≥ GENERIC_MIN_RATE of eligible decks, most played first. */
  generics: { card: number; ci: number; rate: number }[]
  /** Owned, Commander-legal nonbasic lands and the colors they make or fetch. */
  lands: { card: number; ci: number; makes: number }[]
}

export function ownedPool(cards: CardsData, owned: Set<number>, types: CardTypes): OwnedPool {
  const illegal = new Set(cards.illegal ?? [])
  const rate = new Map<number, number>()
  cards.played.card.forEach((card, k) => {
    const p = cards.played.potential[k]
    if (p > 0) rate.set(card, cards.played.decks[k] / p)
  })
  const generics: OwnedPool['generics'] = []
  const lands: OwnedPool['lands'] = []
  for (const card of owned) {
    if (illegal.has(card)) continue
    const t = cards.type[card]
    if (t === types.basic) continue
    if (t === types.land) {
      lands.push({ card, ci: colorMask(cards.ci[card]), makes: colorMask(cards.produces?.[card] ?? '') })
      continue
    }
    const r = rate.get(card)
    if (r != null && r >= GENERIC_MIN_RATE) generics.push({ card, ci: colorMask(cards.ci[card]), rate: r })
  }
  generics.sort((a, b) => b.rate - a.rate)
  return { generics, lands }
}

export interface PlanCard {
  card: number
  /** EDHREC inclusion for this commander; for generic cards their global play rate, capped below the list. */
  value: number
  owned: boolean
  price: number | null
  roles: number
  /** Not on the commander's list: an owned, widely played card in its colors. */
  generic: boolean
  /** Picked to meet a role quota; budget upgrades never replace these. */
  forRole: boolean
  list: ListCard | null
}

export interface RoleFill {
  role: QuotaRole
  target: number
  owned: number
  bought: number
  /** Still short after buying everything the list offers. */
  short: number
}

export interface DeckPlan {
  slots: number
  landSlots: number
  picks: PlanCard[]
  have: PlanCard[]
  buy: PlanCard[]
  /** Nonland slots nothing fills, even buying every list card. */
  shortfall: number
  roles: RoleFill[]
  /** € for the cards to buy (unpriced count as €0). */
  buyCost: number
  /** Value of the deck (owned picks only, or every pick with a budget) and of the best deck the list allows; quality = value / ideal. */
  value: number
  ideal: number
  quality: number
  /** Average mana value of the nonland cards incl. commander(s); null without mana values. */
  avgMv: number | null
  /** Picks per mana value: ≤1, 2, 3, 4, 5, 6, 7+. */
  curve: number[]
  /** Frank Karsten's 99-card formula: 31.42 + 3.13 × avg MV − 0.28 × cheap ramp/draw. */
  suggestedLands: number | null
  colors: number
  /** Owned dual/fetch lands in the commander's colors (2+ colors only). */
  fixers: number[]
  fixTarget: number
  /** Other owned nonbasic lands from the list. */
  utilityLands: number[]
}

interface Quota {
  role: QuotaRole
  bit: number
  n: number
}

const byValue = (a: PlanCard, b: PlanCard) => b.value - a.value
const efficiency = (x: PlanCard) => (x.price == null ? -1 : x.value / Math.max(x.price, MIN_PRICE))

/** Role quotas first (owned, then bought), then flex slots (owned, then bought). */
function fill(cands: PlanCard[], slots: number, quotas: Quota[], buyOrder: (a: PlanCard, b: PlanCard) => number): PlanCard[] {
  const owned = cands.filter((x) => x.owned).sort(byValue)
  const missing = cands.filter((x) => !x.owned).sort(buyOrder)
  const picks: PlanCard[] = []
  const chosen = new Set<PlanCard>()
  const count = quotas.map(() => 0)
  const take = (x: PlanCard, forRole: boolean) => {
    chosen.add(x)
    picks.push({ ...x, forRole })
    quotas.forEach((q, k) => {
      if (x.roles & q.bit) count[k]++
    })
  }
  for (const pool of [owned, missing]) {
    quotas.forEach((q, k) => {
      for (const x of pool) {
        if (picks.length >= slots || count[k] >= q.n) break
        if (!chosen.has(x) && x.roles & q.bit) take(x, true)
      }
    })
  }
  for (const pool of [owned, missing]) {
    for (const x of pool) {
      if (picks.length >= slots) break
      if (!chosen.has(x)) take(x, false)
    }
  }
  return picks
}

/** Spend what the budget leaves on the best value-per-euro swaps for the weakest owned flex cards. */
function upgrade(picks: PlanCard[], cands: PlanCard[], left: number) {
  const inPlan = new Set(picks.map((p) => p.card))
  const shop = cands.filter((x) => !x.owned && x.price != null && !inPlan.has(x.card)).sort(byValue)
  for (;;) {
    let wi = -1
    for (let i = 0; i < picks.length; i++) {
      const p = picks[i]
      if (p.owned && !p.forRole && (wi < 0 || p.value < picks[wi].value)) wi = i
    }
    if (wi < 0) return
    const weakest = picks[wi].value
    let best: PlanCard | null = null
    let bestGain = 0
    for (const x of shop) {
      if (x.value <= weakest) break
      if (inPlan.has(x.card) || x.price! > left) continue
      const gain = (x.value - weakest) / Math.max(x.price!, MIN_PRICE)
      if (gain > bestGain) {
        best = x
        bestGain = gain
      }
    }
    if (!best) return
    picks[wi] = { ...best, forRole: false }
    inPlan.add(best.card)
    left -= best.price!
  }
}

/**
 * Deck plan: role quotas (ramp, draw, removal, wipes) first, then the flex slots,
 * owned cards before bought ones, most played first. With a budget, missing cards
 * are bought by value per euro and leftover money upgrades the weakest owned cards.
 * Lands: owned lands that fit plus basics, so they cost nothing.
 */
export function deckPlan(
  c: Commander,
  list: ListCard[],
  cards: CardsData,
  types: CardTypes,
  deck: DeckOptions = DEFAULT_DECK,
  pool?: OwnedPool,
  cmdCost = 0,
): DeckPlan {
  const slots = Math.max(0, Math.min(DECK_SIZE - c.cmd.length, deck.nonland - (c.cmd.length - 1)))
  const landSlots = DECK_SIZE - c.cmd.length - slots
  const isLand = (i: number) => cards.type[i] === types.land || cards.type[i] === types.basic
  const nonland = list.filter((l) => !isLand(l.card))
  const cands: PlanCard[] = nonland.map((l) => ({
    card: l.card, value: l.inclusion, owned: l.owned, price: price(cards, l.card),
    roles: cards.roles_mask[l.card], generic: false, forRole: false, list: l,
  }))
  const cm = colorMask(c.ci)
  if (deck.generics && pool) {
    const onList = new Set(c.c)
    const cap = nonland.length ? Math.min(...nonland.map((l) => l.inclusion)) : GENERIC_MIN_RATE
    for (const g of pool.generics) {
      if (g.ci & ~cm || onList.has(g.card) || c.cmd.includes(g.card)) continue
      cands.push({
        card: g.card, value: Math.min(g.rate, cap), owned: true, price: price(cards, g.card),
        roles: cards.roles_mask[g.card], generic: true, forRole: false, list: null,
      })
    }
  }

  const quotas: Quota[] = QUOTA_ROLES.map((role) => {
    const b = cards.roles.indexOf(role)
    return { role, bit: b < 0 ? 0 : 1 << b, n: deck.quotas[role] }
  }).filter((q) => q.bit && q.n > 0)

  const budget = deck.budget
  const buyOrder = budget == null ? byValue : (a: PlanCard, b: PlanCard) => efficiency(b) - efficiency(a)
  const picks = fill(cands, slots, quotas, buyOrder)
  if (budget != null) {
    const spent = cmdCost + picks.reduce((sum, p) => sum + (p.owned ? 0 : (p.price ?? 0)), 0)
    if (budget > spent) upgrade(picks, cands, budget - spent)
  }
  const ideal = fill(cands.map((x) => ({ ...x, owned: true })), slots, quotas, byValue).reduce((sum, p) => sum + p.value, 0)
  const have = picks.filter((p) => p.owned)
  const buy = picks.filter((p) => !p.owned)
  // Without a budget only owned cards count: buying fills any gap, so it says nothing about the bulk.
  const value = (budget == null ? have : picks).reduce((sum, p) => sum + p.value, 0)

  const roles: RoleFill[] = quotas.map((q) => {
    const owned = have.filter((p) => p.roles & q.bit).length
    const bought = buy.filter((p) => p.roles & q.bit).length
    return { role: q.role, target: q.n, owned, bought, short: Math.max(0, q.n - owned - bought) }
  })

  // Curve, over the nonland cards and the commander(s).
  let avgMv: number | null = null
  let suggestedLands: number | null = null
  const curve = [0, 0, 0, 0, 0, 0, 0]
  if (cards.mv) {
    const mv = cards.mv
    for (const p of picks) curve[Math.min(Math.max(mv[p.card], 1), 7) - 1]++
    const all = [...picks.map((p) => mv[p.card]), ...c.cmd.map((i) => mv[i])]
    avgMv = all.length ? all.reduce((a, b) => a + b, 0) / all.length : null
    const cheapBits = quotas.filter((q) => q.role === 'ramp' || q.role === 'draw').reduce((m, q) => m | q.bit, 0)
    const cheap = picks.filter((p) => p.roles & cheapBits && mv[p.card] <= 2).length
    if (avgMv != null) suggestedLands = Math.round(31.42 + 3.13 * avgMv - 0.28 * cheap)
  }

  const colors = bits(cm)
  const fixers = colors >= 2 && pool
    ? pool.lands.filter((l) => !(l.ci & ~cm) && bits(l.makes & cm) >= 2).map((l) => l.card)
    : []
  const fixerSet = new Set(fixers)
  const utilityLands = list.filter((l) => l.owned && cards.type[l.card] === types.land && !fixerSet.has(l.card)).map((l) => l.card)

  return {
    slots, landSlots, picks, have, buy,
    shortfall: slots - picks.length,
    roles,
    buyCost: buy.reduce((sum, p) => sum + (p.price ?? 0), 0),
    value, ideal,
    quality: ideal ? Math.min(100, (100 * value) / ideal) : 0,
    avgMv, curve, suggestedLands,
    colors, fixers, fixTarget: FIXER_TARGET[colors] ?? 0, utilityLands,
  }
}

export function scoreCommander(
  c: Commander,
  cards: CardsData,
  owned: Set<number>,
  scope: Scope,
  types: CardTypes,
  filters: Filters = NO_FILTERS,
  deck: DeckOptions = DEFAULT_DECK,
  pool?: OwnedPool,
): Score {
  const { kept: list, excluded } = applyFilters(listCards(c, owned, scope), cards, filters)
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

  const plan = deckPlan(c, list, cards, types, deck, pool, cmdCost)
  const deckCost = cmdCost + plan.buyCost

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
    quality: plan.quality,
    overBudget: deck.budget != null && deckCost > deck.budget + 1e-9,
    roleShort: plan.roles.reduce((n, r) => n + r.short, 0),
    avgMv: plan.avgMv,
    lands: plan.landSlots,
    suggestedLands: plan.suggestedLands,
    fixers: plan.fixers.length,
    fixTarget: plan.fixTarget,
    cmdOwned,
    excluded: excluded.length,
    excludedCost: excluded.reduce((sum, l) => sum + (l.owned ? 0 : (price(cards, l.card) ?? 0)), 0),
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
