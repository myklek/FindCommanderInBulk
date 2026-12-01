import unittest

from fcib import edhrec
from fcib.names import norm
from fcib.scryfall import Card, CardIndex, primary_type


class NormTest(unittest.TestCase):
    def test_accents_and_case(self):
        self.assertEqual(norm("Lim-Dûl the Necromancer"), "lim-dul the necromancer")

    def test_ligature(self):
        self.assertEqual(norm("Æther Vial"), "aether vial")

    def test_curly_quotes(self):
        self.assertEqual(norm("Urza’s Saga"), "urza's saga")

    def test_split_separator(self):
        self.assertEqual(norm("Fire / Ice"), "fire // ice")
        self.assertEqual(norm("Fire  //  Ice"), "fire // ice")


class PrimaryTypeTest(unittest.TestCase):
    def test_priority(self):
        self.assertEqual(primary_type("Artifact Creature — Golem"), "Creature")
        self.assertEqual(primary_type("Artifact Land"), "Land")
        self.assertEqual(primary_type("Legendary Enchantment"), "Enchantment")

    def test_mdfc_uses_front(self):
        self.assertEqual(primary_type("Sorcery // Land"), "Sorcery")


def _card(oid, name, faces=(), printings=(), alts=()):
    return Card(oid, name, "Creature", False, "", printings=list(printings), faces=list(faces), alt_names=set(alts))


class CardIndexTest(unittest.TestCase):
    def setUp(self):
        self.idx = CardIndex(
            {
                "a": _card("a", "Delver of Secrets // Insectile Aberration", ["Delver of Secrets", "Insectile Aberration"], ["p1"]),
                "b": _card("b", "Fire // Ice", ["Fire", "Ice"], ["p2"]),
                "c": _card("c", "Fire", printings=["p3"]),  # a real full name beats a face name
                "d": _card("d", "Dirge Bat", alts=["Battra, Dark Destroyer"]),
            }
        )

    def test_printing_first(self):
        self.assertEqual(self.idx.resolve("p1", "garbage"), "a")

    def test_face_and_full(self):
        self.assertEqual(self.idx.resolve(None, "Delver of Secrets"), "a")
        self.assertEqual(self.idx.resolve(None, "Fire // Ice"), "b")
        self.assertEqual(self.idx.resolve(None, "Fire"), "c")

    def test_flavor_name(self):
        self.assertEqual(self.idx.resolve(None, "Battra, Dark Destroyer"), "d")

    def test_unknown(self):
        self.assertIsNone(self.idx.resolve("nope", "Not A Card"))


def _page(cardlists, card):
    return {"header": "X", "container": {"json_dict": {"card": card, "cardlists": cardlists}}}


class ParseTest(unittest.TestCase):
    def test_single(self):
        page = edhrec.parse_commander(
            _page(
                [{"header": "Creatures", "cardviews": [{"id": "p1", "name": "A", "synergy": 0.3, "num_decks": 50, "potential_decks": 200}]}],
                {"id": "c1", "name": "Cmd", "color_identity": ["G", "W"]},
            )
        )
        self.assertEqual(page.color_identity, "WG")
        self.assertEqual(page.commander_names, ["Cmd"])
        self.assertAlmostEqual(page.cards[0].inclusion, 0.25)
        self.assertEqual(page.cards[0].section, "Creatures")

    def test_pair(self):
        page = edhrec.parse_commander(
            _page([], {"cards": [{"id": "t", "name": "Thrasios", "color_identity": ["G", "U"]}, {"id": "y", "name": "Tymna", "color_identity": ["W", "B"]}]})
        )
        self.assertEqual(page.commander_ids, ["t", "y"])
        self.assertEqual(page.color_identity, "WUBG")


class FakeClient:
    def __init__(self, pages):
        self.pages = pages
        self.calls = []

    def get_json(self, url, key, force=False):
        path = url.removeprefix(edhrec.BASE)
        self.calls.append(path)
        return self.pages.get(path)


def _index(decks, more=None):
    views = [{"slug": f"c{d}", "name": f"C{d}", "num_decks": d} for d in decks]
    return {"container": {"json_dict": {"cardlists": [{"cardviews": views, "more": more}]}}}


class IndexTest(unittest.TestCase):
    def test_stops_at_cutoff(self):
        client = FakeClient(
            {
                "commanders/year.json": _index([5000, 3000], more="commanders/year-past2years-1.json"),
                # continuation pages are not wrapped in container/json_dict
                "commanders/year-past2years-1.json": _index([2000, 1000, 900], more="commanders/year-past2years-2.json")["container"]["json_dict"]["cardlists"][0],
            }
        )
        got = [e.decks for e in edhrec.iter_index(client, 1000)]
        self.assertEqual(got, [5000, 3000, 2000])
        self.assertEqual(len(client.calls), 2)


if __name__ == "__main__":
    unittest.main()


class LandColorsTest(unittest.TestCase):
    def test_land_colors(self):
        from fcib.scryfall import land_colors

        self.assertEqual(land_colors({"produced_mana": ["G", "U"]}), "UG")
        fetch = "{T}, Pay 1 life, Sacrifice Polluted Delta: Search your library for an Island or Swamp card, put it onto the battlefield."
        self.assertEqual(land_colors({"oracle_text": fetch}), "UB")
        wilds = "{T}, Sacrifice Evolving Wilds: Search your library for a basic land card, put it onto the battlefield tapped."
        self.assertEqual(land_colors({"oracle_text": wilds}), "WUBRG")
        self.assertEqual(land_colors({"produced_mana": ["C"]}), "")


class RefreshPlanTest(unittest.TestCase):
    def test_new_grown_and_oldest_share(self):
        from fcib.edhrec import IndexEntry, page_key
        from fcib.refresh import plan_refresh

        entries = [IndexEntry(f"c{i}", f"C{i}", 2000, i) for i in range(8)]
        entries.append(IndexEntry("fresh", "Fresh", 1500, 9))  # never crawled
        prev = {f"c{i}": 2000 for i in range(8)}
        prev["c7"] = 1500  # 2000 decks now: grew 33%
        times = {}
        for i in range(8):
            times[page_key(f"c{i}")] = 100 + i  # c0 oldest
            times[page_key(f"c{i}", True)] = 200 - i  # c7 oldest budget page
        plan = plan_refresh(entries, prev, times, share=0.25)
        self.assertEqual(plan.new, [("fresh", False), ("fresh", True)])
        self.assertEqual(plan.grown, [("c7", False), ("c7", True)])
        # 7 remaining pages per kind × 0.25 → 2 oldest of each
        self.assertEqual(plan.rolling, [("c0", False), ("c1", False), ("c6", True), ("c5", True)])

    def test_empty_cache_is_a_full_crawl(self):
        from fcib.edhrec import IndexEntry
        from fcib.refresh import plan_refresh

        entries = [IndexEntry(f"c{i}", f"C{i}", 2000, i) for i in range(3)]
        plan = plan_refresh(entries, {}, {}, budget_pages=False)
        self.assertEqual(len(plan.new), 3)
        self.assertEqual(plan.grown + plan.rolling, [])
