"""python -m readme_gen [--repo .] [--out README.whackiest.md] [--problem PROBLEM_STATEMENT.md] [--dry-run] [--force]

Exit code 0 always (unless the repo cannot be read). In GitHub Actions, writes `changed`, `category`,
`technologies`, `source` to $GITHUB_OUTPUT and a PR body to --summary.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

from cz_whackiest import llm

from .generate import README_MODEL_VARS, generate
from .merge import HEADER_RX, fingerprint, preserve_keep_blocks, read_fingerprint
from .scan import scan


def _existing_source(text: str) -> str:
    m = HEADER_RX.search(text or "")
    s = re.search(r"source=(\w+)", m.group("attrs")) if m else None
    return s.group(1) if s else ""


def _gh_output(**values: str) -> None:
    path = os.getenv("GITHUB_OUTPUT")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as fh:
        for k, v in values.items():
            fh.write(f"{k}={v}\n")


def main() -> int:
    ap = argparse.ArgumentParser(prog="readme_gen", description="Generate a project-specific README.")
    ap.add_argument("--repo", default=".")
    ap.add_argument("--out", default="README.whackiest.md", help="output file, relative to --repo")
    ap.add_argument("--problem", default="PROBLEM_STATEMENT.md", help="problem statement file, relative to --repo")
    ap.add_argument("--summary", default="", help="also write a markdown summary (PR body) here")
    ap.add_argument("--dry-run", action="store_true", help="print the README instead of writing it")
    ap.add_argument("--force", action="store_true", help="regenerate even if inputs are unchanged")
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):  # Windows consoles default to cp1252; READMEs contain arrows/emoji
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")

    repo = Path(args.repo).resolve()
    out = repo / args.out
    old = out.read_text(encoding="utf-8") if out.exists() else ""

    facts = scan(repo, problem_path=args.problem, exclude=(Path(args.out).as_posix(),))
    cfg = llm.settings(README_MODEL_VARS)
    fp = fingerprint(facts, cfg["model"] if cfg else "offline")
    # Unchanged inputs -> skip. An offline README is upgraded as soon as an LLM is configured.
    if not args.force and read_fingerprint(old) == fp and (_existing_source(old) == "ai" or not cfg):
        print(f"readme_gen: inputs unchanged (fingerprint {fp}); {args.out} is up to date.")
        _gh_output(changed="false", category="", technologies="", source=_existing_source(old))
        return 0

    print(f"readme_gen: scanned {len(facts.files)} files; generating {args.out} ...", file=sys.stderr)
    result = generate(facts, fp)
    text = preserve_keep_blocks(old, result.markdown)

    plan = result.plan
    summary = "\n".join([
        f"Regenerated `{args.out}` ({'AI' if result.source == 'ai' else 'offline'} mode).",
        "",
        f"- **Category:** {plan.category}" + (f" (also {', '.join(plan.secondary)})" if plan.secondary else ""),
        f"- **Technologies:** {', '.join(plan.technologies) or 'n/a'}",
        f"- **Sections:** {', '.join(t for t, _ in plan.sections)}",
        "",
        "The hand-written `README.md` is not touched. Text inside `whackiest:keep` blocks is preserved across runs.",
    ])
    if args.summary:
        Path(args.summary).write_text(summary + "\n", encoding="utf-8")

    if args.dry_run:
        print(text)
        print("\n---\n" + summary, file=sys.stderr)
        return 0

    changed = text != old
    if changed:
        out.write_text(text, encoding="utf-8", newline="\n")
    print(f"readme_gen: {'wrote' if changed else 'no change to'} {out} [{plan.category}, {result.source}]")
    _gh_output(changed=str(changed).lower(), category=plan.category,
               technologies=", ".join(plan.technologies)[:300], source=result.source)
    return 0


if __name__ == "__main__":
    sys.exit(main())
