"""README generation: analyze (JSON) -> write (markdown), with an offline fallback."""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass, field

from cz_whackiest import llm

from .detect import Category, detect
from .merge import header
from .profiles import blueprint
from .scan import RepoFacts

README_MODEL_VARS = ("README_MODEL", "COMMIT_MODEL", "READER_MODEL", "PLANNER_MODEL")


@dataclass
class Plan:
    name: str
    tagline: str
    category: str
    secondary: list[str] = field(default_factory=list)
    technologies: list[str] = field(default_factory=list)
    features: list[str] = field(default_factory=list)
    audience: str = ""
    sections: list[tuple[str, str]] = field(default_factory=list)  # (title, purpose)


@dataclass
class Result:
    markdown: str
    plan: Plan
    source: str  # "ai" | "offline"


ANALYZE_SYSTEM = """You analyze a software repository to plan a README that is specific to THIS project.
You get the repository facts, heuristic category signals (with evidence) and candidate section blueprints.

Decide:
- name and a one-line tagline (what it does for whom, no hype)
- category: the primary one of ai-ml, fintech, web-app, dev-tool, browser-extension, mobile, data-pipeline, iot, game, security-privacy; plus secondary_categories that genuinely apply
- technologies: concrete languages/frameworks/services actually used (from manifests and code)
- key_features: 4-8 concrete capabilities found in the repository, each one short phrase
- audience: who uses it
- sections: the README sections in reading order. Start from the blueprints of the chosen categories, KEEP only sections
  the facts can fill, ADD project-specific sections when the repository has something distinctive (e.g. a named pipeline,
  a protocol, a sub-project). 6-12 sections. Each: {"title", "purpose"} where purpose says what facts go there.

Reply with ONLY JSON:
{"name": "", "tagline": "", "category": "", "secondary_categories": [], "technologies": [], "key_features": [], "audience": "", "sections": [{"title": "", "purpose": ""}]}"""

WRITE_SYSTEM = """You write the README.md for a software repository, following the given section plan exactly
(one "## <title>" per planned section, in order, after a "# <name>" title and the tagline as a short paragraph).

Rules:
- Use ONLY facts from the repository material: real commands from manifests and existing docs, real paths, real
  dependency names. Never invent URLs, badges, metrics, benchmark numbers, licenses, authors or screenshots.
- Commands copied from a sub-folder's doc or manifest run in that folder: start the block with `cd <folder>`
  (quote folders with spaces). Paths are relative to the repository root.
- When a planned section has no supporting facts, write one line: "> TODO: <what is missing>".
- Carry over relevant content from existing docs (setup steps, architecture explanations, API notes) instead of
  rewording them into something vaguer.
- Prefer tables for permissions, env vars, commands and components; code blocks for commands; short paragraphs.
- No generic filler ("This project is awesome", "Feel free to contribute"). Every sentence must be specific to this repo.
Output only the markdown, no surrounding code fence."""


def _section_titles(md: str) -> list[str]:
    return [m.group(1).strip() for m in re.finditer(r"^##\s+(.+?)\s*$", md, re.M)]


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()


def _plan_from_json(data: dict, cats: list[Category], facts: RepoFacts) -> Plan:
    sections = []
    for s in data.get("sections") or []:
        if isinstance(s, dict) and str(s.get("title", "")).strip():
            sections.append((str(s["title"]).strip(), str(s.get("purpose", "")).strip()))
    if len(sections) < 3:
        raise ValueError("analysis returned too few sections")
    as_list = lambda v: [str(x).strip() for x in v if str(x).strip()] if isinstance(v, list) else []
    return Plan(
        name=str(data.get("name") or facts.name).strip(),
        tagline=str(data.get("tagline") or "").strip(),
        category=str(data.get("category") or cats[0].id).strip(),
        secondary=as_list(data.get("secondary_categories")),
        technologies=as_list(data.get("technologies")),
        features=as_list(data.get("key_features")),
        audience=str(data.get("audience") or "").strip(),
        sections=sections[:14],
    )


def _signals_text(cats: list[Category]) -> str:
    return "\n".join(f"- {c.id} (score {c.score}): " + "; ".join(c.evidence) for c in cats)


def _blueprint_text(cats: list[Category]) -> str:
    return "\n".join(f"- {t}: {why}" for t, why in blueprint([c.id for c in cats]))


def _validate(md: str, plan: Plan) -> str:
    md = re.sub(r"^```(?:markdown|md)?\s*\n|\n```\s*$", "", md.strip())
    if not md.lstrip().startswith("# "):
        md = f"# {plan.name}\n\n{plan.tagline}\n\n{md}"
    have = {_norm(t) for t in _section_titles(md)}
    missing = [t for t, _ in plan.sections if _norm(t) not in have]
    if len(missing) > len(plan.sections) // 2:
        raise ValueError(f"README is missing most planned sections: {missing}")
    for title in missing:  # keep the structure honest rather than silently dropping a planned section
        md = md.rstrip() + f"\n\n## {title}\n\n> TODO: not generated in this run.\n"
    # empty sections: heading directly followed by another heading
    md = re.sub(r"(^##\s+.+\n)\s*(?=^##\s)", r"\1\n> TODO: no content found for this section.\n\n", md, flags=re.M)
    return md.strip() + "\n"


def generate_ai(facts: RepoFacts, cats: list[Category], cfg: dict) -> Result:
    material = facts.to_prompt()
    analysis_user = f"{material}\n\n# Category signals\n{_signals_text(cats)}\n\n# Candidate sections\n{_blueprint_text(cats)}"
    plan = _plan_from_json(llm.complete_json(ANALYZE_SYSTEM, analysis_user, cfg, max_tokens=1500), cats, facts)

    plan_text = "\n".join(f"{i}. {t}: {p}" for i, (t, p) in enumerate(plan.sections, 1))
    write_user = (
        f"Name: {plan.name}\nTagline: {plan.tagline}\nCategory: {plan.category} (also: {', '.join(plan.secondary) or 'none'})\n"
        f"Technologies: {', '.join(plan.technologies)}\nKey features: {'; '.join(plan.features)}\nAudience: {plan.audience}\n\n"
        f"# Section plan\n{plan_text}\n\n# Repository material\n{material}"
    )
    md = llm.complete_text(WRITE_SYSTEM, write_user, cfg, max_tokens=6000)
    return Result(_validate(md, plan), plan, "ai")


def _commands(facts: RepoFacts) -> list[tuple[str, str]]:
    out = []
    for m in facts.manifests:
        folder = m.path.rsplit("/", 1)[0] if "/" in m.path else "."
        if m.kind == "npm":
            out.append((folder, "npm install"))
            for script in list((m.summary.get("scripts") or {}).keys())[:4]:
                out.append((folder, f"npm run {script}"))
        elif m.kind == "pip":
            out.append((folder, f"pip install -r {m.path.rsplit('/', 1)[-1]}"))
        elif m.kind == "python":
            out.append((folder, "pip install -e ."))
        elif m.kind == "docker" and "compose" in m.path:
            out.append((folder, "docker compose up -d"))
    return out


def generate_offline(facts: RepoFacts, cats: list[Category]) -> Result:
    """Deterministic README from the scan alone (no LLM). Less personal, never fails."""
    cat_ids = [c.id for c in cats]
    plan = Plan(name=facts.name, tagline="", category=cat_ids[0], secondary=cat_ids[1:],
                technologies=[l for l, _ in facts.languages[:6]])
    # Only a root manifest describes the whole repo; a sub-project's description would mislead.
    desc = next((m.summary.get("description") for m in facts.manifests if "/" not in m.path and m.summary.get("description")), "")
    lines = [f"# {facts.name}", ""]
    if desc:
        lines += [desc, ""]
    lines += ["> Generated offline (no LLM configured): facts only. Configure the LLM secret for a personalized README.", ""]
    if facts.problem_statement:
        lines += ["## Problem statement", "", facts.problem_statement.strip()[:1500], ""]
    lines += ["## Project type", "", "| Category | Evidence |", "|---|---|"]
    lines += [f"| {c.id} | {'; '.join(c.evidence)[:200]} |" for c in cats]
    lines += ["", "## Tech stack", "", "| Language | Files |", "|---|---|"]
    lines += [f"| {l} | {n} |" for l, n in facts.languages[:8]]
    if facts.dependencies:
        lines += ["", "Main dependencies: " + ", ".join(f"`{d}`" for d in facts.dependencies[:25])]
    lines += ["", "## Project structure", "", "```", facts.tree, "```"]
    cmds = _commands(facts)
    if cmds:
        lines += ["", "## Getting started", ""]
        for folder, cmd in cmds:
            lines.append(f"- `{cmd}`" + (f" (in `{folder}/`)" if folder != "." else ""))
    ext = next((m for m in facts.manifests if m.kind == "browser-extension"), None)
    if ext and ext.summary.get("permissions"):
        lines += ["", "## Permissions", "", "| Permission |", "|---|"] + [f"| `{p}` |" for p in ext.summary["permissions"]]
    other_docs = [p for p in facts.docs if p.lower() != "readme.md"]
    if other_docs:
        lines += ["", "## Further documentation", ""] + [f"- [{p}]({p.replace(' ', '%20')})" for p in other_docs]
    plan.sections = [(t, "") for t in _section_titles("\n".join(lines))]
    return Result("\n".join(lines).strip() + "\n", plan, "offline")


def generate(facts: RepoFacts, fp: str, verbose: bool = True) -> Result:
    cats = detect(facts)
    cfg = llm.settings(README_MODEL_VARS, default_timeout=120)
    result = None
    if cfg:
        try:
            result = generate_ai(facts, cats, cfg)
        except Exception as err:  # never fail the workflow because of the LLM
            if verbose:
                print(f"readme_gen: AI generation failed ({type(err).__name__}: {err}); using offline mode.", file=sys.stderr)
    elif verbose:
        print("readme_gen: no LLM configured; using offline mode.", file=sys.stderr)
    result = result or generate_offline(facts, cats)
    result.markdown = header(fp, result.plan.category, result.source) + "\n" + result.markdown
    return result
