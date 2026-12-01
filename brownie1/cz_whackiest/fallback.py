"""Offline classifier used when the LLM is not configured or fails.

Scores each staged file against path/extension rules (and a few diff keywords), weights by
lines changed, and picks the dominant category. Cheap and deterministic, not clever.
"""

from __future__ import annotations

import os
import re
from collections import defaultdict

from .diff import StagedDiff, StagedFile
from .suggestion import Suggestion, clean_description

_PATH_RULES: list[tuple[str, re.Pattern]] = [
    ("checkpoint", re.compile(r"(^|/)(tests?|__tests__|spec)/|(^|/)test_[^/]+$|_test\.\w+$|\.(test|spec)\.\w+$|(^|/)conftest\.py$", re.I)),
    ("scribble", re.compile(r"\.(md|rst|txt|adoc)$|(^|/)docs?/|(^|/)(LICENSE|CHANGELOG|CONTRIBUTING)", re.I)),
    ("brainwave", re.compile(r"\.(ipynb|onnx|pt|pth|pkl|h5|safetensors)$|(^|/)(models?|ml|training|prompts?)/|(^|/)llm\.\w+$", re.I)),
    ("experiment", re.compile(r"(^|/)(sandbox|playground|scratch|poc|prototypes?|experiments?|spike)/", re.I)),
    ("polish", re.compile(r"\.(css|scss|sass|less|html|svg|vue)$|(^|/)(ui|styles?|components|popup|sidepanel|dashboard|assets|icons)/", re.I)),
    ("blueprint", re.compile(r"(^|/)(Dockerfile|docker-compose\.ya?ml|Makefile|setup\.cfg|\.github/workflows/)|\.(toml|ini|cfg|ya?ml)$|(^|/)(tsconfig|package)\.json$|(^|/)\.[\w.-]+$", re.I)),
]

_KEYWORDS: list[tuple[str, re.Pattern]] = [
    ("brainwave", re.compile(r"\b(torch|tensorflow|sklearn|transformers|openai|anthropic|llm|embedding|inference|onnxruntime|model\.(fit|predict))\b", re.I)),
    ("tune", re.compile(r"\b(cache|memoi[sz]e|lru_cache|debounce|throttle|lazy|batch(ing)?|perf(ormance)?|optimi[sz]e)\b", re.I)),
    ("unbreak", re.compile(r"\b(fix(es|ed)?|bug|crash|null|undefined|edge case|regression|workaround)\b|\bif\s+.*\bnot in\b|\bis None\b|=== ?(null|undefined)|\bexcept\s+\w*(Error|Exception)", re.I)),
    ("experiment", re.compile(r"\b(experiment(al)?|prototype|poc|feature[_ ]flag)\b", re.I)),
]

_VERBS = {"A": "add", "D": "remove", "R": "rename", "C": "copy", "M": "update", "T": "update"}


def _file_category(f: StagedFile) -> str | None:
    for cat, rx in _PATH_RULES:
        if rx.search(f.path):
            return cat
    return None


def _topic(f: StagedFile) -> str:
    stem = os.path.splitext(os.path.basename(f.path))[0]
    stem = re.sub(r"^(test_)|(_test|\.test|\.spec)$", "", stem)
    return re.sub(r"[_\-.]+", " ", stem).strip() or f.path


def classify(diff: StagedDiff) -> Suggestion:
    scores: dict[str, float] = defaultdict(float)
    groups: dict[str, list[StagedFile]] = defaultdict(list)

    for f in diff.files:
        weight = 1 + (f.added + f.removed) ** 0.5
        cat = _file_category(f)
        if cat is None:
            if f.status == "R" and f.added + f.removed < 5:
                cat = "blueprint"
            elif f.status == "A":
                cat = "whack"
            else:
                cat = "whack" if f.added > 2 * max(1, f.removed) else "blueprint" if f.removed > f.added else "unbreak"
        scores[cat] += weight
        groups[cat].append(f)

    # Keyword hints from added source lines (docs/tests excluded) nudge the result; they weigh more
    # when existing files are modified, where "new file = feature" says little.
    source_added = "\n".join(
        l for f_patch in diff.patch.split("diff --git ")
        if f_patch and not re.search(r"\.(md|rst|txt)\b|(^|/)tests?/", f_patch.split("\n", 1)[0])
        for l in f_patch.splitlines() if l.startswith("+") and not l.startswith("+++")
    )
    modified_only = all(f.status == "M" for f in diff.files)
    for cat, rx in _KEYWORDS:
        hits = len(rx.findall(source_added))
        if hits:
            scores[cat] += min(hits, 4) * (1.5 if modified_only else 0.8)

    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
    total = sum(scores.values()) or 1.0
    prefix, top = ranked[0]
    confidence = round(min(0.9, top / total), 2)

    main_files = groups.get(prefix) or diff.files
    lead = max(main_files, key=lambda f: f.added + f.removed)
    verb = {"unbreak": "fix", "tune": "optimize", "polish": "improve", "checkpoint": "add tests for" if lead.status == "A" else "update tests for", "scribble": "update" if lead.status != "A" else "add", "blueprint": "refactor" if lead.status != "R" else "rename"}.get(prefix, _VERBS.get(lead.status, "update"))
    topic = _topic(lead)
    if len(main_files) > 1:
        topic += f" and {len(main_files) - 1} more file{'s' if len(main_files) > 2 else ''}"
    description = clean_description(f"{verb} {topic}", prefix)

    alternates = []
    for cat, _ in ranked[1:3]:
        f2 = max(groups.get(cat) or diff.files, key=lambda f: f.added + f.removed)
        alternates.append((cat, clean_description(f"update {_topic(f2)}", cat)))

    split_hint = ""
    distinct = [c for c, files in groups.items() if files]
    # Tests shipped alongside the code they cover belong in the same commit: not a reason to split.
    if len([c for c in distinct if c != "checkpoint"]) > 1:
        split_hint = "; ".join(f"{c}: {', '.join(f.path for f in groups[c][:3])}{' ...' if len(groups[c]) > 3 else ''}" for c in distinct)

    return Suggestion(prefix, description, confidence, alternates, split_hint, source="heuristic")
