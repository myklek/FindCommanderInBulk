# Find Commander in Bulk

Upload a ManaBox CSV of your bulk and rank every popular EDH commander by how
much of its EDHREC card list you already own. Static site, no server: all
scoring happens in the browser.

## 1. Build the data (Python 3.10+, no dependencies)

```bash
cd crawler
python3 -m fcib crawl          # fetches up to 300 EDHREC pages per run; re-run to continue
python3 -m fcib build          # Scryfall bulk → DB, ingest EDHREC pages → DB, export web/public/data/*.json
python3 -m fcib export         # only re-export the web JSON from the DB
```

Everything lives in one SQLite database, `crawler/fcib.sqlite` (`--db` to change):

| table | contents |
|---|---|
| `pages` | raw HTTP cache (zlib JSON), incl. 403/404 "missing" markers |
| `cards`, `printings` | Scryfall paper cards by oracle_id (type, colors, mana value, lands' colors, Commander legality, cheapest EUR/USD, role bitmask); printing id → oracle_id (NULL = token/art card) |
| `commanders`, `commander_parts` | EDHREC commanders/pairs (decks, rank, colors, crawl state) and their commander card(s) |
| `commander_cards` | each commander's list: card, page (`main`/`budget`), synergy, inclusion, section |
| `unresolved`, `meta` | EDHREC cards not matched to Scryfall; build metadata |

```bash
sqlite3 crawler/fcib.sqlite "SELECT c.name, COUNT(*) FROM commander_cards cc JOIN cards c USING (oracle_id)
  GROUP BY oracle_id ORDER BY 2 DESC LIMIT 10"          # most-listed cards across commanders
sqlite3 crawler/fcib.sqlite "SELECT COUNT(*), SUM(has_main) FROM commanders WHERE in_index = 1"   # crawl progress
```

Scryfall bulk files (~85 MB) stay as files in `crawler/cache/scryfall/`; the card tables
are only rebuilt when Scryfall publishes new ones.

The crawler is deliberately slow and polite:

- one EDHREC request every 2–3 s (`--interval`), honest User-Agent;
- at most 300 requests per run (`--max-requests`); every page is cached in the
  `pages` table, so runs resume where the last one stopped and never refetch;
- stops by itself on repeated 403/429 responses.

The full set (commanders and partner/background pairs with more than 1,000 decks) is
about 1,660 commanders, or about 3,300 pages including budget pages. That takes about
11 default runs, or one long run with `--max-requests 4000` (about 2.5 h).
`build` works on whatever is cached so far and never makes EDHREC requests. Useful flags: `--limit N` (top N
commanders only), `--no-budget`, `--min-decks`.

**Refresh** (manual): `python3 -m fcib crawl --max-age-days 7` refetches pages
older than 7 days. Scryfall bulk data is refreshed automatically by `build` when
Scryfall publishes a new file (daily); that is 1 API call plus the bulk downloads.

## 2. Run the web app (Node 20+)

```bash
cd web
npm install
npm run dev        # http://localhost:5173
npm test           # unit tests
npm run build      # static site in web/dist (relative paths, host anywhere)
```

## Weekly refresh on GitHub

`.github/workflows/refresh.yml` runs every Monday (02:17 UTC, or by hand from the Actions tab):
tests, a partial crawl (`python -m fcib refresh`), `build` and a sanity check (≥ 1,500
commanders), then publishes the web app and its data to GitHub Pages:

- web app: https://myklek.github.io/FindCommanderInBulk/
- data for MtgTrack: https://myklek.github.io/FindCommanderInBulk/data/

`refresh` refetches the commander index every run, then only: commanders not crawled yet,
commanders whose deck count grew ≥ 10% since the last build, and the oldest quarter of the
other main and budget pages (so every page is at most ~4 weeks old). The top-cards ranking is
refetched when older than 28 days. That is ~850 requests (~40 min) a week instead of ~3,400.
The crawl database is kept between runs as the `fcib.sqlite.gz` asset of the `crawl-cache`
release; if it is missing, the run does a full crawl.

If EDHREC refuses requests or the data looks short, the run fails and Pages keeps the
previous week's data. The crawl log is kept as a run artifact for 30 days.

## 3. Serve the data to MtgTrack

```bash
scripts/serve.sh        # serves web/public/data on port 8765, prints the URL
```

In MtgTrack (Settings ▸ Integrations ▸ EDHREC Commanders) set Server to the printed URL (or the
GitHub Pages data URL above, which works anywhere) and tap
Download Data; Decks ▸ ••• ▸ Find a Commander scores your binders on the phone.

## Scoring

- **Synergy-weighted %**: owned share of the list, each card weighted by
  `max(synergy, 0) + 0.1 × inclusion`. This way staples like Sol Ring barely
  move the ranking.
- **Raw %**: owned cards / list cards (basic lands excluded).
- **Deck cost**: the price of building a 100-card deck from the **deck plan** below. An unowned
  commander is included in the cost.
- **Quality**: how close the planned deck comes to the best deck its EDHREC list allows, by
  EDHREC inclusion (how often each card is played with that commander). Without a budget
  only owned cards count, so it says how good a deck your bulk alone makes; with a budget the
  cards it buys count too, and decks the budget can't cover sink to the bottom.

### Deck plan

The **Deck** row sets the deck template (remembered per browser):

- **Nonland cards** (default 60; a partner takes one): the rest of the 100 are lands. Most
  Commander decks run 36–38 lands, so 60–63 nonland cards.
- **Role quotas** (ramp 10, draw 10, removal 10, wipes 3, after the Command Zone template):
  filled first, owned cards before bought ones; a card with two roles counts for both. The
  detail view shows what each role still lacks when even the full list can't fill it.
- The remaining slots take owned list cards, then the most played missing ones.
- **Use other owned staples** (on by default): owned cards in the commander's colors that are
  not on its list (EDHREC caps each category at about 50 cards) but are played in ≥ 1% of
  decks overall can fill slots, marked *generic*. They are valued below every list card, and
  cards banned in Commander are never used.
- **Budget €** (optional): missing cards are bought by value per euro (inclusion ÷ price) instead
  of by popularity, and money left after the cheapest deck replaces the weakest owned flex cards
  with the best-value upgrades. Quota picks are never swapped out.

The detail view also shows the plan's **mana curve** with Frank Karsten's 99-card land count
(31.42 + 3.13 × average mana value − 0.28 × cheap ramp/draw spells, commander included), and
the **mana base**: owned dual and fetch lands in the commander's colors, against a rough target
(6 / 10 / 12 / 14 for 2–5 colors). Lands are owned lands plus basics and count as free. A `!` in
the Quality column flags role gaps, a curve that wants 2+ more lands, or few owned fixing lands.

- **Full list cost**: every missing card of the list.

Prices are the cheapest paper printing's Scryfall EUR price (Cardmarket). If a card
has no EUR price, its USD price is converted at the median EUR/USD ratio of the data
and shown with `~`. Cards with no price at all count as €0 and are flagged.

**Filters** drop cards from every list before scoring (the detail view lists what was ignored):
- **Ignore missing cards above €…**: missing cards priced above that number (owned and
  unpriced cards are kept).
- **Ignore cards with synergy below …%**: every card, owned or not, with EDHREC synergy under
  that value; negatives allowed (`0` drops negative-synergy staples).
- **Min owned cards** (default 30): hides commanders with fewer owned cards in their
  (filtered) list.

"Card list" chooses EDHREC's main page, its budget page, or both. EDHREC caps each
category at about 50 cards, so each list is about 300 cards, not every card
ever played.

## My cards: keep or sell

The **My cards** tab rates every card in your uploaded CSVs by how much it is played in
Commander, using EDHREC's global card rankings (`top/year.json` ~31k nonland cards plus `top/lands.json`
~1.1k lands, crawled with the commanders):

- **Play rate** = decks playing the card / decks whose colors allow it (past 2 years).
- **Score** 0–100 on a log scale: 0.05% → 0, 0.5% → 33, 5% → 67, 50%+ → 100.
- **Tier**: Staple ≥ 5%, Playable 1–5%, Niche 0.1–1%, Fringe < 0.1%, Unplayed (not ranked).
- **Suggestion**: Staple/Playable → *Keep*; a card some commander plays in ≥ N% of its decks
  ("Key card if…" box, default 50%) → *Key card*, never sold; otherwise worth ≥ the "Sell if
  worth at least €" box → *Sell*; cheaper Niche → *Niche keep*; the rest → *Bulk*.
- **Show lands** (on by default): untick to hide every land, basic or not, from the table
  and the totals.
- **Commanders**: how many crawled commander lists include the card, and the best one; click a
  card for every commander that plays it.

## Data sources

Card lists and synergy come from [EDHREC](https://edhrec.com) (unofficial JSON,
used sparingly). Card data, prices and role tags (ramp, removal, …, from
Scryfall Tagger) come from [Scryfall](https://scryfall.com) bulk data. Not
affiliated with either.
