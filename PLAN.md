# FindCommanderInBulk — strategy review (pre-implementation)

## Context
Empty repo. Goal: static personal web app — upload ManaBox CSV of *unused* bulk (5k–30k cards) → rank EDH commanders by how much of their EDHREC card list you own. This phase = settle decisions + pitfalls before code.

## Decisions
- Any commander (owned or not), "owned" badge.
- Input: ManaBox CSV, all cards treated as available.
- Target = EDHREC **full card list** (main + **budget** page per commander).
- Include EDHREC **partner/background pairs** pages.
- Skip commanders with **≤1,000 decks**.
- Scores (user-switchable): synergy-weighted %, raw % owned, cheapest to complete (**Scryfall EUR**).
- Output: ranked list; per commander score + missing cards w/ prices. No multi-deck allocation, no bracket filter.
- Manual refresh. Crawler in Python; web in TS (Vite).

## Pitfalls

### pyedhrec (checked source, v0.0.2)
1. **Abandoned** — 2 releases, both Feb 2024.
2. **Brittle endpoint** — uses Next.js `/_next/data/<buildId>/…`; scrapes buildId from homepage, falls back to a hardcoded 2024 id. Breaks on every EDHREC redeploy.
3. **Naive slugging** — only lowercases, spaces→`-`, drops `'` and `,`. Fails on accents (Lim-Dûl), `//`, `.`, `!`, `&`, partner-pair slugs.
4. **No commander enumeration** — can't list "all commanders"; must source list elsewhere.
5. **Budget commander page not supported** (budget only on average-deck/decks).
6. **Random User-Agent spoofing** — impolite; use an honest UA + rate limit.
→ Recommend thin own client on `json.edhrec.com/pages/commanders/<slug>.json` (+ `/budget.json`), using EDHREC's own slugs from its commander index; pyedhrec only as reference.

### Environment
7. ~~EDHREC blocked by the cloud sandbox~~ → resolved: runs fine locally (honest UA, 200s).

### EDHREC data
8. Unofficial/undocumented JSON; ToS gray zone → crawl slowly (~1 req/s), cache raw JSON, resumable, link back to EDHREC.
9. Data = inclusion % + synergy per card, not decklists.
10. **1k-deck cutoff** drops newest-set commanders until they accumulate decks.
11. Pair pages: only popular combos exist; slug discovery for pairs is non-obvious.
12. Budget pages overlap heavily with main page → dedupe or score separately (show as two rows vs. best-of).

### Scoring
13. **Staples dominate** (Sol Ring, Arcane Signet, Command Tower) → raw % flattens rankings; synergy-weighting fixes it.
14. **Color/colorless bias** — bigger identity / artifact lists match more; use % not raw counts.
15. Ignore **basic lands**.
16. Bulk vs. EDHREC tops → low % everywhere is expected; cost-to-complete is the practical metric.
17. Role gaps (no removal/ramp) hidden by a single %; show per-category coverage in missing list.
18. EUR prices missing for some cards (no Cardmarket listing) → fallback USD or mark unknown.

### Card identity (ManaBox CSV)
19. Map ManaBox `Scryfall ID` → **oracle_id** (Scryfall bulk); handles foreign/alt printings.
20. EDHREC uses names → map name→oracle_id; watch DFC/split/adventure (`A // B` vs front face), Universes Beyond alt names, Alchemy `A-` cards (not paper-legal).
21. Tokens/art cards/emblems in bulk → filter out.
22. Any name/ID not matched must be reported, not silently dropped.

### Static client-side app
23. Dataset: ~few hundred–1k commanders × 2 pages × ~300 cards → compact JSON with int card ids, gzip; lazy-load prices.
24. 30k-row CSV parse in browser is fine (PapaParse, web worker if slow).
25. Scryfall bulk (~150MB) only used offline to build a slim card table (oracle_id, name, EUR, type).

## Verified findings (2026-09-28, live endpoints)
- **Index**: `commanders/year.json` then flat `commanders/year-past2years-N.json` pages (via `more`), sorted by deck count → stop at cutoff. Covers the past 2 years only. **1,662 commanders > 1k decks** (~3.3k pages incl. budget).
- **Pairs** are in the same index with alphabetical combined slugs (`commanders/thrasios-triton-hero-tymna-the-weaver.json`); pair pages nest both commanders under `card.cards`. `/pages/partners/…` → 403. Resolves #11.
- **EDHREC card `id` = Scryfall printing id** → join on oracle_id; name only as fallback. Test crawl: 0 unresolved. Resolves most of #19/#20.
- **Lists are capped** (~50 per category, ~300 cards/commander; main+budget union ~270–410).
- Per card: `synergy`, `num_decks`, `potential_decks` → inclusion = num_decks / potential_decks.
- Scryfall bulk is **JSONL** (`jsonl_download_uri`); `default_cards` 79 MB gz. **`oracle_tags` bulk** (Tagger) gives roles (ramp, removal, draw, …) → resolves #17.

## Architecture (v1)
- `crawler/` (Python, stdlib): Scryfall bulk → cards table; EDHREC commander index → filter >1k decks → fetch main + budget pages (pairs included) → SQLite `crawler/fcib.sqlite` (raw pages + cards/commanders/list tables) → exported `web/public/data/*.json`. 2–3 s between requests, 300-request budget per run, resumable.
- `web/` (TS/Vite): CSV upload → oracle_ids → score in-browser → sortable table + detail view (missing cards, prices, categories).

## Verification
- Run crawler on a small commander subset; inspect output.
- Import real ManaBox CSV; confirm unmatched report is small and top results aren't staple-driven.
- Unit tests: name normalization (DFC, split, foreign), scoring functions.
