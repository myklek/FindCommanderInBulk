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
| `cards`, `printings` | Scryfall paper cards by oracle_id (type, colors, cheapest EUR/USD, role bitmask); printing id → oracle_id (NULL = token/art card) |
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

## 3. Serve the data to MtgTrack

```bash
scripts/serve.sh        # serves web/public/data on port 8765, prints the URL
```

In MtgTrack (Settings ▸ Integrations ▸ EDHREC Commanders) set Server to the printed URL and tap
Download Data; Decks ▸ ••• ▸ Find a Commander scores your binders on the phone.

## Scoring

- **Synergy-weighted %**: owned share of the list, each card weighted by
  `max(synergy, 0) + 0.1 × inclusion`. This way staples like Sol Ring barely
  move the ranking.
- **Raw %**: owned cards / list cards (basic lands excluded).
- **Deck cost**: the price of building a 100-card deck. Owned list cards fill
  the 63 nonland slots first (62 for pairs), ordered by EDHREC inclusion. The
  most-played missing cards fill the rest. Lands are basics plus owned lands and
  count as free. An unowned commander is included in the cost.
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
