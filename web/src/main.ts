import './style.css'
import { matchRows, mergeCollections, parseCsv, type Collection } from './collection'
import { initCardsView } from './cardsView'
import { fetchMeta, imageUrl, loadData, type Commander, type Data } from './data'
import { norm } from './names'
import {
  applyFilters, DEFAULT_DECK, deckPlan, listCards, ownedPool, parseNumberBox, QUOTA_ROLES, roleCoverage, scoreCommander,
  type DeckOptions, type DeckPlan, type Filters, type ListCard, type OwnedPool, type PlanCard, type QuotaRole, type Scope, type Score,
} from './score'

type SortKey = 'syn' | 'raw' | 'quality' | 'deck' | 'full' | 'decks' | 'name' | 'owned'
const SORT_ASC: Record<SortKey, boolean> = { syn: false, raw: false, quality: false, deck: true, full: true, decks: false, name: true, owned: false }
const PAGE = 100
const STORE_KEY = 'fcib.collection.v1'
const COLORS = ['W', 'U', 'B', 'R', 'G'] as const

interface Row {
  c: Commander
  s: Score
}

const state = {
  data: null as Data | null,
  collection: null as Collection | null,
  scope: 'both' as Scope,
  sort: 'syn' as SortKey,
  asc: false,
  query: '',
  colors: new Set<string>(),
  ownedOnly: false,
  minOwned: null as number | null,
  shown: PAGE,
  rows: [] as Row[],
  filters: { maxPrice: null, minSynergy: null } as Filters,
  deck: { ...DEFAULT_DECK, quotas: { ...DEFAULT_DECK.quotas } } as DeckOptions,
  pool: undefined as OwnedPool | undefined,
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const eur = (v: number) => `€${v.toFixed(2)}`
const pct = (v: number) => `${v.toFixed(1)}%`

document.querySelector<HTMLDivElement>('#app')!.innerHTML = `
  <header>
    <div>
      <h1>Find Commander in Bulk</h1>
      <p class="sub" id="meta">Loading card data…</p>
    </div>
    <label class="upload" id="drop">
      <input type="file" id="file" accept=".csv,text/csv" multiple hidden />
      <span id="upload-label">Upload ManaBox CSV(s)</span>
    </label>
  </header>
  <section id="summary" class="summary" hidden></section>
  <nav class="tabs" role="tablist">
    <button type="button" role="tab" data-view="commanders" aria-selected="true">Commanders</button>
    <button type="button" role="tab" data-view="cards" aria-selected="false">My cards</button>
  </nav>
  <div id="view-commanders">
  <section class="controls">
    <label>Rank by
      <select id="rank">
        <option value="syn">Synergy-weighted % owned</option>
        <option value="raw">Raw % owned</option>
        <option value="quality">Best deck you can build</option>
        <option value="deck">Cheapest to build a deck</option>
        <option value="full">Cheapest to complete full list</option>
      </select>
    </label>
    <label>Card list
      <select id="scope">
        <option value="both">Main + budget</option>
        <option value="main">Main page</option>
        <option value="budget">Budget page</option>
      </select>
    </label>
    <div class="pips" id="colors" title="Only commanders playable within the selected colors">
      ${COLORS.map((c) => `<button type="button" class="pip pip-${c}" data-color="${c}" aria-pressed="false">${c}</button>`).join('')}
    </div>
    <input type="search" id="q" placeholder="Search commander…" />
    <label title="Missing cards priced above this are left out of every list: scores, deck plan and costs. Cards you own always count.">
      Ignore missing cards above €
      <input type="text" id="price" inputmode="decimal" placeholder="e.g. 10" size="6" autocomplete="off" />
    </label>
    <label title="Cards with lower EDHREC synergy are left out of every list, including cards you own (e.g. 0 drops negative-synergy staples).">
      Ignore cards with synergy below
      <input type="text" id="min-syn" inputmode="decimal" placeholder="e.g. 10" size="5" autocomplete="off" /> %
    </label>
    <label title="Hide commanders with fewer owned cards in their list (counted after the filters above).">
      Min owned cards
      <input type="text" id="min-owned" inputmode="numeric" placeholder="e.g. 30" size="4" autocomplete="off" />
    </label>
    <label class="check"><input type="checkbox" id="owned-only" /> Commander owned</label>
  </section>
  <section class="controls deck-controls" aria-label="Deck template">
    <strong class="small">Deck</strong>
    <label title="Nonland cards beside a single commander (a partner takes one). The rest of the 100 are lands.">
      Nonland cards <input type="text" id="nonland" inputmode="numeric" size="3" autocomplete="off" />
    </label>
    ${QUOTA_ROLES.map((r) => `<label title="Minimum ${r} cards, filled before the other slots">${r === 'wipe' ? 'Wipes' : r[0].toUpperCase() + r.slice(1)}
      <input type="text" id="quota-${r}" inputmode="numeric" size="2" autocomplete="off" /></label>`).join('')}
    <label title="Spend up to this on the deck (commander included): missing cards are bought by value per euro, and money left over upgrades your weakest cards. Empty = cheapest deck.">
      Budget € <input type="text" id="budget" inputmode="decimal" placeholder="none" size="5" autocomplete="off" />
    </label>
    <label class="check" title="Owned cards in the commander's colors that are not on its EDHREC list, but played in at least 1% of decks overall, can fill slots.">
      <input type="checkbox" id="generics" /> Use other owned staples
    </label>
  </section>
  <p class="hint" id="empty">Upload a ManaBox CSV export of your bulk to score every commander against it.</p>
  <div class="table-wrap">
    <table id="table">
      <thead><tr>
        <th>#</th>
        <th data-sort="name">Commander</th>
        <th>Colors</th>
        <th data-sort="decks" class="num">Decks</th>
        <th data-sort="syn" class="num">Synergy %</th>
        <th data-sort="raw" class="num">Owned %</th>
        <th data-sort="owned" class="num">Owned</th>
        <th data-sort="quality" class="num" title="How close the deck from your bulk (plus what the budget buys, if set) comes to the best deck its EDHREC list allows, by how often each card is played">Quality</th>
        <th data-sort="deck" class="num" title="Buy the rest of the deck: role quotas first, owned cards first, lands free">Deck cost</th>
        <th data-sort="full" class="num" title="Buy every missing card of the list">Full list</th>
      </tr></thead>
      <tbody></tbody>
    </table>
  </div>
  <button type="button" id="more" class="more" hidden>Show more</button>
  </div>
  <div id="view-cards" hidden></div>
  <dialog id="detail"></dialog>
  <footer>
    Card lists and synergy from <a href="https://edhrec.com" target="_blank" rel="noopener">EDHREC</a>;
    card data and EUR prices from <a href="https://scryfall.com" target="_blank" rel="noopener">Scryfall</a>.
    Not affiliated with either.
  </footer>
`

function pips(ci: string): string {
  if (!ci) return '<span class="pip pip-C">C</span>'
  return [...ci].map((c) => `<span class="pip pip-${c}">${c}</span>`).join('')
}

function priceCell(data: Data, idx: number): string {
  const v = data.cards.eur[idx]
  if (v == null) return '<span class="muted" title="No price on Scryfall">?</span>'
  const approx = data.cards.est[idx] ? '<span title="Estimated from USD">~</span>' : ''
  return approx + eur(v / 100)
}

// ---- scoring & table ----------------------------------------------------------

const cardsView = initCardsView(document.querySelector<HTMLElement>('#view-cards')!, {
  data: () => state.data,
  collection: () => state.collection,
  openCommander: (slug) => openDetail(slug),
  esc,
  eur,
  pips,
  priceCell,
})

function showView(view: 'commanders' | 'cards') {
  $('#view-commanders').hidden = view !== 'commanders'
  $('#view-cards').hidden = view !== 'cards'
  document.querySelectorAll<HTMLElement>('.tabs [data-view]').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.view === view))
  })
  try { localStorage.setItem('fcib.view', view) } catch { /* storage unavailable */ }
  if (view === 'cards') cardsView.show()
}

/** Data or collection changed: recompute both views. */
function refreshAll() {
  rescore()
  cardsView.refresh()
}

function rescore() {
  const data = state.data!
  const owned = state.collection?.owned ?? new Set<number>()
  const types = { land: data.landType, basic: data.basicType }
  state.pool = ownedPool(data.cards, owned, types)
  state.rows = data.commanders.commanders.map((c) => ({
    c,
    s: scoreCommander(c, data.cards, owned, state.scope, types, state.filters, state.deck, state.pool),
  }))
  render()
}

function sortValue(r: Row, key: SortKey): number | string {
  switch (key) {
    case 'syn': return r.s.synPct
    case 'raw': return r.s.rawPct
    case 'quality': return r.s.quality
    case 'deck': return r.s.deckCost
    case 'full': return r.s.fullCost
    case 'decks': return r.c.decks
    case 'owned': return r.s.owned
    case 'name': return r.c.name
  }
}

function visibleRows(): Row[] {
  const q = state.query.trim().toLowerCase()
  const rows = state.rows.filter((r) => {
    if (q && !r.c.name.toLowerCase().includes(q)) return false
    if (state.ownedOnly && !r.s.cmdOwned) return false
    if (state.minOwned != null && r.s.owned < state.minOwned) return false
    if (state.colors.size && ![...r.c.ci].every((c) => state.colors.has(c))) return false
    return true
  })
  const dir = state.asc ? 1 : -1
  // "Best deck within budget": decks the budget cannot cover sink to the bottom.
  const budgetFirst = state.sort === 'quality' && state.deck.budget != null
  return rows.sort((a, b) => {
    if (budgetFirst && a.s.overBudget !== b.s.overBudget) return a.s.overBudget ? 1 : -1
    const va = sortValue(a, state.sort)
    const vb = sortValue(b, state.sort)
    const cmp = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number)
    return cmp * dir || b.c.decks - a.c.decks
  })
}

function render() {
  const rows = visibleRows()
  const tbody = $('#table tbody')
  tbody.innerHTML = rows
    .slice(0, state.shown)
    .map((r, i) => {
      const s = r.s
      const warn = s.shortfall > 0 ? ` <span class="muted" title="List too short to fill ${s.shortfall} slots">+${s.shortfall}</span>` : ''
      const notes = [
        s.roleShort ? `${s.roleShort} role slots the list cannot fill` : '',
        s.suggestedLands != null && s.suggestedLands - s.lands >= 2 ? `curve wants ~${s.suggestedLands} lands, deck has ${s.lands}` : '',
        s.fixTarget && s.fixers < s.fixTarget / 2 ? `only ${s.fixers} owned dual/fetch lands` : '',
      ].filter(Boolean)
      const flag = notes.length ? ` <span class="warn" title="${esc(notes.join('; '))}">!</span>` : ''
      return `<tr data-slug="${esc(r.c.slug)}">
        <td class="muted">${i + 1}</td>
        <td><button type="button" class="link" data-cards="${r.c.cmd.join(',')}">${esc(r.c.name)}</button>${s.cmdOwned ? ' <span class="badge">owned</span>' : ''}</td>
        <td class="nowrap">${pips(r.c.ci)}</td>
        <td class="num">${r.c.decks.toLocaleString()}</td>
        <td class="num strong">${pct(s.synPct)}</td>
        <td class="num">${pct(s.rawPct)}</td>
        <td class="num">${s.owned}/${s.total}</td>
        <td class="num">${pct(s.quality)}${flag}</td>
        <td class="num${s.overBudget ? ' warn' : ''}"${s.overBudget ? ' title="Over budget"' : ''}>${eur(s.deckCost)}${warn}</td>
        <td class="num">${eur(s.fullCost)}</td>
      </tr>`
    })
    .join('')
  $('#more').hidden = rows.length <= state.shown
  $('#more').textContent = `Show more (${rows.length - state.shown} left)`
  document.querySelectorAll<HTMLElement>('th[data-sort]').forEach((th) => {
    th.dataset.active = th.dataset.sort === state.sort ? (state.asc ? 'asc' : 'desc') : ''
  })
}

function setSort(key: SortKey, asc = SORT_ASC[key]) {
  state.sort = key
  state.asc = asc
  state.shown = PAGE
  if (['syn', 'raw', 'quality', 'deck', 'full'].includes(key)) $<HTMLSelectElement>('#rank').value = key
  render()
}

// ---- collection ---------------------------------------------------------------

function renderSummary() {
  const col = state.collection
  const el = $('#summary')
  $('#empty').hidden = !!col
  if (!col) {
    el.hidden = true
    return
  }
  const unmatchedQty = col.unmatched.reduce((n, u) => n + u.qty, 0)
  el.hidden = false
  el.innerHTML = `
    <span><strong>${esc(col.fileName || 'Collection')}</strong></span>
    <span>${col.cardCount.toLocaleString()} cards</span>
    <span>${col.owned.size.toLocaleString()} unique matched</span>
    ${col.ignored ? `<span class="muted">${col.ignored} tokens/art cards ignored</span>` : ''}
    ${
      col.unmatched.length
        ? `<details><summary class="warn">${unmatchedQty} cards not recognised (${col.unmatched.length} names)</summary>
            <ul class="unmatched">${col.unmatched.map((u) => `<li>${u.qty}× ${esc(u.name)} <span class="muted">${esc(u.set)}</span></li>`).join('')}</ul>
          </details>`
        : '<span class="ok">all cards recognised</span>'
    }
    <button type="button" id="clear" class="link">clear</button>`
  $('#clear').onclick = () => {
    state.collection = null
    try { localStorage.removeItem(STORE_KEY) } catch { /* storage unavailable */ }
    renderSummary()
    refreshAll()
  }
}

function saveCollection(col: Collection) {
  // Store card names, not indices: indices change whenever the data is rebuilt.
  const cards = [...col.qty].map(([i, n]) => [state.data!.cards.name[i], n])
  const { owned: _owned, qty: _qty, ...rest } = col
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...rest, cards }))
  } catch { /* storage full or blocked: the upload still works for this session */ }
}

function restoreCollection(data: Data): Collection | null {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return null
    const saved = JSON.parse(raw)
    // Older saves kept only names (no quantities): count those as 1 copy.
    const entries: [string, number][] = saved.cards ?? (saved.owned as string[]).map((n) => [n, 1])
    const qty = new Map<number, number>()
    for (const [n, c] of entries) {
      const i = data.nameIndex.get(norm(n))
      if (i !== undefined) qty.set(i, (qty.get(i) ?? 0) + c)
    }
    const { cards: _cards, owned: _owned, ...rest } = saved
    return { ...rest, owned: new Set(qty.keys()), qty }
  } catch {
    return null
  }
}

async function handleFiles(files: File[]) {
  if (!files.length) return
  const label = $('#upload-label')
  label.textContent = 'Reading…'
  let current = ''
  try {
    const cols: Collection[] = []
    for (const file of files) {
      current = file.name
      cols.push(matchRows(await parseCsv(file), state.data!, file.name))
    }
    const col = mergeCollections(cols)
    state.collection = col
    saveCollection(col)
    renderSummary()
    refreshAll()
  } catch (e) {
    alert(`Could not read ${current}: ${(e as Error).message}`)
  } finally {
    label.textContent = 'Upload ManaBox CSV(s)'
  }
}

// ---- detail view ----------------------------------------------------------------

function cardRow(data: Data, l: ListCard, extra = ''): string {
  const cards = data.cards
  const name = cards.name[l.card]
  const roles = cards.roles.filter((_, b) => cards.roles_mask[l.card] & (1 << b))
  const src = l.src === 2 ? ' <span class="tag">budget</span>' : ''
  return `<tr>
    <td><a href="https://scryfall.com/search?q=${encodeURIComponent(`!"${name}"`)}" target="_blank" rel="noopener" data-cards="${l.card}">${esc(name)}</a>${src}</td>
    <td class="muted">${esc(cards.types[cards.type[l.card]])}</td>
    <td class="muted small">${roles.join(', ')}</td>
    <td class="num">${Math.round(l.inclusion * 100)}%</td>
    <td class="num">${Math.round(l.synergy * 100)}%</td>
    <td class="num">${priceCell(data, l.card)}</td>
    ${extra}
  </tr>`
}

/** A deck plan card: list cards as usual; generic owned cards show their global play rate. */
function planRow(data: Data, p: PlanCard): string {
  const role = p.forRole ? ' <span class="tag" title="Picked to meet a role quota">role</span>' : ''
  if (p.list) return cardRow(data, p.list).replace('</a>', `</a>${role}`)
  const cards = data.cards
  const name = cards.name[p.card]
  const roles = cards.roles.filter((_, b) => cards.roles_mask[p.card] & (1 << b))
  return `<tr>
    <td><a href="https://scryfall.com/search?q=${encodeURIComponent(`!"${name}"`)}" target="_blank" rel="noopener" data-cards="${p.card}">${esc(name)}</a>
      <span class="tag" title="Not on this commander's EDHREC list; an owned card played in at least 1% of the decks that can">generic</span>${role}</td>
    <td class="muted">${esc(cards.types[cards.type[p.card]])}</td>
    <td class="muted small">${roles.join(', ')}</td>
    <td class="num muted" title="Not on the list">—</td>
    <td class="num muted">—</td>
    <td class="num">${priceCell(data, p.card)}</td>
  </tr>`
}

const ROLE_LABEL: Record<QuotaRole, string> = { ramp: 'Ramp', draw: 'Card draw', removal: 'Removal', wipe: 'Board wipes' }
const CURVE_LABELS = ['≤1', '2', '3', '4', '5', '6', '7+']

function landChips(data: Data, ids: number[]): string {
  return ids.map((i) => `<span class="chip hoverable" data-cards="${i}">${esc(data.cards.name[i])}</span>`).join(' ')
}

function planSection(data: Data, c: Commander, plan: DeckPlan, s: Score): string {
  const generic = plan.have.filter((p) => p.generic).length
  const budget = state.deck.budget
  const many = c.cmd.length > 1 ? 's' : ''
  const roleRows = plan.roles
    .map((r) => `<tr><td>${ROLE_LABEL[r.role]}</td><td class="num">${r.target}</td><td class="num">${r.owned}</td>
      <td class="num">${r.bought || ''}</td><td class="num ${r.short ? 'warn' : 'ok'}">${r.short ? `${r.short} short` : '✓'}</td></tr>`)
    .join('')
  const maxCurve = Math.max(1, ...plan.curve)
  let curve = '<p class="muted small">No mana values in this data export; re-run the crawler build.</p>'
  if (plan.avgMv != null && plan.suggestedLands != null) {
    const diff = plan.suggestedLands - plan.landSlots
    const advice = diff >= 2 ? ' <span class="warn">Consider more lands or a lower curve.</span>'
      : diff <= -3 ? ' <span class="muted">Room for a few more spells.</span>' : ''
    curve = `<div class="curve">${plan.curve
      .map((n, k) => `<div class="col" title="${n} cards at mana value ${CURVE_LABELS[k]}"><span class="small">${n || ''}</span><div style="height:${(60 * n) / maxCurve}px"></div><span class="muted small">${CURVE_LABELS[k]}</span></div>`)
      .join('')}</div>
      <p class="small">Average mana value <strong>${plan.avgMv.toFixed(2)}</strong> (with the commander${many}).
        Karsten's formula suggests <strong>${plan.suggestedLands}</strong> lands for this curve; the deck has ${plan.landSlots}.${advice}</p>`
  }
  const utility = plan.utilityLands.length ? `Owned lands from the list: ${landChips(data, plan.utilityLands)}. ` : ''
  const fixers = plan.fixers.length ? `: ${landChips(data, plan.fixers.slice(0, 40))}${plan.fixers.length > 40 ? ' …' : ''}` : ''
  const mana = plan.colors < 2
    ? `<p class="small">${utility}The rest are basics.</p>`
    : `<p class="small"><strong class="${plan.fixers.length < plan.fixTarget ? 'warn' : 'ok'}">${plan.fixers.length}</strong>
        owned dual/fetch lands in these colors (aim for about ${plan.fixTarget} in a ${plan.colors}-color deck)${fixers}.
        ${utility}The rest are basics.</p>`
  const budgetNote = budget == null ? ''
    : s.overBudget ? ` Budget ${eur(budget)}: <span class="warn">even the cheapest plan costs ${eur(s.deckCost)}</span>.`
    : ` Budget ${eur(budget)}: ${eur(s.deckCost)} used; leftover money upgrades your weakest cards.`
  return `
    <h3>Deck plan</h3>
    <p>${plan.slots} nonland cards + ${plan.landSlots} lands + commander${many}:
      <strong>${plan.have.length}</strong> from your bulk${generic ? ` (${generic} generic staples not on the list)` : ''},
      <strong>${plan.buy.length}</strong> to buy for ${eur(plan.buyCost)}${plan.shortfall ? `, <span class="warn">${plan.shortfall} slots nothing fills</span>` : ''}.${budgetNote}
      Deck quality <strong>${pct(plan.quality)}</strong>: ${budget == null ? 'your bulk alone' : 'bulk plus budget buys'} against the best deck this list allows.</p>
    ${plan.roles.length ? `<table class="cards roles-table"><thead><tr><th>Role</th><th class="num">Target</th><th class="num">Owned</th><th class="num">Buy</th><th class="num"></th></tr></thead><tbody>${roleRows}</tbody></table>` : ''}
    <h3>Mana curve</h3>
    ${curve}
    <h3>Mana base</h3>
    ${mana}
    <h3>To buy (${plan.buy.length})</h3>
    ${plan.buy.length
      ? `<table class="cards"><thead>${CARD_HEAD}</thead><tbody>${plan.buy.map((p) => planRow(data, p)).join('')}</tbody></table>`
      : '<p class="ok">Nothing to buy: your bulk covers every nonland slot.</p>'}
    <details>
      <summary>From your bulk (${plan.have.length})</summary>
      <table class="cards"><thead>${CARD_HEAD}</thead><tbody>${plan.have.map((p) => planRow(data, p)).join('')}</tbody></table>
    </details>`
}

const CARD_HEAD = '<tr><th>Card</th><th>Type</th><th>Roles</th><th class="num" title="Share of this commander\'s decks playing it">Played</th><th class="num">Synergy</th><th class="num">Price</th></tr>'

function openDetail(slug: string) {
  const data = state.data!
  const row = state.rows.find((r) => r.c.slug === slug)
  if (!row) return
  const { c, s } = row
  const owned = state.collection?.owned ?? new Set<number>()
  const { kept: list, excluded } = applyFilters(listCards(c, owned, state.scope), data.cards, state.filters)
  const cmdCost = c.cmd.reduce((sum, i) => sum + (owned.has(i) ? 0 : (data.cards.eur[i] ?? 0) / 100), 0)
  const plan = deckPlan(c, list, data.cards, { land: data.landType, basic: data.basicType }, state.deck, state.pool, cmdCost)
  const roles = roleCoverage(list, data.cards)
  const missing = list.filter((l) => !l.owned)
  const have = list.filter((l) => l.owned)
  const cmdParts = c.cmd.map((i) => `<span class="hoverable" data-cards="${i}">${esc(data.cards.name[i])}</span> ${owned.has(i) ? '<span class="badge">owned</span>' : priceCell(data, i)}`)

  const dlg = $<HTMLDialogElement>('#detail')
  dlg.innerHTML = `
    <div class="detail-head">
      <div>
        <h2>${esc(c.name)} ${pips(c.ci)}</h2>
        <p class="sub">${c.decks.toLocaleString()} decks on EDHREC ·
          <a href="https://edhrec.com/commanders/${esc(c.slug)}" target="_blank" rel="noopener">EDHREC page</a> ·
          commander: ${cmdParts.join(' + ')}</p>
      </div>
      <button type="button" class="close" aria-label="Close">×</button>
    </div>
    <div class="tiles">
      <div class="tile"><span>Deck quality</span><strong>${pct(s.quality)}</strong></div>
      <div class="tile"><span>Synergy-weighted</span><strong>${pct(s.synPct)}</strong></div>
      <div class="tile"><span>Cards owned</span><strong>${s.owned} / ${s.total}</strong></div>
      <div class="tile"><span>Deck cost</span><strong>${eur(s.deckCost)}</strong></div>
      <div class="tile"><span>Full list cost</span><strong>${eur(s.fullCost)}</strong></div>
    </div>
    ${s.unknownPrices ? `<p class="muted small">${s.unknownPrices} missing cards have no price and count as €0.</p>` : ''}
    <h3>Role coverage of the list</h3>
    <div class="roles">
      ${roles
        .map((r, b) => {
          const p = r.total ? (100 * r.owned) / r.total : 0
          return `<div class="role"><span>${data.cards.roles[b]}</span>
            <div class="bar"><div style="width:${p}%"></div></div>
            <span class="num">${r.owned}/${r.total}</span></div>`
        })
        .join('')}
    </div>
    ${planSection(data, c, plan, s)}
    <details>
      <summary>All missing cards (${missing.length}), by weight</summary>
      <table class="cards"><thead>${CARD_HEAD}</thead><tbody>${missing.map((l) => cardRow(data, l)).join('')}</tbody></table>
    </details>
    <details>
      <summary>Owned cards (${have.length})</summary>
      <table class="cards"><thead>${CARD_HEAD}</thead><tbody>${have.map((l) => cardRow(data, l)).join('')}</tbody></table>
    </details>
    ${excluded.length
      ? `<details>
          <summary>Ignored by filters (${excluded.length} cards${excluded.some((l) => l.owned) ? `, ${excluded.filter((l) => l.owned).length} owned` : ''}; missing ones ${eur(s.excludedCost)})</summary>
          <table class="cards"><thead>${CARD_HEAD}</thead><tbody>${excluded.map((l) => cardRow(data, l)).join('')}</tbody></table>
        </details>`
      : ''}`
  dlg.querySelector<HTMLButtonElement>('.close')!.onclick = () => dlg.close()
  if (!dlg.open) dlg.showModal() // may already be open when coming from a card's detail
  dlg.scrollTop = 0
}

// ---- card image preview on hover ---------------------------------------------------

const PREVIEW_W = 244
const PREVIEW_H = 340

function wirePreview() {
  if (!matchMedia('(hover: hover)').matches) return // touch devices: tap opens Scryfall instead
  const preview = document.createElement('div')
  preview.id = 'preview'
  preview.hidden = true
  document.body.append(preview)
  let current: HTMLElement | null = null

  const place = (e: MouseEvent) => {
    const w = preview.offsetWidth || PREVIEW_W
    let x = e.clientX + 18
    if (x + w > innerWidth - 8) x = Math.max(8, e.clientX - w - 18)
    const y = Math.min(Math.max(8, e.clientY - PREVIEW_H / 2), innerHeight - PREVIEW_H - 8)
    preview.style.transform = `translate(${x}px, ${y}px)`
  }

  document.addEventListener('mouseover', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-cards]')
    if (el === current) return
    current = el
    const ids = (el?.dataset.cards ?? '')
      .split(',')
      .filter(Boolean)
      .map((i) => state.data?.cards.img[Number(i)])
      .filter((id): id is string => !!id)
    if (!el || !ids.length) {
      preview.hidden = true
      return
    }
    // A modal dialog sits in the top layer, so the preview must live inside it to show on top.
    const host = el.closest('dialog') ?? document.body
    if (preview.parentElement !== host) host.append(preview)
    preview.innerHTML = ids.map((id) => `<img src="${imageUrl(id)}" alt="" width="${PREVIEW_W}" height="${PREVIEW_H}" />`).join('')
    preview.hidden = false
    place(e)
  })
  document.addEventListener('mousemove', (e) => {
    if (!preview.hidden) place(e)
  })
  document.addEventListener('scroll', () => (preview.hidden = true), true)
}

// ---- wiring ---------------------------------------------------------------------

/** Number box → filter value; remembered per browser, rescoring as you type. */
function bindFilterBox(
  sel: string,
  storeKey: string,
  allowNegative: boolean,
  set: (v: number | null) => void,
  defaultValue = '',
) {
  const input = $<HTMLInputElement>(sel)
  let timer = 0
  const apply = () => {
    const v = parseNumberBox(input.value, allowNegative)
    input.classList.toggle('invalid', v === 'invalid')
    if (v === 'invalid') return
    set(v)
    try { localStorage.setItem(storeKey, input.value) } catch { /* storage unavailable */ }
    if (state.data) rescore()
  }
  input.value = defaultValue
  try { input.value = localStorage.getItem(storeKey) ?? defaultValue } catch { /* storage unavailable */ }
  apply()
  input.oninput = () => {
    clearTimeout(timer)
    timer = window.setTimeout(apply, 250)
  }
}

function wire() {
  wirePreview()
  document.querySelectorAll<HTMLElement>('.tabs [data-view]').forEach((b) => {
    b.onclick = () => showView(b.dataset.view as 'commanders' | 'cards')
  })
  $<HTMLInputElement>('#file').onchange = (e) => {
    handleFiles([...((e.target as HTMLInputElement).files ?? [])])
  }
  const drop = $('#drop')
  document.addEventListener('dragover', (e) => {
    e.preventDefault()
    drop.classList.add('drag')
  })
  document.addEventListener('dragleave', () => drop.classList.remove('drag'))
  document.addEventListener('drop', (e) => {
    e.preventDefault()
    drop.classList.remove('drag')
    handleFiles([...(e.dataTransfer?.files ?? [])])
  })
  $<HTMLSelectElement>('#rank').onchange = (e) => setSort((e.target as HTMLSelectElement).value as SortKey)
  $<HTMLSelectElement>('#scope').onchange = (e) => {
    state.scope = (e.target as HTMLSelectElement).value as Scope
    rescore()
  }
  $<HTMLInputElement>('#q').oninput = (e) => {
    state.query = (e.target as HTMLInputElement).value
    state.shown = PAGE
    render()
  }
  bindFilterBox('#price', 'fcib.maxPrice', false, (v) => (state.filters = { ...state.filters, maxPrice: v }))
  bindFilterBox('#min-syn', 'fcib.minSynergy', true, (v) => (state.filters = { ...state.filters, minSynergy: v }))
  bindFilterBox('#min-owned', 'fcib.minOwned', false, (v) => (state.minOwned = v), '30')
  const int = (v: number | null, dflt: number, max: number) => Math.min(max, Math.round(v ?? dflt))
  bindFilterBox('#nonland', 'fcib.nonland', false, (v) => (state.deck = { ...state.deck, nonland: int(v, DEFAULT_DECK.nonland, 99) }), String(DEFAULT_DECK.nonland))
  for (const r of QUOTA_ROLES) {
    bindFilterBox(`#quota-${r}`, `fcib.quota.${r}`, false, (v) => {
      state.deck = { ...state.deck, quotas: { ...state.deck.quotas, [r]: int(v, 0, 99) } }
    }, String(DEFAULT_DECK.quotas[r]))
  }
  bindFilterBox('#budget', 'fcib.budget', false, (v) => (state.deck = { ...state.deck, budget: v }))
  const generics = $<HTMLInputElement>('#generics')
  generics.checked = DEFAULT_DECK.generics
  try { generics.checked = (localStorage.getItem('fcib.generics') ?? '1') === '1' } catch { /* storage unavailable */ }
  state.deck = { ...state.deck, generics: generics.checked }
  generics.onchange = () => {
    state.deck = { ...state.deck, generics: generics.checked }
    try { localStorage.setItem('fcib.generics', generics.checked ? '1' : '0') } catch { /* storage unavailable */ }
    if (state.data) rescore()
  }
  $<HTMLInputElement>('#owned-only').onchange = (e) => {
    state.ownedOnly = (e.target as HTMLInputElement).checked
    render()
  }
  $('#colors').onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-color]')
    if (!b) return
    const c = b.dataset.color!
    if (state.colors.has(c)) state.colors.delete(c)
    else state.colors.add(c)
    b.setAttribute('aria-pressed', String(state.colors.has(c)))
    render()
  }
  document.querySelectorAll<HTMLElement>('th[data-sort]').forEach((th) => {
    th.onclick = () => {
      const key = th.dataset.sort as SortKey
      setSort(key, state.sort === key ? !state.asc : SORT_ASC[key])
    }
  })
  $('#table tbody').onclick = (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>('tr[data-slug]')
    if (tr) openDetail(tr.dataset.slug!)
  }
  $('#more').onclick = () => {
    state.shown += PAGE
    render()
  }
  const dlg = $<HTMLDialogElement>('#detail')
  dlg.onclick = (e) => {
    if (e.target === dlg) dlg.close()
  }
}

function showMeta(data: Data) {
  const m = data.commanders.meta
  const built = new Date(m.built_at)
  $('#meta').textContent = `${m.commanders.toLocaleString()} commanders · data built ${built.toLocaleString()}`
}

/** Card indices can shift between exports, so carry the collection over by card name. */
function remapCollection(col: Collection, from: Data, to: Data): Collection {
  const qty = new Map<number, number>()
  for (const [i, n] of col.qty) {
    const j = to.nameIndex.get(norm(from.cards.name[i]))
    if (j !== undefined) qty.set(j, (qty.get(j) ?? 0) + n)
  }
  return { ...col, owned: new Set(qty.keys()), qty }
}

const POLL_MS = 60_000
let reloading = false

/** Pick up a new export (e.g. while the crawler is still running) without a page reload. */
async function checkForUpdate() {
  if (reloading || document.hidden || !state.data) return
  const meta = await fetchMeta()
  if (!meta || meta.built_at === state.data.commanders.meta.built_at) return
  reloading = true
  try {
    const old = state.data
    const data = await loadData()
    state.data = data
    if (state.collection) state.collection = remapCollection(state.collection, old, data)
    showMeta(data)
    renderSummary()
    refreshAll()
  } catch {
    /* export in progress or server gone; try again next tick */
  } finally {
    reloading = false
  }
}

async function init() {
  wire()
  try {
    const data = await loadData()
    state.data = data
    showMeta(data)
    state.collection = restoreCollection(data)
    renderSummary()
    refreshAll()
    let view = 'commanders'
    try { view = localStorage.getItem('fcib.view') ?? view } catch { /* storage unavailable */ }
    showView(view === 'cards' ? 'cards' : 'commanders')
    setInterval(checkForUpdate, POLL_MS)
    document.addEventListener('visibilitychange', checkForUpdate)
  } catch (e) {
    $('#meta').textContent = (e as Error).message
  }
}

init()
