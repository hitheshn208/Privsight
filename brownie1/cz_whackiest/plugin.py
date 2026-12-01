"""Commitizen plugin: cz_customize + an AI layer that pre-fills the answers from the staged diff.

Config stays the standard [tool.commitizen.customize] block; only `name` changes to "cz_whackiest".
The `prefix` list question gets the AI choice preselected, the `message` input gets the AI
description pre-filled. The developer can accept with Enter, edit, or pick another prefix.
"""

from __future__ import annotations

import copy
import sys

from commitizen.cz.customize import CustomizeCommitsCz

from .conventions import PREFIXES
from .suggest import suggest
from .suggestion import render_panel

PREFIX_QUESTION = "prefix"
MESSAGE_QUESTION = "message"


def _choice_value(choice) -> str:
    return choice.get("value") if isinstance(choice, dict) else str(choice)


class WhackiestCz(CustomizeCommitsCz):
    def allowed_prefixes(self, questions: list[dict]) -> dict[str, str]:
        for q in questions:
            if q.get("name") == PREFIX_QUESTION and q.get("choices"):
                allowed = {}
                for c in q["choices"]:
                    value = _choice_value(c)
                    allowed[value] = PREFIXES.get(value) or (c.get("name", value) if isinstance(c, dict) else value)
                return allowed
        return dict(PREFIXES)

    def questions(self):
        questions = copy.deepcopy(super().questions())
        try:
            s = suggest(self.allowed_prefixes(questions), verbose=True)
        except Exception as err:  # git missing, not a repo, ...: plain commitizen behaviour
            print(f"wHACKiest: suggestion unavailable ({err})", file=sys.stderr)
            return questions
        if s is None:
            return questions

        print(render_panel(s), file=sys.stderr)
        for q in questions:
            if q.get("name") == PREFIX_QUESTION and q.get("type") == "list":
                q["default"] = s.prefix
                for c in q.get("choices", []):
                    if isinstance(c, dict) and c.get("value") == s.prefix:
                        c["name"] = f"{c.get('name', s.prefix)}  * suggested"
            elif q.get("name") == MESSAGE_QUESTION:
                q["default"] = s.description
        return questions
