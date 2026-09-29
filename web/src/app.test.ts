import { describe, expect, it } from 'vitest'
import { matchRows, mergeCollections } from './collection'
import { commanderUses, DEFAULT_OPTIONS, playScore, rateCards, tierOf, verdictOf } from './ratings'
import { buildNameIndex, type CardsData, type Commander, type Data } from './data'
import { norm } from './names'
import { applyFilters, deckPlan, listCards, parseNumberBox, roleCoverage, scoreCommander, weight } from './score'

describe('norm (mirrors crawler/fcib/names.py)', () => {
  it('strips accents, ligatures, curly quotes', () => {
    expect(norm('Lim-Dûl the Necromancer')).toBe('lim-dul the necromancer')
    expect(norm('Æther Vial')).toBe('aether vial')
    expect(norm('Urza’s Saga')).toBe("urza's saga")
  })
  it('unifies split separators', () => {
    expect(norm('Fire / Ice')).toBe('fire // ice')
    expect(norm('Fire  //  Ice')).toBe('fire // ice')
  })
})

// Types: 0 Creature, 1 Land, 2 Instant, 3 Basic
const cards: CardsData = {
  types: ['Creature', 'Land', 'Instant', 'Basic'],
  roles: ['ramp', 'draw'],
  name: ['Commander A', 'Sol Ring', 'Niche Synergy', 'Fire // Ice', 'Command Tower', 'Pricey', 'Unpriced', 'Dirge Bat'],
  type: [0, 0, 0, 2, 1, 0, 0, 0],
  ci: ['', '', '', 'R', '', '', '', 'B'],
  eur: [500, 100, 50, 20, 30, 10000, null, 40],
  est: [0, 0, 0, 0, 0, 0, 0, 0],
  roles_mask: [0, 1, 2, 3, 0, 0, 0, 0],
  img: [null, null, null, null, null, null, null, null],
  // Sol Ring 80%, Niche 0.5%, Pricey 0.02%; others unranked
  played: { card: [1, 2, 5], decks: [800, 5, 2], potential: [1000, 1000, 10000], rank: [1, 2, 3] },
  alt: { 'Battra, Dark Destroyer': 7 },
}

function data(): Data {
  return { cards, printings: { aaaaaaaaaaaa: 2, bbbbbbbbbbbb: -1 }, commanders: {} as never, nameIndex: buildNameIndex(cards), landType: 1, basicType: 3 }
}

describe('matchRows', () => {
  const rows = [
    { Name: 'Whatever', 'Scryfall ID': 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', Quantity: '2', 'Set code': 'x' },
    { Name: 'Treasure', 'Scryfall ID': 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb', Quantity: '3', 'Set code': 'tx' },
    { Name: 'Fire', 'Scryfall ID': '', Quantity: '1', 'Set code': 'x' },
    { Name: 'Battra, Dark Destroyer', 'Scryfall ID': '', Quantity: '1', 'Set code': 'x' },
    { Name: 'Nonexistent Card', 'Scryfall ID': 'cccccccc-0000-0000-0000-000000000000', Quantity: '4', 'Set code': 'zzz' },
  ]
  it('matches by printing id, then face / flavor name, and reports the rest', () => {
    const col = matchRows(rows, data())
    expect([...col.owned].sort()).toEqual([2, 3, 7])
    expect(col.ignored).toBe(3)
    expect(col.cardCount).toBe(11)
    expect(col.unmatched).toEqual([{ name: 'Nonexistent Card', set: 'zzz', qty: 4 }])
  })
  it('counts copies per card', () => {
    const col = matchRows(rows, data())
    expect(col.qty.get(2)).toBe(2)
    expect(col.qty.get(3)).toBe(1)
  })
  it('merges several uploads', () => {
    const a = matchRows(rows.slice(0, 3), data(), 'a.csv')
    const b = matchRows([...rows.slice(2), rows[4]], data(), 'b.csv')
    const m = mergeCollections([a, b])
    expect(m.fileName).toBe('a.csv + b.csv')
    expect([...m.owned].sort()).toEqual([2, 3, 7])
    expect(m.cardCount).toBe(a.cardCount + b.cardCount)
    expect(m.qty.get(7)).toBe(1)
    expect(m.qty.get(3)).toBe(2) // Fire in both files
    expect(m.unmatched).toEqual([{ name: 'Nonexistent Card', set: 'zzz', qty: 8 }])
  })
  it('requires a Name column', () => {
    expect(() => matchRows([{ Foo: 'x' }], data())).toThrow(/Name/)
  })
})

const cmd: Commander = {
  slug: 'a', name: 'Commander A', decks: 5000, rank: 1, ci: '', cmd: [0],
  c: [1, 2, 3, 4, 5, 6],
  s: [-20, 600, 100, 0, 50, 50],
  i: [900, 400, 300, 800, 50, 50],
  src: [1, 1, 3, 1, 2, 1],
  sec: [0, 0, 0, 0, 0, 0],
}
const types = { land: 1, basic: 3 }

describe('scoring', () => {
  it('weights synergy over staples', () => {
    expect(weight(0.6, 0.4)).toBeGreaterThan(weight(-0.02, 0.9))
  })

  it('synergy % rewards owning the niche card more than the staple', () => {
    const niche = scoreCommander(cmd, cards, new Set([2]), 'both', types)
    const staple = scoreCommander(cmd, cards, new Set([1]), 'both', types)
    expect(niche.synPct).toBeGreaterThan(staple.synPct)
    expect(niche.rawPct).toBeCloseTo(staple.rawPct)
  })

  it('scope filters by source page', () => {
    expect(listCards(cmd, new Set(), 'main').map((l) => l.card).sort()).toEqual([1, 2, 3, 4, 6])
    expect(listCards(cmd, new Set(), 'budget').map((l) => l.card).sort()).toEqual([3, 5])
  })

  it('costs: owned cards are free, lands skipped in deck plan, unknown prices counted', () => {
    const s = scoreCommander(cmd, cards, new Set([1]), 'main', types)
    // missing main-page cards: Niche 0.50 + Fire//Ice 0.20 + Command Tower 0.30 + Unpriced ? ; commander 5.00
    expect(s.fullCost).toBeCloseTo(6.0)
    expect(s.unknownPrices).toBe(1)
    // deck plan buys nonland missing cards only: Niche + Fire//Ice + Unpriced (0) + commander
    expect(s.deckCost).toBeCloseTo(5.7)
    expect(s.cmdOwned).toBe(false)
    const plan = deckPlan(cmd, listCards(cmd, new Set([1]), 'main'), cards, types)
    expect(plan.slots).toBe(63)
    expect(plan.have.map((l) => l.card)).toEqual([1])
    expect(plan.shortfall).toBe(63 - 4)
  })

  it('role coverage counts owned vs total per role', () => {
    const cov = roleCoverage(listCards(cmd, new Set([1, 3]), 'both'), cards)
    expect(cov).toEqual([{ owned: 2, total: 2 }, { owned: 1, total: 2 }])
  })
})

describe('filters', () => {
  it('parses the price box', () => {
    expect(parseNumberBox('')).toBeNull()
    expect(parseNumberBox('  ')).toBeNull()
    expect(parseNumberBox('10')).toBe(10)
    expect(parseNumberBox('2,5')).toBe(2.5)
    expect(parseNumberBox('0')).toBe(0)
    expect(parseNumberBox('10+')).toBe('invalid')
    expect(parseNumberBox('-1')).toBe('invalid')
    expect(parseNumberBox('-5', true)).toBe(-5)
  })

  it('drops only missing, priced cards above the max', () => {
    // Pricey (idx 5, €100) is missing; Sol Ring (idx 1, €1) owned; Unpriced (idx 6) missing
    const list = listCards(cmd, new Set([1]), 'both')
    const { kept, excluded } = applyFilters(list, cards, { maxPrice: 0.5, minSynergy: null })
    expect(excluded.map((l) => l.card)).toEqual([5])
    expect(kept.map((l) => l.card)).toContain(1) // owned €1 card stays
    expect(kept.map((l) => l.card)).toContain(6) // unknown price stays
  })

  it('changes scores and costs', () => {
    const base = scoreCommander(cmd, cards, new Set([1]), 'both', types)
    const cut = scoreCommander(cmd, cards, new Set([1]), 'both', types, { maxPrice: 50, minSynergy: null })
    expect(cut.total).toBe(base.total - 1)
    expect(cut.excluded).toBe(1)
    expect(cut.excludedCost).toBeCloseTo(100)
    expect(cut.fullCost).toBeCloseTo(base.fullCost - 100)
    expect(cut.rawPct).toBeGreaterThan(base.rawPct)
  })

  it('drops low-synergy cards, owned ones included', () => {
    // synergy %: Sol Ring -2 (owned), Niche 60, Fire//Ice 10, Command Tower 0, Pricey 5, Unpriced 5
    const list = listCards(cmd, new Set([1]), 'both')
    const { kept, excluded } = applyFilters(list, cards, { maxPrice: null, minSynergy: 6 })
    expect(excluded.map((l) => l.card).sort()).toEqual([1, 4, 5, 6])
    expect(kept.map((l) => l.card).sort()).toEqual([2, 3])
    const s = scoreCommander(cmd, cards, new Set([1]), 'both', types, { maxPrice: null, minSynergy: 6 })
    expect(s.owned).toBe(0)
    expect(s.excludedCost).toBeCloseTo(0.3 + 100) // owned Sol Ring not counted
  })

  it('combines both filters', () => {
    const { excluded } = applyFilters(listCards(cmd, new Set(), 'both'), cards, { maxPrice: 0.4, minSynergy: 50 })
    // everything but Niche (60%, €0.50) fails synergy; Niche fails price
    expect(excluded.length).toBe(6)
  })
})

describe('card ratings', () => {
  it('scores play rate on a log scale', () => {
    expect(playScore(null)).toBe(0)
    expect(playScore(0.0005)).toBe(0)
    expect(playScore(0.005)).toBe(33)
    expect(playScore(0.05)).toBe(67)
    expect(playScore(0.8)).toBe(100)
  })

  it('tiers and verdicts', () => {
    expect(tierOf(0.2, false)).toBe('Staple')
    expect(tierOf(0.02, false)).toBe('Playable')
    expect(tierOf(0.002, false)).toBe('Niche')
    expect(tierOf(0.0002, false)).toBe('Fringe')
    expect(tierOf(null, false)).toBe('Unplayed')
    expect(tierOf(0.9, true)).toBe('Basic land')
    expect(verdictOf('Staple', 50, 1)).toBe('Keep')
    expect(verdictOf('Niche', 0.2, 1)).toBe('Niche keep')
    expect(verdictOf('Niche', 3, 1)).toBe('Sell')
    expect(verdictOf('Unplayed', 0.1, 1)).toBe('Bulk')
    expect(verdictOf('Fringe', null, 1)).toBe('Bulk')
    expect(verdictOf('Basic land', 5, 1)).toBe('Bulk')
    expect(verdictOf('Fringe', 30, 1, true)).toBe('Key card')
    expect(verdictOf('Staple', 30, 1, true)).toBe('Keep')
    expect(verdictOf('Basic land', 1, 1, true)).toBe('Bulk')
  })

  it('rates a collection with commander usage', () => {
    const d = { ...data(), commanders: { meta: {} as never, sections: [], commanders: [cmd] } }
    const uses = commanderUses(d, new Set([2, 5]))
    expect(uses.get(2)?.[0].inclusion).toBeCloseTo(0.4)
    expect(uses.has(5)).toBe(false) // Pricey is only on the budget page
    const r = rateCards(d, new Map([[1, 3], [2, 1], [5, 1], [7, 2]]), { ...DEFAULT_OPTIONS, keyMin: null })
    const by = new Map(r.map((x) => [x.card, x]))
    expect(by.get(1)).toMatchObject({ qty: 3, tier: 'Staple', verdict: 'Keep', lists: 1 })
    expect(by.get(2)).toMatchObject({ tier: 'Niche', verdict: 'Niche keep', score: 33 })
    expect(by.get(5)).toMatchObject({ tier: 'Fringe', verdict: 'Sell', price: 100 })
    expect(by.get(7)).toMatchObject({ tier: 'Unplayed', verdict: 'Bulk', decks: null, best: null })
  })

  it('never suggests selling a card a commander depends on', () => {
    // Niche (idx 2) is in 40% of the commander's decks; Pricey is budget-only
    const d = { ...data(), commanders: { meta: {} as never, sections: [], commanders: [cmd] } }
    const qty = new Map([[2, 1]])
    const cheapSell = 0.1 // Niche costs €0.50, so without the key rule it would be "Sell"
    const opts = (keyMin: number | null) => ({ ...DEFAULT_OPTIONS, sellMin: cheapSell, keyMin })
    expect(rateCards(d, qty, opts(null))[0].verdict).toBe('Sell')
    expect(rateCards(d, qty, opts(50))[0].verdict).toBe('Sell') // 40% < 50%
    const r = rateCards(d, qty, opts(40))[0]
    expect(r.verdict).toBe('Key card')
    expect(r.key?.commander.slug).toBe('a')
  })

  it('never suggests selling lands when keepLands is on', () => {
    // Command Tower (idx 4, type Land, €0.30) is unranked here, so it would be Sell at a €0.10 threshold
    const d = { ...data(), commanders: { meta: {} as never, sections: [], commanders: [cmd] } }
    const qty = new Map([[4, 1]])
    const opts = { sellMin: 0.1, keyMin: null, keepLands: true }
    expect(rateCards(d, qty, opts)[0].verdict).toBe('Bulk')
    expect(rateCards(d, qty, { ...opts, keepLands: false })[0].verdict).toBe('Sell')
    expect(verdictOf('Fringe', 5, 1, false, false)).toBe('Bulk')
    expect(verdictOf('Niche', 5, 1, false, false)).toBe('Niche keep')
  })
})
