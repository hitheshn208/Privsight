"""prepare-commit-msg hook: plain `git commit` opens the editor with the AI suggestion pre-filled.

Usage (git calls it): python -m cz_whackiest.prepare_msg <msg-file> [source] [sha]
Skips -m/-F messages, merges, squashes, amends and templates. Never fails the commit.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from .conventions import PREFIXES
from .suggest import suggest


def build_message(s, existing: str) -> str:
    out = [s.subject, ""]
    tag = "AI" if s.source == "ai" else "offline heuristic"
    out.append(f"# wHACKiest suggestion ({tag}, confidence {s.confidence:.0%}). Edit or keep it, save and close to commit.")
    if s.ambiguous:
        out.append("# This change is ambiguous - double-check the prefix.")
    for p, d in s.alternates:
        out.append(f"# alt: {p}: {d}")
    if s.split_hint:
        out.append(f"# Consider splitting this commit -> {s.split_hint}")
    out.append("# Prefixes: " + ", ".join(PREFIXES))
    return "\n".join(out) + "\n" + existing


def main(argv: list[str]) -> int:
    if not argv:
        return 0
    msg_file = Path(argv[0])
    # The pre-commit framework passes the source via env instead of argv.
    source = argv[1] if len(argv) > 1 else os.getenv("PRE_COMMIT_COMMIT_MSG_SOURCE", "")
    if source:  # message / template / merge / squash / commit (amend): respect what is there
        return 0
    try:
        s = suggest(verbose=True)
        if s is None:
            return 0
        existing = msg_file.read_text(encoding="utf-8") if msg_file.exists() else ""
        msg_file.write_text(build_message(s, existing), encoding="utf-8")
    except Exception as err:
        print(f"wHACKiest: could not suggest a message ({err})", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
