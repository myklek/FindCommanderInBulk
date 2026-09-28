"""Combine the Scryfall card DB and cached EDHREC pages into the web app's JSON files."""

from __future__ import annotations

import json
import statistics
from datetime import datetime, timezone
from pathlib import Path

from .edhrec import CommanderPage, IndexEntry
from .scryfall import ROLES, TYPE_ORDER, Card, CardIndex

TYPES = TYPE_ORDER + ["Other", "Basic"]
SRC_MAIN, SRC_BUDGET = 1, 2


def eur_per_usd(cards: dict[str, Card]) -> float:
    """Median EUR/USD ratio over cards priced in both, used to estimate missing EUR."""
    ratios = [c.eur / c.usd for c in cards.values() if c.eur and c.usd and c.usd >= 0.5]
    return statistics.median(ratios) if ratios else 0.9


def _printing_key(printing_id: str) -> str:
    # 12 hex chars (48 bits) keep collisions negligible for ~100k printings
    # while roughly halving the file versus full UUIDs.
    return printing_id.replace("-", "")[:12]


def build(
    cards: dict[str, Card],
    ignored_printings: set[str],
    commanders: list[tuple[IndexEntry, CommanderPage | None, CommanderPage | None]],
    out_dir: Path,
    report_path: Path,
) -> dict:
    index = CardIndex(cards)
    ordered = sorted(cards.values(), key=lambda c: c.name)
    idx_of = {c.oracle_id: i for i, c in enumerate(ordered)}
    rate = eur_per_usd(cards)

    sections: list[str] = []
    sec_idx: dict[str, int] = {}
    unresolved: dict[str, int] = {}
    out_commanders = []

    for entry, main, budget in commanders:
        if main is None:
            unresolved[f"(commander page missing) {entry.slug}"] = 1
            continue
        cmd_idx = []
        for pid, name in zip(main.commander_ids, main.commander_names):
            oid = index.resolve(pid, name)
            if oid:
                cmd_idx.append(idx_of[oid])
            else:
                unresolved[f"(commander) {name}"] = unresolved.get(f"(commander) {name}", 0) + 1

        merged: dict[int, list] = {}
        for page, src in ((main, SRC_MAIN), (budget, SRC_BUDGET)):
            if page is None:
                continue
            for v in page.cards:
                oid = index.resolve(v.printing_id, v.name)
                if oid is None:
                    unresolved[v.name] = unresolved.get(v.name, 0) + 1
                    continue
                i = idx_of[oid]
                if i in cmd_idx or cards[oid].basic:
                    continue
                if v.section not in sec_idx:
                    sec_idx[v.section] = len(sections)
                    sections.append(v.section)
                if i in merged:
                    merged[i][2] |= src
                else:
                    merged[i] = [v.synergy, v.inclusion, src, sec_idx[v.section]]

        ids = list(merged)
        out_commanders.append(
            {
                "slug": entry.slug,
                "name": " // ".join(main.commander_names) or entry.name,
                "decks": entry.decks,
                "rank": entry.rank,
                "ci": main.color_identity,
                "cmd": cmd_idx,
                "c": ids,
                "s": [round(merged[i][0] * 1000) for i in ids],
                "i": [round(merged[i][1] * 1000) for i in ids],
                "src": [merged[i][2] for i in ids],
                "sec": [merged[i][3] for i in ids],
            }
        )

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
        # Universes Beyond / Godzilla-style alternate names, normalized on the client.
        "alt": {alt: idx_of[c.oracle_id] for c in ordered for alt in sorted(c.alt_names)},
    }
    # -1 marks tokens/emblems/art cards so the web app can skip them silently.
    printings = {_printing_key(pid): -1 for pid in ignored_printings}
    printings.update({_printing_key(pid): idx_of[c.oracle_id] for c in ordered for pid in c.printings})
    meta = {
        "built_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "commanders": len(out_commanders),
        "cards": len(ordered),
        "eur_per_usd": round(rate, 4),
        "unresolved_edhrec_names": len(unresolved),
    }
    commanders_json = {"meta": meta, "sections": sections, "commanders": out_commanders}

    out_dir.mkdir(parents=True, exist_ok=True)
    for name, obj in (("cards.json", cards_json), ("printings.json", printings), ("commanders.json", commanders_json)):
        with open(out_dir / name, "w", encoding="utf-8") as f:
            json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)

    report_path.parent.mkdir(parents=True, exist_ok=True)
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "unresolved": dict(sorted(unresolved.items(), key=lambda kv: -kv[1]))}, f, indent=1, ensure_ascii=False)
    return meta
