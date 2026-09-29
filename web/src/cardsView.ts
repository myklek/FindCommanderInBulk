import type { Collection } from './collection'
import type { Data } from './data'
import {
  commanderUses, DEFAULT_OPTIONS, rateCards, TIERS, VERDICTS,
  type CardRating, type RatingOptions, type Tier, type Verdict,
} from './ratings'
import { parseNumberBox } from './score'

type SortKey = 'name' | 'qty' | 'price' | 'value' | 'rate' | 'decks' | 'lists' | 'score'
const SORT_ASC: Record<SortKey, boolean> = {
  name: true, qty: false, price: false, value: false, rate: false, decks: false, lists: false, score: false,
}
const PAGE = 100

export interface CardsViewContext {
  data: () => Data | null
  collection: () => Collection | null
  openCommander: (slug: string) => void
  esc: (s: string) => string
  eur: (v: number) => string
  pips: (ci: string) => string
  priceCell: (data: Data, idx: number) => string
}

const TIER_HELP: Record<Tier, string> = {
  Staple: 'in 5%+ of the decks that could play it',
  Playable: 'in 1–5% of eligible decks',
  Niche: 'in 0.1–1% of eligible decks',
  Fringe: 'under 0.1% of eligible decks',
  Unplayed: 'not in EDHREC’s ranking of played cards',
  'Basic land': 'basic lands are not rated',
}

/** EDHREC's card URL slug, e.g. "Urza's Saga" → "urzas-saga" (front face for double-faced cards). */
export function edhrecSlug(name: string): string {
  return name
    .split(' // ')[0]
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’,.!?:"]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

export function initCardsView(root: HTMLElement, ctx: CardsViewContext) {
  const { esc, eur } = ctx
  const state = {
    sort: 'score' as SortKey,
    asc: false,
    query: '',
    tier: '' as Tier | '',
    verdict: '' as Verdict | '',
    opts: { ...DEFAULT_OPTIONS } as RatingOptions,
    showLands: true,
    shown: PAGE,
    ratings: null as CardRating[] | null,
  }

  root.innerHTML = `
    <section class="controls">
      <input type="search" id="card-q" placeholder="Search card…" />
      <label>Tier
        <select id="card-tier"><option value="">All</option>${TIERS.map((t) => `<option>${t}</option>`).join('')}</select>
      </label>
      <label>Suggestion
        <select id="card-verdict"><option value="">All</option>${VERDICTS.map((v) => `<option>${v}</option>`).join('')}</select>
      </label>
      <label title="Cards that are rarely played but worth at least this much are suggested for selling; cheaper ones are bulk.">
        Sell if worth at least €
        <input type="text" id="sell-min" inputmode="decimal" size="5" autocomplete="off" />
      </label>
      <label title="Never suggest selling a card that some commander plays in at least this share of its decks. Empty = off.">
        Key card if a commander plays it in ≥
        <input type="text" id="key-min" inputmode="decimal" size="4" autocomplete="off" /> %
      </label>
      <label class="check" title="Untick to leave all lands, basic or not, out of the table and the totals.">
        <input type="checkbox" id="show-lands" /> Show lands
      </label>
    </section>
    <div id="card-totals" class="totals"></div>
    <p class="hint" id="card-empty">Upload your ManaBox CSV(s) to rate every card by how much it is played in Commander.</p>
    <div class="table-wrap">
      <table id="card-table">
        <thead><tr>
          <th data-sort="name">Card</th>
          <th>Type</th>
          <th data-sort="qty" class="num">Qty</th>
          <th data-sort="price" class="num">Price</th>
          <th data-sort="value" class="num" title="Price × quantity">Value</th>
          <th data-sort="rate" class="num" title="Share of EDHREC decks (that could play it) that do">Play rate</th>
          <th data-sort="decks" class="num" title="EDHREC decks playing it, past 2 years">Decks</th>
          <th data-sort="lists" class="num" title="Commanders (of those crawled) whose EDHREC list includes it">Commanders</th>
          <th>Best commander</th>
          <th data-sort="score" class="num" title="0–100, log scale of play rate">Score</th>
          <th>Suggestion</th>
        </tr></thead>
        <tbody></tbody>
      </table>
    </div>
    <button type="button" id="card-more" class="more" hidden>Show more</button>
  `
  const q = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!

  function ratings(): CardRating[] {
    const data = ctx.data()
    const col = ctx.collection()
    if (!data || !col) return []
    state.ratings ??= rateCards(data, col.qty, state.opts)
    if (state.showLands) return state.ratings
    return state.ratings.filter((r) => data.cards.type[r.card] !== data.landType && data.cards.type[r.card] !== data.basicType)
  }

  function sortValue(r: CardRating, key: SortKey, data: Data): number | string {
    switch (key) {
      case 'name': return data.cards.name[r.card]
      case 'qty': return r.qty
      case 'price': return r.price ?? -1
      case 'value': return (r.price ?? 0) * r.qty
      case 'rate': return r.rate ?? -1
      case 'decks': return r.decks ?? -1
      case 'lists': return r.lists
      case 'score': return r.score + (r.rate ?? 0) // rate breaks ties within a score
    }
  }

  function visible(): CardRating[] {
    const data = ctx.data()!
    const text = state.query.trim().toLowerCase()
    const rows = ratings().filter((r) =>
      (!state.tier || r.tier === state.tier) &&
      (!state.verdict || r.verdict === state.verdict) &&
      (!text || data.cards.name[r.card].toLowerCase().includes(text)))
    const dir = state.asc ? 1 : -1
    return rows.sort((a, b) => {
      const va = sortValue(a, state.sort, data)
      const vb = sortValue(b, state.sort, data)
      const cmp = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number)
      return cmp * dir || data.cards.name[a.card].localeCompare(data.cards.name[b.card])
    })
  }

  function renderTotals() {
    const all = ratings()
    const el = q('#card-totals')
    if (!all.length) {
      el.innerHTML = ''
      return
    }
    el.innerHTML = VERDICTS.map((v) => {
      const rs = all.filter((r) => r.verdict === v)
      const copies = rs.reduce((n, r) => n + r.qty, 0)
      const value = rs.reduce((n, r) => n + (r.price ?? 0) * r.qty, 0)
      return `<button type="button" class="total verdict-${v.replace(' ', '-')}" data-verdict="${v}" aria-pressed="${state.verdict === v}">
        <strong>${v}</strong><span>${rs.length.toLocaleString()} cards · ${copies.toLocaleString()} copies · ${eur(value)}</span></button>`
    }).join('')
  }

  function render() {
    const data = ctx.data()
    const has = !!(data && ctx.collection())
    q('#card-empty').hidden = has
    renderTotals()
    if (!data || !has) {
      q('#card-table tbody').innerHTML = ''
      q('#card-more').hidden = true
      return
    }
    const rows = visible()
    q('#card-table tbody').innerHTML = rows.slice(0, state.shown).map((r) => {
      const name = data.cards.name[r.card]
      const b = r.best
      const best = b
        ? `<button type="button" class="link small" data-cmd="${esc(b.commander.slug)}" data-cards="${b.commander.cmd.join(',')}">${esc(b.commander.name)}</button>
           <span class="muted small">${Math.round(b.inclusion * 100)}%</span>`
        : '<span class="muted">—</span>'
      return `<tr data-card="${r.card}">
        <td><button type="button" class="link" data-cards="${r.card}">${esc(name)}</button></td>
        <td class="muted small">${esc(data.cards.types[data.cards.type[r.card]])}</td>
        <td class="num">${r.qty}</td>
        <td class="num">${ctx.priceCell(data, r.card)}</td>
        <td class="num">${r.price == null ? '' : eur(r.price * r.qty)}</td>
        <td class="num">${r.rate == null ? '<span class="muted">—</span>' : fmtRate(r.rate)}</td>
        <td class="num">${r.decks == null ? '<span class="muted">—</span>' : r.decks.toLocaleString()}</td>
        <td class="num">${r.lists || '<span class="muted">0</span>'}</td>
        <td>${best}</td>
        <td class="num"><span class="score"><span style="width:${r.score}%"></span></span> ${r.score}</td>
        <td><span class="verdict verdict-${r.verdict.replace(' ', '-')}" title="${esc(verdictHelp(r))}">${r.verdict}</span></td>
      </tr>`
    }).join('')
    const more = q('#card-more')
    more.hidden = rows.length <= state.shown
    more.textContent = `Show more (${rows.length - state.shown} left)`
    root.querySelectorAll<HTMLElement>('th[data-sort]').forEach((th) => {
      th.dataset.active = th.dataset.sort === state.sort ? (state.asc ? 'asc' : 'desc') : ''
    })
  }

  function verdictHelp(r: CardRating): string {
    const tier = `${r.tier}: ${TIER_HELP[r.tier]}`
    if (r.verdict !== 'Key card' || !r.key) return tier
    return `Key card: played in ${Math.round(r.key.inclusion * 100)}% of ${r.key.commander.name} decks. ${tier}`
  }

  function fmtRate(rate: number): string {
    return rate >= 0.1 ? `${(rate * 100).toFixed(0)}%` : rate >= 0.01 ? `${(rate * 100).toFixed(1)}%` : `${(rate * 100).toFixed(2)}%`
  }

  function openCard(card: number) {
    const data = ctx.data()!
    const r = ratings().find((x) => x.card === card)
    if (!r) return
    const name = data.cards.name[card]
    const uses = commanderUses(data, new Set([card])).get(card) ?? []
    const dlg = document.querySelector<HTMLDialogElement>('#detail')!
    dlg.innerHTML = `
      <div class="detail-head">
        <div>
          <h2><span class="hoverable" data-cards="${card}">${esc(name)}</span></h2>
          <p class="sub">${esc(data.cards.types[data.cards.type[card]])} · you own ${r.qty} ·
            <a href="https://edhrec.com/cards/${edhrecSlug(name)}" target="_blank" rel="noopener">EDHREC</a> ·
            <a href="https://scryfall.com/search?q=${encodeURIComponent(`!"${name}"`)}" target="_blank" rel="noopener">Scryfall</a></p>
        </div>
        <button type="button" class="close" aria-label="Close">×</button>
      </div>
      <div class="tiles">
        <div class="tile"><span>Suggestion</span><strong>${r.verdict}</strong></div>
        <div class="tile"><span>Tier</span><strong>${r.tier}</strong></div>
        <div class="tile"><span>Play rate</span><strong>${r.rate == null ? '—' : fmtRate(r.rate)}</strong></div>
        <div class="tile"><span>Price</span><strong>${ctx.priceCell(data, card)}</strong></div>
      </div>
      <p class="muted small">${esc(verdictHelp(r))}.
        ${r.decks != null ? `${r.decks.toLocaleString()} decks on EDHREC, rank #${r.rank?.toLocaleString()}${data.cards.type[card] === data.landType ? ' among lands' : ''}.` : ''}</p>
      <h3>Commanders that play it (${uses.length})</h3>
      ${uses.length ? `<table class="cards"><thead><tr><th>Commander</th><th>Colors</th><th class="num">Commander decks</th>
          <th class="num">Played in</th><th class="num">Synergy</th></tr></thead><tbody>
        ${uses.slice(0, 25).map((u) => `<tr>
          <td><button type="button" class="link" data-cmd="${esc(u.commander.slug)}" data-cards="${u.commander.cmd.join(',')}">${esc(u.commander.name)}</button></td>
          <td class="nowrap">${ctx.pips(u.commander.ci)}</td>
          <td class="num">${u.commander.decks.toLocaleString()}</td>
          <td class="num">${Math.round(u.inclusion * 100)}%</td>
          <td class="num">${Math.round(u.synergy * 100)}%</td></tr>`).join('')}
        </tbody></table>${uses.length > 25 ? `<p class="muted small">…and ${uses.length - 25} more.</p>` : ''}`
        : '<p class="muted">Not in any crawled commander’s EDHREC list.</p>'}`
    dlg.querySelector<HTMLButtonElement>('.close')!.onclick = () => dlg.close()
    dlg.querySelectorAll<HTMLElement>('[data-cmd]').forEach((b) => {
      b.onclick = () => ctx.openCommander(b.dataset.cmd!)
    })
    if (!dlg.open) dlg.showModal()
    dlg.scrollTop = 0
  }

  // ---- wiring ----
  q<HTMLInputElement>('#card-q').oninput = (e) => {
    state.query = (e.target as HTMLInputElement).value
    state.shown = PAGE
    render()
  }
  q<HTMLSelectElement>('#card-tier').onchange = (e) => {
    state.tier = (e.target as HTMLSelectElement).value as Tier | ''
    state.shown = PAGE
    render()
  }
  const verdictSelect = q<HTMLSelectElement>('#card-verdict')
  verdictSelect.onchange = () => {
    state.verdict = verdictSelect.value as Verdict | ''
    state.shown = PAGE
    render()
  }
  q('#card-totals').onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-verdict]')
    if (!b) return
    const v = b.dataset.verdict as Verdict
    state.verdict = state.verdict === v ? '' : v
    verdictSelect.value = state.verdict
    state.shown = PAGE
    render()
  }
  /** A setting box that changes the suggestions; remembered per browser. */
  const bindBox = (sel: string, storeKey: string, fallback: string, set: (v: number | null) => void) => {
    const input = q<HTMLInputElement>(sel)
    try { input.value = localStorage.getItem(storeKey) ?? fallback } catch { input.value = fallback }
    let timer = 0
    const apply = () => {
      const v = parseNumberBox(input.value)
      input.classList.toggle('invalid', v === 'invalid')
      if (v === 'invalid') return
      set(v)
      try { localStorage.setItem(storeKey, input.value) } catch { /* storage unavailable */ }
      state.ratings = null
      render()
    }
    apply()
    input.oninput = () => {
      clearTimeout(timer)
      timer = window.setTimeout(apply, 250)
    }
  }
  bindBox('#sell-min', 'fcib.sellMin', '1', (v) => (state.opts.sellMin = v ?? Infinity)) // empty: never suggest selling
  bindBox('#key-min', 'fcib.keyMin', '50', (v) => (state.opts.keyMin = v))
  /** A remembered checkbox. */
  const bindCheck = (sel: string, storeKey: string, fallback: boolean, set: (v: boolean) => void) => {
    const input = q<HTMLInputElement>(sel)
    try {
      const saved = localStorage.getItem(storeKey)
      input.checked = saved == null ? fallback : saved === '1'
    } catch { input.checked = fallback }
    set(input.checked)
    input.onchange = () => {
      set(input.checked)
      try { localStorage.setItem(storeKey, input.checked ? '1' : '0') } catch { /* storage unavailable */ }
      state.shown = PAGE
      render()
    }
  }
  bindCheck('#show-lands', 'fcib.showLands', true, (v) => (state.showLands = v))
  root.querySelectorAll<HTMLElement>('th[data-sort]').forEach((th) => {
    th.onclick = () => {
      const key = th.dataset.sort as SortKey
      state.asc = state.sort === key ? !state.asc : SORT_ASC[key]
      state.sort = key
      state.shown = PAGE
      render()
    }
  })
  q('#card-table tbody').onclick = (e) => {
    const t = e.target as HTMLElement
    const cmd = t.closest<HTMLElement>('[data-cmd]')
    if (cmd) return ctx.openCommander(cmd.dataset.cmd!)
    const tr = t.closest<HTMLElement>('tr[data-card]')
    if (tr) openCard(Number(tr.dataset.card))
  }
  q('#card-more').onclick = () => {
    state.shown += PAGE
    render()
  }

  return {
    /** Data or collection changed: drop cached ratings and redraw. */
    refresh() {
      state.ratings = null
      if (!root.hidden) render()
    },
    show() {
      render()
    },
  }
}
