"""Partial weekly refresh: fetch only the EDHREC pages that are new, fast-changing or oldest.

Every run refetches the commander index (deck counts), then:
- commanders not crawled yet (new to the index, e.g. after a set release);
- commanders whose deck count grew by ``growth`` or more since they were last ingested;
- the oldest ``share`` of the other main pages, and of the budget pages, so every page is
  refreshed within about 1 / share runs;
- the top-cards ranking when it is older than ``cards_max_age_days`` (a paginated chain,
  so it is refetched whole).
With an empty cache everything is new, so the first run is a full crawl.
"""

from __future__ import annotations

import math
import sqlite3
import time
from dataclasses import dataclass

from . import edhrec
from .edhrec import IndexEntry


@dataclass
class RefreshPlan:
    new: list[tuple[str, bool]]
    grown: list[tuple[str, bool]]
    rolling: list[tuple[str, bool]]

    @property
    def pages(self) -> list[tuple[str, bool]]:
        return self.new + self.grown + self.rolling


def plan_refresh(
    entries: list[IndexEntry],
    prev_decks: dict[str, int],
    fetched_at: dict[str, float],
    budget_pages: bool = True,
    growth: float = 0.10,
    share: float = 0.25,
) -> RefreshPlan:
    """Pick (slug, budget?) pages to fetch. ``fetched_at`` maps page keys to fetch times."""
    new: list[tuple[str, bool]] = []
    grown: list[tuple[str, bool]] = []
    rest: dict[bool, list[tuple[float, str]]] = {False: [], True: []}
    kinds = (False, True) if budget_pages else (False,)
    for e in entries:
        prev = prev_decks.get(e.slug)
        is_grown = prev is not None and prev > 0 and e.decks >= prev * (1 + growth)
        for budget in kinds:
            t = fetched_at.get(edhrec.page_key(e.slug, budget))
            if t is None:
                new.append((e.slug, budget))
            elif is_grown:
                grown.append((e.slug, budget))
            else:
                rest[budget].append((t, e.slug))
    rolling: list[tuple[str, bool]] = []
    for budget in kinds:
        pages = sorted(rest[budget])  # oldest first; ties keep index (popularity) order
        n = math.ceil(len(pages) * share)
        rolling += [(slug, budget) for _, slug in pages[:n]]
    return RefreshPlan(new, grown, rolling)


def page_times(conn: sqlite3.Connection) -> dict[str, float]:
    return {r["key"]: r["fetched_at"] for r in conn.execute("SELECT key, fetched_at FROM pages WHERE key LIKE 'edhrec/commanders/%'")}


def ingested_decks(conn: sqlite3.Connection) -> dict[str, int]:
    """Deck counts as of the last build, i.e. around when each page was last ingested."""
    return {r["slug"]: r["decks"] for r in conn.execute("SELECT slug, decks FROM commanders WHERE ingested_at IS NOT NULL")}


def top_cards_due(conn: sqlite3.Connection, max_age_days: float) -> bool:
    row = conn.execute("SELECT fetched_at FROM pages WHERE key = ?", (edhrec.TOP_CARDS_KEY,)).fetchone()
    return row is None or time.time() - row["fetched_at"] >= max_age_days * 86400
