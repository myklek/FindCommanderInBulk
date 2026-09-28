import type { Commander, Data } from './data'

/** How widely a card is played, from EDHREC's global play rate (decks playing it / decks that could). */
export type Tier = 'Staple' | 'Playable' | 'Niche' | 'Fringe' | 'Unplayed' | 'Basic land'
export type Verdict = 'Keep' | 'Niche keep' | 'Sell' | 'Bulk'

export const TIERS: Tier[] = ['Staple', 'Playable', 'Niche', 'Fringe', 'Unplayed', 'Basic land']
export const VERDICTS: Verdict[] = ['Keep', 'Niche keep', 'Sell', 'Bulk']

/** Play-rate thresholds (fractions) for the tiers above. */
const STAPLE = 0.05
const PLAYABLE = 0.01
const NICHE = 0.001

/** Log scale: 0.05% play rate → 0, 0.5% → 33, 5% → 67, 50%+ → 100. */
export function playScore(rate: number | null): number {
  if (!rate || rate <= 0) return 0
  const lo = Math.log10(0.0005)
  const hi = Math.log10(0.5)
  return Math.round(Math.min(100, Math.max(0, ((Math.log10(rate) - lo) / (hi - lo)) * 100)))
}

export function tierOf(rate: number | null, basic: boolean): Tier {
  if (basic) return 'Basic land'
  if (rate == null) return 'Unplayed'
  if (rate >= STAPLE) return 'Staple'
  if (rate >= PLAYABLE) return 'Playable'
  if (rate >= NICHE) return 'Niche'
  return 'Fringe'
}

/** Keep what gets played; sell what doesn't but is worth at least `sellMin` €; the rest is bulk. */
export function verdictOf(tier: Tier, price: number | null, sellMin: number): Verdict {
  if (tier === 'Staple' || tier === 'Playable') return 'Keep'
  if (price != null && price >= sellMin && tier !== 'Basic land') return 'Sell'
  if (tier === 'Niche') return 'Niche keep'
  return 'Bulk'
}

export interface CommanderUse {
  commander: Commander
  inclusion: number
  synergy: number
  /** inclusion × the commander's deck count */
  estDecks: number
}

export interface CardRating {
  card: number
  qty: number
  price: number | null
  decks: number | null
  rate: number | null
  rank: number | null
  score: number
  tier: Tier
  verdict: Verdict
  /** Commander lists (main pages) that include the card. */
  lists: number
  best: CommanderUse | null
}

/** For each wanted card: every commander whose main EDHREC list includes it. */
export function commanderUses(data: Data, wanted: Set<number>): Map<number, CommanderUse[]> {
  const out = new Map<number, CommanderUse[]>()
  for (const cmd of data.commanders.commanders) {
    for (let k = 0; k < cmd.c.length; k++) {
      const card = cmd.c[k]
      if (!(cmd.src[k] & 1) || !wanted.has(card)) continue
      const inclusion = cmd.i[k] / 1000
      const use = { commander: cmd, inclusion, synergy: cmd.s[k] / 1000, estDecks: inclusion * cmd.decks }
      const list = out.get(card)
      if (list) list.push(use)
      else out.set(card, [use])
    }
  }
  for (const list of out.values()) list.sort((a, b) => b.estDecks - a.estDecks)
  return out
}

export function rateCards(data: Data, qty: Map<number, number>, sellMin: number): CardRating[] {
  const { cards } = data
  const played = new Map<number, number>()
  cards.played.card.forEach((card, k) => played.set(card, k))
  const uses = commanderUses(data, new Set(qty.keys()))

  const out: CardRating[] = []
  for (const [card, n] of qty) {
    const k = played.get(card)
    const decks = k === undefined ? null : cards.played.decks[k]
    const potential = k === undefined ? 0 : cards.played.potential[k]
    const rate = decks != null && potential > 0 ? decks / potential : null
    const price = cards.eur[card] == null ? null : cards.eur[card]! / 100
    const tier = tierOf(rate, cards.type[card] === data.basicType)
    const u = uses.get(card) ?? []
    out.push({
      card,
      qty: n,
      price,
      decks,
      rate,
      rank: k === undefined ? null : cards.played.rank[k],
      score: tier === 'Basic land' ? 0 : playScore(rate),
      tier,
      verdict: verdictOf(tier, price, sellMin),
      lists: u.length,
      best: u[0] ?? null,
    })
  }
  return out
}
