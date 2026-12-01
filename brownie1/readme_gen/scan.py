"""Inventory of a repository: files, languages, manifests, existing docs, entry points. No LLM."""

from __future__ import annotations

import json
import re
import subprocess
try:
    import tomllib
except ImportError:  # Python 3.10
    tomllib = None
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from cz_whackiest.diff import mask_secrets

LANGUAGES = {
    ".py": "Python", ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".ts": "TypeScript",
    ".tsx": "TypeScript", ".jsx": "JavaScript", ".java": "Java", ".kt": "Kotlin", ".go": "Go", ".rs": "Rust",
    ".rb": "Ruby", ".php": "PHP", ".cs": "C#", ".cpp": "C++", ".cc": "C++", ".c": "C", ".h": "C/C++",
    ".swift": "Swift", ".dart": "Dart", ".scala": "Scala", ".sol": "Solidity", ".html": "HTML",
    ".css": "CSS", ".scss": "SCSS", ".vue": "Vue", ".svelte": "Svelte", ".ipynb": "Jupyter Notebook",
    ".sh": "Shell", ".ps1": "PowerShell", ".sql": "SQL", ".r": "R", ".m": "MATLAB", ".lua": "Lua",
}
# Generated, vendored or binary content: listed in counts, never read.
SKIP_READ = re.compile(
    r"(^|/)(node_modules|dist|build|vendor|\.venv|venv|__pycache__|\.git)/|"
    r"\.(min\.js|min\.css|map|lock|png|jpe?g|gif|ico|svg|woff2?|ttf|onnx|wasm|pt|pth|pkl|h5|zip|pdf|mp4)$|"
    r"(^|/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock)$",
    re.I,
)
ENTRY_NAMES = re.compile(
    r"(^|/)(main|app|server|index|cli|__main__|manage|background|service[-_]?worker|content|popup)\.(py|js|ts|mjs|go|rs)$", re.I
)
DOC_NAMES = re.compile(r"(^|/)(README|CONTRIBUTING|ARCHITECTURE|DESIGN|USAGE)[^/]*\.(md|rst|txt)$|(^|/)[A-Z_]+_API\.md$", re.I)


@dataclass
class Manifest:
    path: str
    kind: str
    summary: dict


@dataclass
class RepoFacts:
    root: Path
    name: str
    files: list[str] = field(default_factory=list)
    languages: list[tuple[str, int]] = field(default_factory=list)  # (language, files), descending
    tree: str = ""
    manifests: list[Manifest] = field(default_factory=list)
    dependencies: list[str] = field(default_factory=list)  # lowercased package names, all ecosystems
    docs: dict[str, str] = field(default_factory=dict)  # path -> (truncated) text
    entry_points: dict[str, str] = field(default_factory=dict)  # path -> head of file
    problem_statement: str = ""
    problem_statement_path: str = ""

    def to_prompt(self, budget: int = 25000) -> str:
        """Compact text for the LLM, most important first, cut to `budget` characters."""
        parts = [f"# Repository: {self.name}"]
        if self.problem_statement:
            parts.append(f"## Hackathon problem statement ({self.problem_statement_path})\n{self.problem_statement}")
        parts.append("## Languages (files)\n" + ", ".join(f"{l} ({n})" for l, n in self.languages[:10]))
        parts.append(f"## Structure\n{self.tree}")
        if self.manifests:
            parts.append("## Manifests\n" + "\n".join(f"- {m.path} [{m.kind}]: {json.dumps(m.summary, ensure_ascii=False)}" for m in self.manifests))
        for path, text in self.docs.items():
            parts.append(f"## Existing doc: {path}\n{text}")
        for path, text in self.entry_points.items():
            parts.append(f"## Source excerpt: {path}\n```\n{text}\n```")
        out = "\n\n".join(parts)
        return out if len(out) <= budget else out[:budget] + "\n... (truncated)"


def _git_files(root: Path) -> list[str]:
    try:
        out = subprocess.run(["git", "-c", "core.quotepath=off", "ls-files", "--cached", "--others", "--exclude-standard"], cwd=root, capture_output=True, check=True)
        files = out.stdout.decode("utf-8", errors="replace").splitlines()
        if files:
            return files
    except (OSError, subprocess.CalledProcessError):
        pass
    # Not a git repo: walk the tree, skipping vendored/generated folders.
    return [r for r in (p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()) if not SKIP_READ.search(r)]


def _read(root: Path, rel: str, limit: int) -> str:
    try:
        text = (root / rel).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    text = mask_secrets(text)
    return text if len(text) <= limit else text[:limit] + "\n... (truncated)"


def _tree(files: list[str], depth: int = 2, max_lines: int = 60) -> str:
    counts: Counter[str] = Counter()
    for f in files:
        parts = PurePosixPath(f).parts
        for d in range(1, min(depth, len(parts) - 1) + 1):
            counts["/".join(parts[:d]) + "/"] += 1
        if len(parts) == 1:
            counts[f] = 0
    lines = []
    # Folders first at each level, children right under their parent.
    for path in sorted(counts, key=lambda p: [(0 if i < len(PurePosixPath(p).parts) - 1 or p.endswith("/") else 1, s.lower()) for i, s in enumerate(PurePosixPath(p).parts)]):
        if len(lines) >= max_lines:
            lines.append("...")
            break
        indent = "  " * path.rstrip("/").count("/")
        n = counts[path]
        lines.append(f"{indent}{PurePosixPath(path).name}{'/' if path.endswith('/') else ''}{f'  ({n} files)' if n else ''}")
    return "\n".join(lines)


def _dep_name(spec: str) -> str:
    return re.split(r"[<>=!~;\[ @]", spec.strip(), maxsplit=1)[0].lower()


def _parse_manifest(root: Path, rel: str) -> tuple[Manifest | None, list[str]]:
    name = PurePosixPath(rel).name.lower()
    text = _read(root, rel, 200_000)
    try:
        if name == "package.json":
            data = json.loads(text)
            deps = list((data.get("dependencies") or {}).keys()) + list((data.get("devDependencies") or {}).keys())
            summary = {k: data[k] for k in ("name", "description", "scripts", "bin") if data.get(k)}
            summary["dependencies"] = deps[:40]
            return Manifest(rel, "npm", summary), [d.lower() for d in deps]
        if name == "manifest.json":
            data = json.loads(text)
            if "manifest_version" not in data:
                return None, []
            summary = {k: data[k] for k in ("name", "description", "manifest_version", "permissions", "host_permissions", "background", "side_panel", "action") if data.get(k)}
            summary["content_scripts"] = [c.get("js") for c in data.get("content_scripts", [])][:5]
            return Manifest(rel, "browser-extension", summary), []
        if name in ("requirements.txt", "requirements-dev.txt"):
            deps = [_dep_name(l) for l in text.splitlines() if l.strip() and not l.strip().startswith(("#", "-"))]
            return Manifest(rel, "pip", {"dependencies": deps[:40]}), deps
        if name == "pyproject.toml" and tomllib:
            data = tomllib.loads(text)
            proj = data.get("project", {})
            deps = [_dep_name(d) for d in proj.get("dependencies", [])]
            summary = {k: proj[k] for k in ("name", "description") if proj.get(k)}
            summary["dependencies"] = deps[:40]
            if proj.get("scripts"):
                summary["scripts"] = proj["scripts"]
            if proj.get("entry-points"):
                summary["entry_points"] = proj["entry-points"]
            return Manifest(rel, "python", summary), deps
        if name in ("dockerfile",) or name.startswith("docker-compose"):
            lines = [l for l in text.splitlines() if re.match(r"\s*(FROM|EXPOSE|CMD|ENTRYPOINT|image:|ports:|services:|\s{2}\w[\w-]*:\s*$)", l)]
            return Manifest(rel, "docker", {"lines": lines[:25]}), []
        if name in ("action.yml", "action.yaml"):
            return Manifest(rel, "github-action", {"head": text[:600]}), []
        if rel.startswith(".github/workflows/"):
            return Manifest(rel, "ci-workflow", {"head": text[:300]}), []
        if name in ("go.mod", "cargo.toml", "pom.xml", "build.gradle", "pubspec.yaml", "gemfile", "composer.json"):
            return Manifest(rel, name, {"head": text[:600]}), re.findall(r"[\w.-]+/[\w.-]+|^\s*([\w-]+)\s*=", text)[:40]
    except ValueError:  # JSON and TOML decode errors are both ValueError subclasses
        return None, []
    return None, []


MANIFEST_RX = re.compile(
    r"(^|/)(package\.json|manifest\.json|requirements(-dev)?\.txt|pyproject\.toml|Dockerfile|docker-compose[^/]*\.ya?ml|"
    r"action\.ya?ml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle|pubspec\.yaml|Gemfile|composer\.json)$|^\.github/workflows/[^/]+\.ya?ml$",
    re.I,
)


def scan(root: str | Path, problem_path: str = "PROBLEM_STATEMENT.md", exclude: tuple[str, ...] = ()) -> RepoFacts:
    root = Path(root).resolve()
    files = [f for f in _git_files(root) if f not in exclude]
    facts = RepoFacts(root=root, name=root.name, files=files)

    langs = Counter(LANGUAGES[PurePosixPath(f).suffix.lower()] for f in files if PurePosixPath(f).suffix.lower() in LANGUAGES and not SKIP_READ.search(f))
    facts.languages = langs.most_common()
    facts.tree = _tree([f for f in files if not SKIP_READ.search(f)])

    deps: set[str] = set()
    for f in files:
        if MANIFEST_RX.search(f) and not SKIP_READ.search(f):
            m, d = _parse_manifest(root, f)
            if m:
                facts.manifests.append(m)
                deps.update(x for x in d if x)
    facts.dependencies = sorted(deps)

    if (root / problem_path).is_file():
        facts.problem_statement = _read(root, problem_path, 6000)
        facts.problem_statement_path = problem_path

    doc_files = sorted((f for f in files if DOC_NAMES.search(f) and f != problem_path), key=lambda f: (f.count("/"), f))
    for f in doc_files[:8]:
        facts.docs[f] = _read(root, f, 4000 if "/" not in f else 1800)

    entries = sorted((f for f in files if ENTRY_NAMES.search(f) and not SKIP_READ.search(f)), key=lambda f: (f.count("/"), f))
    for f in entries[:8]:
        facts.entry_points[f] = _read(root, f, 900)
    return facts
