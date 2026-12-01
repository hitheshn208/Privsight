from __future__ import annotations

from .conventions import MAX_SUBJECT
from .diff import StagedDiff
from .suggestion import Suggestion


def system_prompt(prefixes: dict[str, str]) -> str:
    table = "\n".join(f"- {p}: {d}" for p, d in prefixes.items())
    return f"""You classify staged git changes using the wHACKiest commit convention and write the commit subject.

Prefixes:
{table}

Rules:
- Pick the ONE prefix that best describes the main purpose and impact of the change, not just file types.
  A new user-facing capability is "whack" even if it touches CSS; a fix in a test helper is "unbreak" only if it fixes real behaviour.
  Model/prompt/LLM/embedding/inference work is "brainwave". Pure renames/moves/restructuring with no behaviour change is "blueprint".
- description: imperative mood, lowercase start, no trailing period, specific (name the feature, component or bug),
  at most {MAX_SUBJECT - 12} characters. Never repeat the prefix inside the description.
- confidence: 0..1, how sure you are of the prefix.
- alternates: up to 2 other plausible [prefix, description] pairs when the change is ambiguous, else [].
- split_hint: if the change clearly mixes unrelated purposes (e.g. a feature plus an unrelated docs fix), a short
  hint saying how to split it, grouping files by prefix ("whack: a.py, b.py; scribble: README.md"); else "".

Reply with ONLY a JSON object:
{{"prefix": "...", "description": "...", "confidence": 0.0, "alternates": [["prefix", "description"]], "split_hint": ""}}"""


def user_prompt(diff: StagedDiff, heuristic: Suggestion) -> str:
    note = " (diff truncated)" if diff.truncated else ""
    return f"""Staged files:
{diff.summary()}

Offline heuristic guess (may be wrong): {heuristic.subject}

Diff{note}:
{diff.patch or '(no textual diff: binary or deleted files only)'}"""
