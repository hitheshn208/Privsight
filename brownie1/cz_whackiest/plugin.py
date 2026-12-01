"""Commitizen plugin: cz_customize + an AI layer that pre-fills the answers from the staged diff.

Config stays the standard [tool.commitizen.customize] block; only `name` changes to "cz_whackiest".
The `prefix` list question gets the AI choice preselected, the `message` input gets the AI
description pre-filled. The developer can accept with Enter, edit, or pick another prefix.
"""

from __future__ import annotations

import sys

from commitizen.cz.customize import CustomizeCommitsCz
from questionary import Choice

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
        # Plain dicts (the config gives tomlkit tables, which cannot hold Choice objects); the
        # config's own questions are never mutated.
        questions = [{k: (str(v) if isinstance(v, str) else v) for k, v in q.items()} for q in super().questions()]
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
                # questionary validates `default` against Choice objects (or plain strings) BEFORE it
                # converts dict choices, so the config's dicts must become Choice objects here.
                choices = []
                for c in q.get("choices", []):
                    choice = Choice.build(c)
                    if choice.value == s.prefix:
                        choice.title = f"{choice.title}  * suggested"
                    choices.append(choice)
                q["choices"] = choices
                if any(c.value == s.prefix for c in choices):
                    q["default"] = s.prefix
            elif q.get("name") == MESSAGE_QUESTION:
                q["default"] = s.description
        return questions
