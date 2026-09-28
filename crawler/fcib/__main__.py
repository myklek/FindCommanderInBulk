"""CLI: python -m fcib {crawl,build,all} [options]. Run from the crawler/ directory."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import build as build_mod
from . import edhrec, scryfall
from .http import Blocked, BudgetExhausted, PoliteClient

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / "crawler" / "cache"
OUT = ROOT / "web" / "public" / "data"
REPORT = ROOT / "crawler" / "out" / "build_report.json"


def edhrec_client(args) -> PoliteClient:
    return PoliteClient(
        CACHE,
        min_interval=args.interval,
        max_requests=args.max_requests,
        max_age_days=args.max_age_days,
    )


def load_index(client: PoliteClient, args) -> list[edhrec.IndexEntry]:
    entries = list(edhrec.iter_index(client, args.min_decks))
    return entries[: args.limit] if args.limit else entries


def cmd_crawl(args) -> int:
    client = edhrec_client(args)
    try:
        entries = load_index(client, args)
        pages = [(e.slug, False) for e in entries] + ([(e.slug, True) for e in entries] if args.budget else [])
        # Main pages first for every commander, then budget pages, so a partial
        # crawl already covers as many commanders as possible.
        todo = [(s, b) for s, b in pages if not client.cached(page_key(s, b))]
        eta = len(todo) * (args.interval + 0.5) / 60
        print(f"{len(entries)} commanders > {args.min_decks} decks; {len(todo)} pages to fetch (~{eta:.0f} min)")
        for n, (slug, budget) in enumerate(todo, 1):
            page = edhrec.fetch_commander(client, slug, budget)
            status = "ok" if page else "missing"
            print(f"[{n}/{len(todo)}] {slug}{' (budget)' if budget else ''}: {status}")
    except BudgetExhausted as e:
        print(f"stopped: {e}. Re-run to continue; cached pages are kept.")
    except Blocked as e:
        print(f"stopped, EDHREC may be refusing requests: {e}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\ninterrupted; re-run to continue.")
        return 130
    finally:
        print(f"{client.requests_made} EDHREC requests this run")
    return 0


def page_key(slug: str, budget: bool) -> str:
    return f"edhrec/commanders/{slug}/budget" if budget else f"edhrec/commanders/{slug}"


def cmd_build(args) -> int:
    # Build is cache-only for EDHREC: a budget of 0 makes any uncached page an error.
    client = PoliteClient(CACHE, max_requests=0)
    try:
        entries = load_index(client, args)
    except BudgetExhausted:
        print("EDHREC index not cached yet; run `crawl` first.", file=sys.stderr)
        return 1
    commanders = []
    missing = 0
    for e in entries:
        try:
            main = edhrec.fetch_commander(client, e.slug)
        except BudgetExhausted:
            missing += 1
            continue
        try:
            budget = edhrec.fetch_commander(client, e.slug, budget=True)
        except BudgetExhausted:
            budget = None
        commanders.append((e, main, budget))
    if missing:
        print(f"note: {missing} commanders not crawled yet; building with {len(commanders)}")

    sf = PoliteClient(CACHE, min_interval=0.2, jitter=0.1, max_age_days=1)
    cards, ignored = scryfall.build_card_db(sf, CACHE)
    meta = build_mod.build(cards, ignored, commanders, OUT, REPORT)
    print(f"wrote {OUT}: {meta}")
    print(f"unresolved EDHREC names: see {REPORT}")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="fcib", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("crawl", "build", "all"):
        s = sub.add_parser(name)
        s.add_argument("--min-decks", type=int, default=1000, help="keep commanders with more than this many decks")
        s.add_argument("--limit", type=int, help="only the N most popular commanders (for testing)")
        if name != "build":
            s.add_argument("--interval", type=float, default=2.0, help="seconds between EDHREC requests (plus up to 1s jitter)")
            s.add_argument("--max-requests", type=int, default=300, help="EDHREC request budget per run")
            s.add_argument("--max-age-days", type=float, help="refetch cached pages older than this (manual refresh)")
            s.add_argument("--no-budget", dest="budget", action="store_false", help="skip budget pages")
    args = p.parse_args(argv)

    if args.cmd == "crawl":
        return cmd_crawl(args)
    if args.cmd == "build":
        return cmd_build(args)
    rc = cmd_crawl(args)
    return rc or cmd_build(args)


if __name__ == "__main__":
    sys.exit(main())
