import json
import tempfile
import time
import unittest
from pathlib import Path

from fcib import build, db, edhrec
from fcib.http import BudgetExhausted, PoliteClient
from fcib.scryfall import Card, load_cards_db, save_cards


def _card(oid, name, type_="Creature", basic=False, eur=1.0, printings=()):
    return Card(oid, name, type_, basic, "G", eur=eur, usd=None, roles=1, printings=list(printings))


def _page(cmd, views, header="Creatures"):
    return {"header": "X", "container": {"json_dict": {"card": cmd, "cardlists": [{"header": header, "cardviews": views}]}}}


def _view(pid, name, syn, n, pot):
    return {"id": pid, "name": name, "synergy": syn, "num_decks": n, "potential_decks": pot}


class PageStoreTest(unittest.TestCase):
    def setUp(self):
        self.conn = db.connect(":memory:")
        self.store = db.PageStore(self.conn)

    def test_roundtrip_and_missing(self):
        self.store.put("k", "u", 200, {"a": [1, 2]})
        self.store.put("gone", "u2", 404, None)
        self.assertEqual(db.PageStore.decode(self.store.get("k")["body"]), {"a": [1, 2]})
        self.assertIsNone(self.store.get("gone")["body"])

    def test_client_serves_cache_without_network(self):
        self.store.put("k", "u", 200, {"x": 1})
        self.store.put("gone", "u", 404, None)
        client = PoliteClient(self.store, max_requests=0)
        self.assertEqual(client.get_json("http://unused", "k"), {"x": 1})
        self.assertIsNone(client.get_json("http://unused", "gone"))
        with self.assertRaises(BudgetExhausted):
            client.get_json("http://unused", "not-cached")

    def test_max_age_marks_old_pages_stale(self):
        self.store.put("old", "u", 200, {}, fetched_at=time.time() - 10 * 86400)
        self.assertFalse(PoliteClient(self.store, max_age_days=7).cached("old"))
        self.assertTrue(PoliteClient(self.store).cached("old"))

    def test_import_file_cache(self):
        import gzip

        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "edhrec/commanders").mkdir(parents=True)
            with gzip.open(root / "edhrec/commanders/foo.json.gz", "wt") as f:
                json.dump({"hi": 1}, f)
            (root / "edhrec/commanders/bar.missing").touch()
            n = db.import_file_cache(self.store, root, {"edhrec": edhrec.BASE})
        self.assertEqual(n, 2)
        self.assertEqual(db.PageStore.decode(self.store.get("edhrec/commanders/foo")["body"]), {"hi": 1})
        self.assertEqual(self.store.get("edhrec/commanders/bar")["status"], 404)


class IngestExportTest(unittest.TestCase):
    def test_end_to_end(self):
        conn = db.connect(":memory:")
        store = db.PageStore(conn)
        save_cards(
            conn,
            {
                "o-cmd": _card("o-cmd", "Cmd", printings=["p-cmd"]),
                "o-a": _card("o-a", "Alpha", printings=["p-a"]),
                "o-b": _card("o-b", "Beta", eur=None, printings=["p-b"]),
                "o-forest": _card("o-forest", "Forest", "Land", basic=True, printings=["p-f"]),
            },
            ignored={"p-token"},
        )
        cards, ignored = load_cards_db(conn)
        self.assertEqual(ignored, {"p-token"})
        self.assertEqual(cards["o-a"].printings, ["p-a"])

        cmd = {"id": "p-cmd", "name": "Cmd", "color_identity": ["G"]}
        store.put(edhrec.page_key("cmd"), "u", 200, _page(cmd, [
            _view("p-a", "Alpha", 0.5, 50, 100),
            _view("p-f", "Forest", 0.0, 90, 100),       # basic: dropped on export
            _view("zzz", "Unknown Card", 0.1, 1, 10),  # unresolved
        ]))
        store.put(edhrec.page_key("cmd", True), "u", 200, _page(cmd, [
            _view("p-a", "Alpha", 0.4, 40, 100),
            _view("p-b", "Beta", 0.2, 20, 100),
        ]))

        client = PoliteClient(store, max_requests=0)
        entries = [edhrec.IndexEntry("cmd", "Cmd", 5000, 1), edhrec.IndexEntry("uncrawled", "U", 4000, 2)]
        self.assertEqual(build.ingest(conn, client, entries), (1, 1))

        with tempfile.TemporaryDirectory() as d:
            out = Path(d)
            meta = build.export(conn, out / "data", out / "report.json")
            cards_json = json.loads((out / "data/cards.json").read_text())
            commanders = json.loads((out / "data/commanders.json").read_text())["commanders"]
            printings = json.loads((out / "data/printings.json").read_text())
            report = json.loads((out / "report.json").read_text())

        self.assertEqual(meta["commanders"], 1)
        c = commanders[0]
        names = cards_json["name"]
        self.assertEqual([names[i] for i in c["cmd"]], ["Cmd"])
        self.assertEqual([names[i] for i in c["c"]], ["Alpha", "Beta"])
        self.assertEqual(c["s"], [500, 200])       # main-page synergy wins for Alpha
        self.assertEqual(c["src"], [3, 2])          # Alpha on both pages, Beta budget only
        self.assertEqual(c["ci"], "G")
        self.assertEqual(printings["ptoken"[:12]], -1)
        self.assertEqual(report["unresolved"], {"Unknown Card": 1})


class CardStatsTest(unittest.TestCase):
    def test_ranking_ingest_and_export(self):
        conn = db.connect(":memory:")
        store = db.PageStore(conn)
        save_cards(conn, {"o-a": _card("o-a", "Alpha", printings=["p-a"]), "o-b": _card("o-b", "Beta", printings=["p-b"])}, set())
        first = {"container": {"json_dict": {"cardlists": [{"cardviews": [
            {"id": "p-a", "name": "Alpha", "num_decks": 900, "potential_decks": 1000},
            {"id": "zzz", "name": "Nope", "num_decks": 500, "potential_decks": 1000},
        ], "more": "top/year-past2years-1.json"}]}}}
        second = {"cardviews": [{"id": None, "name": "Beta", "num_decks": 10, "potential_decks": 400}]}  # name fallback
        store.put("edhrec/top/year", "u", 200, first)
        client = PoliteClient(store, max_requests=0)
        self.assertEqual(build.ingest_card_stats(conn, client, 0), (1, False))  # second page not cached yet
        store.put("edhrec/top/year-past2years-1", "u", 200, second)
        self.assertEqual(build.ingest_card_stats(conn, client, 0), (2, False))  # land ranking not cached yet
        lands = {"container": {"json_dict": {"cardlists": [{"cardviews": [
            {"id": "p-l", "name": "Lotus Field", "num_decks": 300, "potential_decks": 1000},
        ]}]}}}
        save_cards(conn, {"o-a": _card("o-a", "Alpha", printings=["p-a"]), "o-b": _card("o-b", "Beta", printings=["p-b"]),
                          "o-l": _card("o-l", "Lotus Field", "Land", printings=["p-l"])}, set())
        store.put("edhrec/top/lands", "u", 200, lands)
        self.assertEqual(build.ingest_card_stats(conn, client, 0), (3, True))
        with tempfile.TemporaryDirectory() as d:
            meta = build.export(conn, Path(d) / "data", Path(d) / "report.json")
            played = json.loads((Path(d) / "data/cards.json").read_text())["played"]
            report = json.loads((Path(d) / "report.json").read_text())
        names = ["Alpha", "Beta", "Lotus Field"]  # cards.json is sorted by name
        self.assertEqual(sorted(names[i] for i in played["card"]), names)
        by_name = {names[c]: (d, p) for c, d, p in zip(played["card"], played["decks"], played["potential"])}
        self.assertEqual(by_name, {"Alpha": (900, 1000), "Beta": (10, 400), "Lotus Field": (300, 1000)})
        self.assertEqual(meta["ranked_cards"], 3)
        self.assertIn("(top cards) Nope", report["unresolved"])


if __name__ == "__main__":
    unittest.main()
