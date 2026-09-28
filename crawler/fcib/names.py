"""Card-name normalization. Must stay in sync with web/src/names.ts."""

from __future__ import annotations

import re
import unicodedata

_QUOTES = str.maketrans({"’": "'", "‘": "'", "“": '"', "”": '"', "–": "-", "—": "-"})
_LIGATURES = {"æ": "ae", "Æ": "ae", "œ": "oe", "Œ": "oe"}
_WS = re.compile(r"\s+")


def norm(name: str) -> str:
    """Lowercase, strip accents, unify quotes/ligatures, collapse whitespace."""
    for k, v in _LIGATURES.items():
        name = name.replace(k, v)
    name = unicodedata.normalize("NFKD", name.translate(_QUOTES))
    name = "".join(c for c in name if not unicodedata.combining(c))
    name = _WS.sub(" ", name.lower()).strip()
    return name.replace(" / ", " // ")
