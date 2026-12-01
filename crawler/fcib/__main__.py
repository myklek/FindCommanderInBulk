"""CLI: python -m fcib {crawl,build,export,all} [options]. Run from the crawler/ directory.

crawl   fetch EDHREC commander pages and the top-cards ranking into the SQLite page cache
refresh weekly partial crawl: index, new and fast-growing commanders, the oldest share of the rest
build   refresh Scryfall cards, ingest cached EDHREC pages into tables, export web JSON
export  only export web JSON from the database
all     crawl, then build
"""

from __future__ import annotations

import argparse
import sqlite3
import sys
from pathlib import Path

from . import build as build_mod
from . import db, edhrec, refresh, scryfall
from .http import Blocked, BudgetExhausted, PoliteClient

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / "crawler" / "cache"  # Scryfall bulk files (and the pre-SQLite page cache)
DB = ROOT / "crawler" / "fcib.sqlite"
OUT = ROOT / "web" / "public" / "data"
REPORT = ROOT / "crawler" / "out" / "build_report.json"


def open_db(path: Path) -> sqlite3.Connection:
    conn = db.connect(path)
    if (CACHE / "edhrec").is_dir() and not db.get_meta(conn, "file_cache_imported"):
        n = db.import_file_cache(db.PageStore(conn), CACHE, {"edhrec": edhrec.BASE})
        with conn:
            db.set_meta(conn, "file_cache_imported", db.now_iso())
        print(f"imported {n} pages from the old file cache {CACHE / 'edhrec'} (safe to delete now)")
    return conn


def load_index(client: PoliteClient, args) -> list[edhrec.IndexEntry]:
    entries = list(edhrec.iter_index(client, args.min_decks))
    return entries[: args.limit] if args.limit else entries


def cmd_crawl(args, conn: sqlite3.Connection) -> int:
    client = PoliteClient(
        db.PageStore(conn),
        min_interval=args.interval,
        max_requests=args.max_requests,
        max_age_days=args.max_age_days,
    )
    try:
        entries = load_index(client, args)
        pages = [(e.slug, False) for e in entries] + ([(e.slug, True) for e in entries] if args.budget else [])
        # Main pages first for every commander, then budget pages, so a partial
        # crawl already covers as many commanders as possible.
        todo = [(s, b) for s, b in pages if not client.cached(edhrec.page_key(s, b))]
        eta = len(todo) * (args.interval + 0.5) / 60
        print(f"{len(entries)} commanders > {args.min_decks} decks; {len(todo)} pages to fetch (~{eta:.0f} min)")
        for n, (slug, budget) in enumerate(todo, 1):
            page = edhrec.fetch_commander(client, slug, budget)
            status = "ok" if page else "missing"
            print(f"[{n}/{len(todo)}] {slug}{' (budget)' if budget else ''}: {status}", flush=True)
        if args.cards:
            print("top-cards rankings (cards ~313 pages, lands) …", flush=True)
            before = client.requests_made
            n = sum(1 for _ in edhrec.iter_top_cards(client, args.card_min_decks))
            print(f"top-cards rankings: {n} cards, {client.requests_made - before} requests", flush=True)
    except BudgetExhausted as e:
        print(f"stopped: {e}. Re-run to continue; fetched pages are kept.")
    except Blocked as e:
        print(f"stopped, EDHREC may be refusing requests: {e}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\ninterrupted; re-run to continue.")
        return 130
    finally:
        print(f"{client.requests_made} EDHREC requests this run")
    return 0


def cmd_refresh(args, conn: sqlite3.Connection) -> int:
    client = PoliteClient(db.PageStore(conn), min_interval=args.interval, max_requests=args.max_requests)
    try:
        entries = list(edhrec.iter_index(client, args.min_decks, force=True))
        entries = entries[: args.limit] if args.limit else entries
        plan = refresh.plan_refresh(
            entries, refresh.ingested_decks(conn), refresh.page_times(conn),
            budget_pages=args.budget, growth=args.growth, share=args.share,
        )
        pages = plan.pages
        eta = len(pages) * (args.interval + 0.5) / 60
        print(
            f"{len(entries)} commanders > {args.min_decks} decks; refreshing {len(pages)} pages (~{eta:.0f} min): "
            f"{len(plan.new)} new, {len(plan.grown)} grown ≥{args.growth:.0%}, {len(plan.rolling)} oldest",
            flush=True,
        )
        for n, (slug, budget) in enumerate(pages, 1):
            page = edhrec.fetch_commander(client, slug, budget, force=True)
            print(f"[{n}/{len(pages)}] {slug}{' (budget)' if budget else ''}: {'ok' if page else 'missing'}", flush=True)
        if args.cards and refresh.top_cards_due(conn, args.cards_max_age_days):
            print(f"top-cards rankings older than {args.cards_max_age_days:g} days; refetching …", flush=True)
            before = client.requests_made
            n = sum(1 for _ in edhrec.iter_top_cards(client, args.card_min_decks, force=True))
            print(f"top-cards rankings: {n} cards, {client.requests_made - before} requests", flush=True)
    except BudgetExhausted as e:
        print(f"stopped: {e}. Re-run to continue.")
    except Blocked as e:
        print(f"stopped, EDHREC may be refusing requests: {e}", file=sys.stderr)
        return 2
    finally:
        print(f"{client.requests_made} EDHREC requests this run")
    return 0


def cmd_build(args, conn: sqlite3.Connection) -> int:
    store = db.PageStore(conn)
    sf = PoliteClient(store, min_interval=0.2, jitter=0.1, max_age_days=1)
    if not scryfall.refresh_cards(conn, sf, CACHE):
        print("Scryfall cards up to date")

    # Ingest is cache-only for EDHREC: a budget of 0 turns any uncached page into BudgetExhausted.
    client = PoliteClient(store, max_requests=0)
    try:
        entries = load_index(client, args)
    except BudgetExhausted:
        print("EDHREC index not cached yet; run `crawl` first.", file=sys.stderr)
        return 1
    ingested, not_crawled = build_mod.ingest(conn, client, entries)
    print(f"ingested {ingested} commanders" + (f"; {not_crawled} not crawled yet" if not_crawled else ""))
    ranked, complete = build_mod.ingest_card_stats(conn, client, args.card_min_decks)
    print(f"card ranking: {ranked} cards" + ("" if complete else " (partial; run `crawl` to finish)"))
    return cmd_export(args, conn)


def cmd_export(args, conn: sqlite3.Connection) -> int:
    meta = build_mod.export(conn, OUT, REPORT, limit=args.limit)
    print(f"wrote {OUT}: {meta}")
    print(f"unresolved EDHREC names: see {REPORT}")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="fcib", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--db", type=Path, default=DB, help=f"SQLite database (default {DB.relative_to(ROOT)})")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("crawl", "refresh", "build", "export", "all"):
        s = sub.add_parser(name)
        s.add_argument("--limit", type=int, help="only the N most popular commanders (for testing)")
        if name != "export":
            s.add_argument("--min-decks", type=int, default=1000, help="keep commanders with more than this many decks")
            s.add_argument("--card-min-decks", type=int, default=0, help="stop the top-cards ranking below this many decks")
        if name in ("crawl", "refresh", "all"):
            s.add_argument("--interval", type=float, default=2.0, help="seconds between EDHREC requests (plus up to 1s jitter)")
            s.add_argument("--max-requests", type=int, default=300, help="EDHREC request budget per run")
            s.add_argument("--no-budget", dest="budget", action="store_false", help="skip budget pages")
            s.add_argument("--no-cards", dest="cards", action="store_false", help="skip the top-cards ranking")
        if name in ("crawl", "all"):
            s.add_argument("--max-age-days", type=float, help="refetch cached pages older than this (manual refresh)")
        if name == "refresh":
            s.add_argument("--growth", type=float, default=0.10, help="refetch commanders whose deck count grew by this share")
            s.add_argument("--share", type=float, default=0.25, help="share of the other pages refreshed per run, oldest first")
            s.add_argument("--cards-max-age-days", type=float, default=28, help="refetch the top-cards ranking when older than this")
    args = p.parse_args(argv)

    conn = open_db(args.db)
    try:
        if args.cmd == "crawl":
            return cmd_crawl(args, conn)
        if args.cmd == "refresh":
            return cmd_refresh(args, conn)
        if args.cmd == "build":
            return cmd_build(args, conn)
        if args.cmd == "export":
            return cmd_export(args, conn)
        return cmd_crawl(args, conn) or cmd_build(args, conn)
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
