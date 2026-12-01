"""EDHREC JSON client (json.edhrec.com, unofficial). Crawl slowly; everything is cached."""

from __future__ import annotations

from dataclasses import dataclass

from .http import PoliteClient

BASE = "https://json.edhrec.com/pages/"
INDEX_FIRST = "commanders/year.json"
# EDHREC's overall top-cards ranking leaves lands out; they have their own ranking.
TOP_CARD_RANKINGS = ("top/year.json", "top/lands.json")


@dataclass
class IndexEntry:
    slug: str
    name: str
    decks: int
    rank: int


@dataclass
class TopCard:
    printing_id: str | None
    name: str
    decks: int
    potential: int  # decks whose color identity allows the card
    rank: int


@dataclass
class CardView:
    printing_id: str | None
    name: str
    synergy: float
    inclusion: float
    section: str


@dataclass
class CommanderPage:
    header: str
    commander_ids: list[str]
    commander_names: list[str]
    color_identity: str
    cards: list[CardView]


def _key(path: str) -> str:
    return "edhrec/" + path.removesuffix(".json")


def page_path(slug: str, budget: bool = False) -> str:
    return f"commanders/{slug}/budget.json" if budget else f"commanders/{slug}.json"


def page_key(slug: str, budget: bool = False) -> str:
    return _key(page_path(slug, budget))


TOP_CARDS_KEY = "edhrec/" + TOP_CARD_RANKINGS[0].removesuffix(".json")


def _iter_ranked(client: PoliteClient, first: str, min_decks: int, force: bool = False):
    """Yield raw cardviews with more than ``min_decks`` decks from a paginated ranking.

    Rankings are sorted by deck count, so paging stops at the first page that
    drops below the cutoff.
    """
    path: str | None = first
    while path:
        page = client.get_json(BASE + path, _key(path), force)
        if page is None:
            raise RuntimeError(f"EDHREC ranking page missing: {path}")
        # First page wraps the list in container/json_dict; continuation pages are flat.
        lists = page["container"]["json_dict"]["cardlists"] if "container" in page else [page]
        views = [v for cl in lists for v in cl["cardviews"]]
        for v in views:
            if v["num_decks"] > min_decks:
                yield v
        if not views or views[-1]["num_decks"] <= min_decks:
            return
        path = lists[-1].get("more")


def iter_index(client: PoliteClient, min_decks: int, force: bool = False):
    """Yield commanders (incl. partner/background pairs) with more than ``min_decks`` decks."""
    for v in _iter_ranked(client, INDEX_FIRST, min_decks, force):
        yield IndexEntry(slug=v["slug"], name=v["name"], decks=v["num_decks"], rank=v.get("rank", 0))


def iter_top_cards(client: PoliteClient, min_decks: int, force: bool = False):
    """Yield cards ranked by how many decks play them, down to ``min_decks``: the overall
    (nonland, past 2 years) ranking, then the land ranking. ``rank`` is within its ranking."""
    for first in TOP_CARD_RANKINGS:
        for rank, v in enumerate(_iter_ranked(client, first, min_decks, force), 1):
            yield TopCard(
                printing_id=v.get("id"),
                name=v["name"],
                decks=v["num_decks"],
                potential=v.get("potential_decks") or 0,
                rank=rank,
            )


def fetch_commander(client: PoliteClient, slug: str, budget: bool = False, force: bool = False) -> CommanderPage | None:
    path = page_path(slug, budget)
    data = client.get_json(BASE + path, _key(path), force)
    return parse_commander(data) if data else None


def parse_commander(data: dict) -> CommanderPage:
    jd = data["container"]["json_dict"]
    card = jd.get("card") or {}
    parts = card.get("cards") or [card]  # pair pages nest both commanders
    ci = sorted({c for p in parts for c in p.get("color_identity", [])}, key="WUBRG".index)
    cards: list[CardView] = []
    for cl in jd.get("cardlists", []):
        for v in cl.get("cardviews", []):
            potential = v.get("potential_decks") or 0
            cards.append(
                CardView(
                    printing_id=v.get("id"),
                    name=v["name"],
                    synergy=float(v.get("synergy") or 0.0),
                    inclusion=(v.get("num_decks", 0) / potential) if potential else 0.0,
                    section=cl.get("header", ""),
                )
            )
    return CommanderPage(
        header=data.get("header", ""),
        commander_ids=[p["id"] for p in parts if p.get("id")],
        commander_names=[p["name"] for p in parts if p.get("name")],
        color_identity="".join(ci),
        cards=cards,
    )
