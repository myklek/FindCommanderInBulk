"""SQLite store: raw fetched pages plus the parsed Scryfall/EDHREC tables.

Query it directly with e.g. `sqlite3 crawler/fcib.sqlite`; see SCHEMA below.
"""

from __future__ import annotations

import gzip
import json
import sqlite3
import time
import zlib
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = """
-- Raw HTTP cache. body = zlib-compressed JSON; NULL when status is 403/404 (page missing).
CREATE TABLE IF NOT EXISTS pages (
    key        TEXT PRIMARY KEY,
    url        TEXT NOT NULL,
    status     INTEGER NOT NULL,
    fetched_at REAL NOT NULL,          -- unix time
    body       BLOB
);

-- One row per paper card (Scryfall oracle card).
CREATE TABLE IF NOT EXISTS cards (
    oracle_id  TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,          -- primary type of the front face
    basic      INTEGER NOT NULL,
    ci         TEXT NOT NULL,          -- color identity, WUBRG order
    eur        REAL,                   -- cheapest paper printing
    usd        REAL,
    roles      INTEGER NOT NULL,       -- bitmask, see meta.roles
    faces      TEXT NOT NULL,          -- JSON list of face names
    alt_names  TEXT NOT NULL,          -- JSON list of flavor names
    image_id   TEXT,                   -- printing id used for the card image (cards.scryfall.io)
    mv         REAL,                   -- mana value
    produces   TEXT,                   -- lands: colors it makes or fetches, WUBRG order
    legal      INTEGER                 -- 1 if legal in Commander
);
CREATE INDEX IF NOT EXISTS cards_name ON cards(name);

-- Scryfall printing id -> oracle_id; oracle_id NULL for tokens/emblems/art cards.
CREATE TABLE IF NOT EXISTS printings (
    printing_id TEXT PRIMARY KEY,
    oracle_id   TEXT
);

-- EDHREC commanders and partner/background pairs.
CREATE TABLE IF NOT EXISTS commanders (
    slug        TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    decks       INTEGER NOT NULL,
    rank        INTEGER NOT NULL,
    ci          TEXT NOT NULL DEFAULT '',
    in_index    INTEGER NOT NULL,      -- 1 if in the latest index above the deck cutoff
    has_main    INTEGER NOT NULL DEFAULT 0,
    has_budget  INTEGER NOT NULL DEFAULT 0,
    ingested_at TEXT
);

-- The commander card(s) of each entry (two for pairs).
CREATE TABLE IF NOT EXISTS commander_parts (
    slug      TEXT NOT NULL REFERENCES commanders(slug),
    position  INTEGER NOT NULL,
    name      TEXT NOT NULL,
    oracle_id TEXT,
    PRIMARY KEY (slug, position)
);

-- EDHREC card lists. page = 'main' or 'budget'.
CREATE TABLE IF NOT EXISTS commander_cards (
    slug      TEXT NOT NULL REFERENCES commanders(slug),
    page      TEXT NOT NULL,
    oracle_id TEXT NOT NULL,
    synergy   REAL NOT NULL,
    inclusion REAL NOT NULL,           -- num_decks / potential_decks
    section   TEXT NOT NULL,
    position  INTEGER NOT NULL,
    PRIMARY KEY (slug, page, oracle_id)
);
CREATE INDEX IF NOT EXISTS commander_cards_card ON commander_cards(oracle_id);

-- EDHREC's global card ranking (top/year.json): decks playing the card, and decks that could.
CREATE TABLE IF NOT EXISTS card_stats (
    oracle_id  TEXT PRIMARY KEY,
    decks      INTEGER NOT NULL,
    potential  INTEGER NOT NULL,
    rank       INTEGER NOT NULL
);

-- EDHREC cards that could not be matched to a Scryfall card.
CREATE TABLE IF NOT EXISTS unresolved (
    slug        TEXT NOT NULL,
    page        TEXT NOT NULL,
    name        TEXT NOT NULL,
    printing_id TEXT
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def connect(path: Path | str) -> sqlite3.Connection:
    # Generous lock wait: `build` may run while a crawl is writing pages.
    conn = sqlite3.connect(path, timeout=60)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.executescript(SCHEMA)
    _migrate(conn)
    return conn


def _migrate(conn: sqlite3.Connection) -> None:
    """Add columns introduced after a database was created."""
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(cards)")}
    if "image_id" not in cols:
        conn.execute("ALTER TABLE cards ADD COLUMN image_id TEXT")
    for col, decl in (("mv", "REAL"), ("produces", "TEXT"), ("legal", "INTEGER")):
        if col not in cols:
            conn.execute(f"ALTER TABLE cards ADD COLUMN {col} {decl}")


def get_meta(conn: sqlite3.Connection, key: str) -> str | None:
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else None


def set_meta(conn: sqlite3.Connection, key: str, value) -> None:
    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value if isinstance(value, str) else json.dumps(value)),
    )


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class PageStore:
    """HTTP response cache in the `pages` table."""

    def __init__(self, conn: sqlite3.Connection):
        self.conn = conn

    def get(self, key: str) -> sqlite3.Row | None:
        return self.conn.execute("SELECT status, fetched_at, body FROM pages WHERE key = ?", (key,)).fetchone()

    def put(self, key: str, url: str, status: int, data: dict | None, fetched_at: float | None = None) -> None:
        body = zlib.compress(json.dumps(data, separators=(",", ":")).encode(), 6) if data is not None else None
        self.conn.execute(
            "INSERT OR REPLACE INTO pages(key, url, status, fetched_at, body) VALUES (?, ?, ?, ?, ?)",
            (key, url, status, fetched_at or time.time(), body),
        )
        # Commit per page so an interrupted crawl keeps everything fetched so far.
        self.conn.commit()

    @staticmethod
    def decode(body: bytes) -> dict:
        return json.loads(zlib.decompress(body))


def import_file_cache(store: PageStore, cache_dir: Path, base_urls: dict[str, str]) -> int:
    """One-time import of the old `<key>.json.gz` / `<key>.missing` file cache."""
    n = 0
    for prefix, base in base_urls.items():
        root = cache_dir / prefix
        if not root.is_dir():
            continue
        for path in root.rglob("*"):
            if path.name.endswith(".json.gz"):
                rel, status = path.relative_to(cache_dir).as_posix().removesuffix(".json.gz"), 200
            elif path.name.endswith(".missing"):
                rel, status = path.relative_to(cache_dir).as_posix().removesuffix(".missing"), 404
            else:
                continue
            if store.get(rel):
                continue
            data = None
            if status == 200:
                with gzip.open(path, "rt", encoding="utf-8") as f:
                    data = json.load(f)
            url = base + rel.removeprefix(prefix + "/") + ".json"
            store.put(rel, url, status, data, fetched_at=path.stat().st_mtime)
            n += 1
    return n
