"""suggest(): staged diff -> Suggestion, via the LLM with the offline heuristic as fallback."""

from __future__ import annotations

import sys

from . import llm
from .conventions import PREFIXES
from .diff import StagedDiff, read_staged
from .fallback import classify
from .prompt import system_prompt, user_prompt
from .suggestion import Suggestion, clean_description


def _from_ai(data: dict, allowed: dict[str, str], heuristic: Suggestion) -> Suggestion:
    prefix = str(data.get("prefix", "")).strip().lower()
    if prefix not in allowed:
        raise ValueError(f"LLM returned unknown prefix {prefix!r}")
    description = clean_description(data.get("description", ""), prefix)
    if not description:
        raise ValueError("LLM returned an empty description")
    try:
        confidence = max(0.0, min(1.0, float(data.get("confidence", 0.7))))
    except (TypeError, ValueError):
        confidence = 0.7

    alternates = []
    for alt in data.get("alternates") or []:
        if isinstance(alt, dict):
            alt = [alt.get("prefix", ""), alt.get("description", "")]
        if isinstance(alt, (list, tuple)) and len(alt) >= 2:
            p = str(alt[0]).strip().lower()
            if p in allowed and p != prefix:
                alternates.append((p, clean_description(alt[1], p)))
    split_hint = " ".join(str(data.get("split_hint") or "").split())
    return Suggestion(prefix, description, confidence, alternates[:2], split_hint, source="ai")


def suggest(allowed: dict[str, str] | None = None, diff: StagedDiff | None = None, verbose: bool = False) -> Suggestion | None:
    """None when nothing is staged. Never raises for LLM problems."""
    allowed = allowed or PREFIXES
    diff = diff if diff is not None else read_staged()
    if diff.empty:
        return None

    heuristic = classify(diff)
    if heuristic.prefix not in allowed:
        heuristic.prefix = next(iter(allowed))

    cfg = llm.settings()
    if cfg is None:
        if verbose:
            print("wHACKiest: no LLM configured (backend/.env) - using offline heuristic.", file=sys.stderr)
        return heuristic
    try:
        data = llm.complete_json(system_prompt(allowed), user_prompt(diff, heuristic), cfg)
        return _from_ai(data, allowed, heuristic)
    except Exception as err:  # network, auth, timeout, bad JSON: degrade, never block the commit
        if verbose:
            print(f"wHACKiest: AI suggestion failed ({type(err).__name__}: {err}) - using offline heuristic.", file=sys.stderr)
        return heuristic
