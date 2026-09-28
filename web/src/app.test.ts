import { describe, expect, it } from 'vitest'
import { matchRows, mergeCollections } from './collection'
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
  it('merges several uploads', () => {
    const a = matchRows(rows.slice(0, 3), data(), 'a.csv')
    const b = matchRows([...rows.slice(2), rows[4]], data(), 'b.csv')
    const m = mergeCollections([a, b])
    expect(m.fileName).toBe('a.csv + b.csv')
    expect([...m.owned].sort()).toEqual([2, 3, 7])
    expect(m.cardCount).toBe(a.cardCount + b.cardCount)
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
