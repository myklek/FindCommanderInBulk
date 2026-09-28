"""EDHREC JSON client (json.edhrec.com, unofficial). Crawl slowly; everything is cached."""

from __future__ import annotations

from dataclasses import dataclass

from .http import PoliteClient

BASE = "https://json.edhrec.com/pages/"
INDEX_FIRST = "commanders/year.json"


@dataclass
class IndexEntry:
    slug: str
    name: str
    decks: int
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


def iter_index(client: PoliteClient, min_decks: int):
    """Yield commanders (incl. partner/background pairs) with more than ``min_decks`` decks.

    The index is sorted by deck count, so paging stops at the first page that
    drops below the cutoff.
    """
    path: str | None = INDEX_FIRST
    while path:
        page = client.get_json(BASE + path, _key(path))
        if page is None:
            raise RuntimeError(f"EDHREC index page missing: {path}")
        # First page wraps the list in container/json_dict; continuation pages are flat.
        lists = page["container"]["json_dict"]["cardlists"] if "container" in page else [page]
        views = [v for cl in lists for v in cl["cardviews"]]
        for v in views:
            if v["num_decks"] > min_decks:
                yield IndexEntry(slug=v["slug"], name=v["name"], decks=v["num_decks"], rank=v.get("rank", 0))
        if not views or views[-1]["num_decks"] <= min_decks:
            return
        path = lists[-1].get("more")


def fetch_commander(client: PoliteClient, slug: str, budget: bool = False) -> CommanderPage | None:
    path = page_path(slug, budget)
    data = client.get_json(BASE + path, _key(path))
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
