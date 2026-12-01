"""Ingest cached EDHREC pages into SQLite, and export the web app's JSON from it."""

from __future__ import annotations

import json
import os
import sqlite3
import statistics
from pathlib import Path

from . import edhrec
from .db import now_iso
from .edhrec import IndexEntry
from .http import BudgetExhausted, PoliteClient
from .scryfall import ROLES, TYPE_ORDER, Card, CardIndex, load_cards_db

TYPES = TYPE_ORDER + ["Other", "Basic"]
SRC = {"main": 1, "budget": 2}


def eur_per_usd(cards: dict[str, Card]) -> float:
    """Median EUR/USD ratio over cards priced in both, used to estimate missing EUR."""
    ratios = [c.eur / c.usd for c in cards.values() if c.eur and c.usd and c.usd >= 0.5]
    return statistics.median(ratios) if ratios else 0.9


def _printing_key(printing_id: str) -> str:
    # 12 hex chars (48 bits) keep collisions negligible for ~100k printings
    # while roughly halving the file versus full UUIDs.
    return printing_id.replace("-", "")[:12]


def _played(conn: sqlite3.Connection, idx_of: dict[str, int]) -> dict:
    rows = [
        (idx_of[r["oracle_id"]], r["decks"], r["potential"], r["rank"])
        for r in conn.execute("SELECT * FROM card_stats ORDER BY rank")
        if r["oracle_id"] in idx_of
    ]
    return {
        "card": [r[0] for r in rows],
        "decks": [r[1] for r in rows],
        "potential": [r[2] for r in rows],
        "rank": [r[3] for r in rows],
    }


def _cached_page(client: PoliteClient, slug: str, budget: bool) -> tuple[bool, edhrec.CommanderPage | None]:
    """(crawled?, page). A cache-only client raises BudgetExhausted for uncrawled pages."""
    try:
        return True, edhrec.fetch_commander(client, slug, budget)
    except BudgetExhausted:
        return False, None


def ingest(conn: sqlite3.Connection, client: PoliteClient, entries: list[IndexEntry]) -> tuple[int, int]:
    """Parse cached commander pages into commanders / commander_cards. Returns (ingested, not crawled)."""
    cards, _ = load_cards_db(conn)
    index = CardIndex(cards)
    ingested = not_crawled = 0
    with conn:
        conn.execute("UPDATE commanders SET in_index = 0")
        conn.executemany(
            """INSERT INTO commanders(slug, name, decks, rank, in_index) VALUES (?, ?, ?, ?, 1)
               ON CONFLICT(slug) DO UPDATE SET decks = excluded.decks, rank = excluded.rank, in_index = 1""",
            [(e.slug, e.name, e.decks, e.rank) for e in entries],
        )
    for e in entries:
        crawled, main = _cached_page(client, e.slug, False)
        if not crawled:
            not_crawled += 1
            continue  # keep whatever an earlier ingest stored
        _, budget = _cached_page(client, e.slug, True)
        # One short transaction per commander, so a crawl running in parallel never waits long for the lock.
        with conn:
            for table in ("commander_parts", "commander_cards", "unresolved"):
                conn.execute(f"DELETE FROM {table} WHERE slug = ?", (e.slug,))
            if main is not None:
                for pos, (pid, name) in enumerate(zip(main.commander_ids, main.commander_names)):
                    conn.execute(
                        "INSERT INTO commander_parts(slug, position, name, oracle_id) VALUES (?, ?, ?, ?)",
                        (e.slug, pos, name, index.resolve(pid, name)),
                    )
            for page_name, page in (("main", main), ("budget", budget)):
                if page is None:
                    continue
                for pos, v in enumerate(page.cards):
                    oid = index.resolve(v.printing_id, v.name)
                    if oid is None:
                        conn.execute(
                            "INSERT INTO unresolved(slug, page, name, printing_id) VALUES (?, ?, ?, ?)",
                            (e.slug, page_name, v.name, v.printing_id),
                        )
                        continue
                    conn.execute(
                        """INSERT OR IGNORE INTO commander_cards(slug, page, oracle_id, synergy, inclusion, section, position)
                           VALUES (?, ?, ?, ?, ?, ?, ?)""",
                        (e.slug, page_name, oid, v.synergy, v.inclusion, v.section, pos),
                    )
            conn.execute(
                "UPDATE commanders SET name = ?, ci = ?, has_main = ?, has_budget = ?, ingested_at = ? WHERE slug = ?",
                (
                    " // ".join(main.commander_names) if main and main.commander_names else e.name,
                    main.color_identity if main else "",
                    int(main is not None),
                    int(budget is not None),
                    now_iso(),
                    e.slug,
                ),
            )
        ingested += 1
    return ingested, not_crawled


def ingest_card_stats(conn: sqlite3.Connection, client: PoliteClient, min_decks: int) -> tuple[int, bool]:
    """Load the cached top-cards ranking into card_stats. Returns (cards, complete?)."""
    cards, _ = load_cards_db(conn)
    index = CardIndex(cards)
    rows: dict[str, tuple[int, int, int]] = {}
    unresolved: list[tuple[str, str | None]] = []
    complete = True
    try:
        for t in edhrec.iter_top_cards(client, min_decks):
            oid = index.resolve(t.printing_id, t.name)
            if oid is None:
                unresolved.append((t.name, t.printing_id))
            elif oid not in rows or t.decks > rows[oid][0]:
                rows[oid] = (t.decks, t.potential, t.rank)
    except BudgetExhausted:
        complete = False  # ranking only partly crawled; keep what we have
    with conn:
        conn.execute("DELETE FROM card_stats")
        conn.executemany(
            "INSERT INTO card_stats(oracle_id, decks, potential, rank) VALUES (?, ?, ?, ?)",
            [(oid, *v) for oid, v in rows.items()],
        )
        conn.execute("DELETE FROM unresolved WHERE slug = '(top cards)'")
        conn.executemany(
            "INSERT INTO unresolved(slug, page, name, printing_id) VALUES ('(top cards)', 'top', ?, ?)", unresolved
        )
    return len(rows), complete


def export(conn: sqlite3.Connection, out_dir: Path, report_path: Path, limit: int | None = None) -> dict:
    cards, ignored_printings = load_cards_db(conn)
    ordered = sorted(cards.values(), key=lambda c: c.name)
    idx_of = {c.oracle_id: i for i, c in enumerate(ordered)}
    rate = eur_per_usd(cards)

    sections: list[str] = []
    sec_idx: dict[str, int] = {}
    out_commanders = []
    query = "SELECT * FROM commanders WHERE in_index = 1 AND has_main = 1 ORDER BY decks DESC, rank"
    for cmd in conn.execute(query + (f" LIMIT {int(limit)}" if limit else "")).fetchall():
        slug = cmd["slug"]
        cmd_idx = [
            idx_of[r["oracle_id"]]
            for r in conn.execute("SELECT oracle_id FROM commander_parts WHERE slug = ? AND oracle_id IS NOT NULL ORDER BY position", (slug,))
        ]
        merged: dict[int, list] = {}
        rows = conn.execute(
            "SELECT page, oracle_id, synergy, inclusion, section FROM commander_cards WHERE slug = ? ORDER BY page = 'budget', position",
            (slug,),
        )
        for r in rows:
            i = idx_of.get(r["oracle_id"])
            if i is None or i in cmd_idx or cards[r["oracle_id"]].basic:
                continue
            if r["section"] not in sec_idx:
                sec_idx[r["section"]] = len(sections)
                sections.append(r["section"])
            if i in merged:
                merged[i][2] |= SRC[r["page"]]
            else:
                merged[i] = [r["synergy"], r["inclusion"], SRC[r["page"]], sec_idx[r["section"]]]
        ids = list(merged)
        out_commanders.append(
            {
                "slug": slug,
                "name": cmd["name"],
                "decks": cmd["decks"],
                "rank": cmd["rank"],
                "ci": cmd["ci"],
                "cmd": cmd_idx,
                "c": ids,
                "s": [round(merged[i][0] * 1000) for i in ids],
                "i": [round(merged[i][1] * 1000) for i in ids],
                "src": [merged[i][2] for i in ids],
                "sec": [merged[i][3] for i in ids],
            }
        )

    shown = {i for cmd in out_commanders for i in cmd["c"] + cmd["cmd"]}
    eur, est = [], []
    for c in ordered:
        if c.eur is not None:
            eur.append(round(c.eur * 100))
            est.append(0)
        elif c.usd is not None:
            eur.append(round(c.usd * rate * 100))
            est.append(1)
        else:
            eur.append(None)
            est.append(0)

    cards_json = {
        "types": TYPES,
        "roles": ROLES,
        "name": [c.name for c in ordered],
        "type": [TYPES.index("Basic") if c.basic else TYPES.index(c.type) for c in ordered],
        "ci": [c.ci for c in ordered],
        "eur": eur,
        "est": est,
        "roles_mask": [c.roles for c in ordered],
        "mv": [round(c.mv) for c in ordered],
        # Lands: colors made or fetched (WUBRG order); "" for everything else.
        "produces": [c.produces for c in ordered],
        # Cards not legal in Commander (banned, un-cards, …), by index.
        "illegal": [i for i, c in enumerate(ordered) if not c.legal],
        # EDHREC global play stats (sparse, parallel arrays keyed by card index).
        "played": _played(conn, idx_of),
        # Printing id for image previews; only for cards the app can show (list cards and commanders).
        "img": [c.image_id if i in shown else None for i, c in enumerate(ordered)],
        # Universes Beyond / Godzilla-style alternate names, normalized on the client.
        "alt": {alt: idx_of[c.oracle_id] for c in ordered for alt in sorted(c.alt_names)},
    }
    # -1 marks tokens/emblems/art cards so the web app can skip them silently.
    printings = {_printing_key(pid): -1 for pid in ignored_printings}
    printings.update({_printing_key(pid): idx_of[c.oracle_id] for c in ordered for pid in c.printings})

    unresolved: dict[str, int] = {}
    for r in conn.execute(
        """SELECT u.name, COUNT(*) AS n FROM unresolved u JOIN commanders c USING (slug)
           WHERE c.in_index = 1 GROUP BY u.name ORDER BY n DESC"""
    ):
        unresolved[r["name"]] = r["n"]
    for r in conn.execute("SELECT p.name FROM commander_parts p JOIN commanders c USING (slug) WHERE c.in_index = 1 AND p.oracle_id IS NULL"):
        unresolved[f"(commander) {r['name']}"] = unresolved.get(f"(commander) {r['name']}", 0) + 1
    for r in conn.execute("SELECT name FROM unresolved WHERE slug = '(top cards)'"):
        unresolved[f"(top cards) {r['name']}"] = 1
    missing_pages = [r["slug"] for r in conn.execute("SELECT slug FROM commanders WHERE in_index = 1 AND ingested_at IS NOT NULL AND has_main = 0")]

    meta = {
        "built_at": now_iso(),
        "commanders": len(out_commanders),
        "cards": len(ordered),
        "eur_per_usd": round(rate, 4),
        "unresolved_edhrec_names": len(unresolved),
        "ranked_cards": conn.execute("SELECT COUNT(*) FROM card_stats").fetchone()[0],
    }
    commanders_json = {"meta": meta, "sections": sections, "commanders": out_commanders}

    out_dir.mkdir(parents=True, exist_ok=True)
    # meta.json is written last and is what the web app polls to notice a new export.
    files = (("cards.json", cards_json), ("printings.json", printings), ("commanders.json", commanders_json), ("meta.json", meta))
    for name, obj in files:
        tmp = out_dir / f".{name}.tmp"  # atomic replace: the web app may be reading while we export
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
        os.replace(tmp, out_dir / name)

    report_path.parent.mkdir(parents=True, exist_ok=True)
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "missing_commander_pages": missing_pages, "unresolved": unresolved}, f, indent=1, ensure_ascii=False)
    return meta
