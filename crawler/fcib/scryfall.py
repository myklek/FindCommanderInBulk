"""Scryfall bulk data → slim card database keyed by oracle_id.

Uses exactly one API call (the bulk-data index, cached for a day) plus bulk
downloads from data.scryfall.io, which are only re-downloaded when Scryfall
publishes a new file.
"""

from __future__ import annotations

import gzip
import json
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path

from .db import get_meta, now_iso, set_meta
from .http import PoliteClient
from .names import norm

BULK_INDEX = "https://api.scryfall.com/bulk-data"

# Layouts that are never real deck cards.
SKIP_LAYOUTS = {"token", "double_faced_token", "emblem", "art_series", "planar", "scheme", "vanguard", "reversible_token"}
# Printings whose price is not representative of a playable copy.
SKIP_PRICE_SET_TYPES = {"memorabilia", "token", "minigame"}

# Basic land types → color, to read which colors a fetch land can find.
BASIC_COLORS = {"Plains": "W", "Island": "U", "Swamp": "B", "Mountain": "R", "Forest": "G"}
WUBRG = "WUBRG"

TYPE_ORDER = ["Creature", "Land", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment"]

# Role → Scryfall oracle tag slugs (child tags are included automatically).
ROLE_TAGS = {
    "ramp": ["ramp"],
    "draw": ["card-advantage"],
    "removal": ["removal"],
    "wipe": ["sweeper"],
    "counter": ["counterspell"],
    "tutor": ["tutor"],
    "protection": ["protection"],
    "recursion": ["recursion"],
}
ROLES = list(ROLE_TAGS)


@dataclass
class Card:
    oracle_id: str
    name: str
    type: str
    basic: bool
    ci: str
    eur: float | None = None
    usd: float | None = None
    roles: int = 0
    printings: list[str] = field(default_factory=list)
    alt_names: set[str] = field(default_factory=set)
    faces: list[str] = field(default_factory=list)
    image_id: str | None = None
    image_rank: tuple = ()
    mv: float = 0.0
    # Lands only: colors (WUBRG order) the land can make or fetch.
    produces: str = ""
    # Commander-legal (not banned, not an un-card or Alchemy-only card).
    legal: bool = True


def primary_type(type_line: str) -> str:
    front = type_line.split(" // ")[0]
    for t in TYPE_ORDER:
        if t in front:
            return t
    return "Other"


def land_colors(c: dict) -> str:
    """Colors a land taps for, or can fetch (fetch lands make no mana themselves)."""
    colors = set(c.get("produced_mana") or [])
    faces = c.get("card_faces") or []
    text = c.get("oracle_text") or (faces[0].get("oracle_text", "") if faces else "")
    if "search your library for" in text.lower():
        found = {col for name, col in BASIC_COLORS.items() if name in text}
        colors |= found or (set(WUBRG) if "basic land card" in text.lower() else set())
    return "".join(x for x in WUBRG if x in colors)


def _oracle_id(c: dict) -> str | None:
    if c.get("oracle_id"):
        return c["oracle_id"]
    faces = c.get("card_faces") or []
    return faces[0].get("oracle_id") if faces else None


def _price(value) -> float | None:
    try:
        return float(value) if value else None
    except (TypeError, ValueError):
        return None


def _min(a: float | None, b: float | None) -> float | None:
    if a is None:
        return b
    if b is None:
        return a
    return min(a, b)


def fetch_bulk(client: PoliteClient, cache_dir: Path, kind: str) -> Path:
    index = client.get_json(BULK_INDEX, "scryfall/bulk-data")
    if index is None:
        raise RuntimeError("Scryfall bulk-data index unavailable")
    entry = next(d for d in index["data"] if d["type"] == kind)
    url = entry["jsonl_download_uri"]
    dest = cache_dir / "scryfall" / url.rsplit("/", 1)[1]
    if not dest.exists():
        print(f"downloading {kind} ({entry.get('compressed_size', 0) / 1e6:.0f} MB)…")
        client.download(url, dest)
        for old in dest.parent.glob(f"{url.rsplit('/', 1)[1].rsplit('-', 1)[0]}-*.jsonl.gz"):
            if old != dest:
                old.unlink()
    return dest


# Printings whose art makes a good, recognisable preview.
_REGULAR_SET_TYPES = {"core", "expansion", "commander", "masters", "draft_innovation", "starter", "duel_deck"}


def _image_rank(c: dict) -> tuple:
    """Higher is better: a real scan, a regular set, not a promo, English, black border, newest."""
    return (
        c.get("image_status") in ("highres_scan", "lowres"),
        c.get("set_type") in _REGULAR_SET_TYPES,
        not c.get("promo"),
        c.get("lang") == "en",
        c.get("border_color") == "black",
        c.get("released_at", ""),
    )


def _iter_jsonl(path: Path):
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            line = line.strip().rstrip(",")
            if line and line not in ("[", "]"):
                yield json.loads(line)


def load_cards(default_cards: Path) -> tuple[dict[str, Card], set[str]]:
    """Return paper cards by oracle_id, plus printing ids of tokens/art cards/etc."""
    cards: dict[str, Card] = {}
    ignored: set[str] = set()
    for c in _iter_jsonl(default_cards):
        if c.get("layout") in SKIP_LAYOUTS:
            ignored.add(c["id"])
            continue
        if "paper" not in c.get("games", []):
            continue
        oid = _oracle_id(c)
        if not oid:
            continue
        card = cards.get(oid)
        if card is None:
            type_line = c.get("type_line") or (c.get("card_faces") or [{}])[0].get("type_line", "")
            card = cards[oid] = Card(
                oracle_id=oid,
                name=c["name"],
                type=primary_type(type_line),
                basic="Basic" in type_line.split(" // ")[0] and "Land" in type_line,
                ci="".join(c.get("color_identity", [])),
                faces=[f["name"] for f in c.get("card_faces", []) if f.get("name")],
                mv=float(c.get("cmc") or 0),
                produces=land_colors(c) if "Land" in type_line.split(" // ")[0] else "",
                legal=(c.get("legalities") or {}).get("commander") == "legal",
            )
        card.printings.append(c["id"])
        rank = _image_rank(c)
        if rank > card.image_rank:
            card.image_id, card.image_rank = c["id"], rank
        if c.get("flavor_name"):
            card.alt_names.add(c["flavor_name"])
        if c.get("set_type") not in SKIP_PRICE_SET_TYPES and not c.get("oversized"):
            p = c.get("prices") or {}
            card.eur = _min(card.eur, _price(p.get("eur")) or _price(p.get("eur_foil")) or _price(p.get("eur_etched")))
            card.usd = _min(card.usd, _price(p.get("usd")) or _price(p.get("usd_foil")) or _price(p.get("usd_etched")))
    return cards, ignored


def apply_roles(cards: dict[str, Card], oracle_tags: Path) -> None:
    tags = {t["id"]: t for t in _iter_jsonl(oracle_tags)}
    by_slug = {t["slug"]: t for t in tags.values()}

    def closure(tid: str, seen: set[str]) -> set[str]:
        if tid in seen or tid not in tags:
            return set()
        seen.add(tid)
        out = {x["oracle_id"] for x in tags[tid].get("taggings", [])}
        for child in tags[tid].get("child_ids", []):
            out |= closure(child, seen)
        return out

    for bit, role in enumerate(ROLES):
        ids: set[str] = set()
        for slug in ROLE_TAGS[role]:
            if slug in by_slug:
                ids |= closure(by_slug[slug]["id"], set())
            else:
                print(f"warning: oracle tag {slug!r} not found")
        for oid in ids:
            if oid in cards:
                cards[oid].roles |= 1 << bit


class CardIndex:
    """Lookups from Scryfall printing id or card name to oracle_id."""

    def __init__(self, cards: dict[str, Card]):
        self.cards = cards
        self.by_printing: dict[str, str] = {}
        self.by_name: dict[str, str] = {}
        # Full names win over face names, which win over flavor names.
        for card in cards.values():
            for pid in card.printings:
                self.by_printing[pid] = card.oracle_id
            self.by_name.setdefault(norm(card.name), card.oracle_id)
        for card in cards.values():
            for face in card.faces:
                self.by_name.setdefault(norm(face), card.oracle_id)
        for card in cards.values():
            for alt in card.alt_names:
                self.by_name.setdefault(norm(alt), card.oracle_id)

    def resolve(self, printing_id: str | None, name: str | None) -> str | None:
        if printing_id and printing_id in self.by_printing:
            return self.by_printing[printing_id]
        if name:
            return self.by_name.get(norm(name))
        return None


def save_cards(conn: sqlite3.Connection, cards: dict[str, Card], ignored: set[str]) -> None:
    with conn:
        conn.execute("DELETE FROM printings")
        conn.execute("DELETE FROM cards")
        conn.executemany(
            "INSERT INTO cards(oracle_id, name, type, basic, ci, eur, usd, roles, faces, alt_names, image_id, mv, produces, legal)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (c.oracle_id, c.name, c.type, int(c.basic), c.ci, c.eur, c.usd, c.roles,
                 json.dumps(c.faces, ensure_ascii=False), json.dumps(sorted(c.alt_names), ensure_ascii=False), c.image_id,
                 c.mv, c.produces, int(c.legal))
                for c in cards.values()
            ],
        )
        conn.executemany(
            "INSERT OR IGNORE INTO printings(printing_id, oracle_id) VALUES (?, ?)",
            [(pid, c.oracle_id) for c in cards.values() for pid in c.printings] + [(pid, None) for pid in ignored],
        )
        set_meta(conn, "roles", ROLES)


def load_cards_db(conn: sqlite3.Connection) -> tuple[dict[str, Card], set[str]]:
    cards = {
        r["oracle_id"]: Card(
            oracle_id=r["oracle_id"], name=r["name"], type=r["type"], basic=bool(r["basic"]), ci=r["ci"],
            eur=r["eur"], usd=r["usd"], roles=r["roles"],
            faces=json.loads(r["faces"]), alt_names=set(json.loads(r["alt_names"])), image_id=r["image_id"],
            mv=r["mv"] or 0.0, produces=r["produces"] or "", legal=r["legal"] is None or bool(r["legal"]),
        )
        for r in conn.execute("SELECT * FROM cards")
    }
    ignored: set[str] = set()
    for pid, oid in conn.execute("SELECT printing_id, oracle_id FROM printings"):
        if oid is None:
            ignored.add(pid)
        elif oid in cards:
            cards[oid].printings.append(pid)
    return cards, ignored


def refresh_cards(conn: sqlite3.Connection, client: PoliteClient, cache_dir: Path) -> bool:
    """Reload the card tables when Scryfall has published new bulk files. Returns True if reloaded."""
    default_cards = fetch_bulk(client, cache_dir, "default_cards")
    oracle_tags = fetch_bulk(client, cache_dir, "oracle_tags")
    # Bump the version when the parsed card format changes, to force a reload.
    source = f"v3 {default_cards.name} {oracle_tags.name}"
    if get_meta(conn, "scryfall_source") == source:
        return False
    print("parsing Scryfall bulk data…")
    cards, ignored = load_cards(default_cards)
    apply_roles(cards, oracle_tags)
    save_cards(conn, cards, ignored)
    with conn:
        set_meta(conn, "scryfall_source", source)
        set_meta(conn, "scryfall_loaded_at", now_iso())
    print(f"{len(cards)} paper cards, {len(ignored)} token/art printings")
    return True
