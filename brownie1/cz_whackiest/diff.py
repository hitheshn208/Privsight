"""Read the staged changes from git in a compact, LLM-friendly form."""

from __future__ import annotations

import re
import subprocess
from dataclasses import dataclass, field

# Lock files and generated artefacts carry no meaning for classification: list them, skip their content.
_SKIP_CONTENT = re.compile(
    r"(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|\.min\.(js|css)$|\.map$)", re.I
)
# key = value / key: value where the key looks secret -> keep the key, hide the value.
_SECRET = re.compile(
    r"""(?ix)
    ((?:api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|auth|bearer|access[_-]?key)[\w-]*
     ["']?\s*[:=]\s*["']?)
    ([^\s"',]{6,})
    """
)
_LONG_TOKEN = re.compile(r"\b(sk-|ghp_|gho_|xox[bap]-|AKIA)[A-Za-z0-9_\-]{10,}")


@dataclass
class StagedFile:
    path: str
    status: str  # A, M, D, R, C, T
    added: int = 0
    removed: int = 0
    binary: bool = False
    old_path: str | None = None


@dataclass
class StagedDiff:
    files: list[StagedFile] = field(default_factory=list)
    patch: str = ""
    truncated: bool = False

    @property
    def empty(self) -> bool:
        return not self.files

    def summary(self) -> str:
        lines = []
        for f in self.files:
            stat = "binary" if f.binary else f"+{f.added} -{f.removed}"
            name = f"{f.old_path} -> {f.path}" if f.old_path else f.path
            lines.append(f"{f.status} {name} ({stat})")
        return "\n".join(lines)


def _git(*args: str, cwd: str | None = None) -> str:
    out = subprocess.run(
        ["git", "-c", "core.quotepath=off", *args],
        cwd=cwd,
        capture_output=True,
        check=True,
    )
    return out.stdout.decode("utf-8", errors="replace")


def mask_secrets(text: str) -> str:
    text = _SECRET.sub(lambda m: m.group(1) + "***", text)
    return _LONG_TOKEN.sub("***", text)


def read_staged(max_chars: int = 8000, cwd: str | None = None) -> StagedDiff:
    files: dict[str, StagedFile] = {}
    for line in _git("diff", "--cached", "--name-status", "-M", cwd=cwd).splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        status = parts[0][0]
        if status in "RC" and len(parts) >= 3:
            files[parts[2]] = StagedFile(path=parts[2], status=status, old_path=parts[1])
        else:
            files[parts[1]] = StagedFile(path=parts[1], status=status)

    # -z output: "added\tremoved\tpath\0", or for renames "added\tremoved\t\0old\0new\0".
    tokens = _git("diff", "--cached", "--numstat", "-M", "-z", cwd=cwd).split("\0")
    i = 0
    while i < len(tokens):
        parts = tokens[i].split("\t")
        i += 1
        if len(parts) < 3:
            continue
        path = parts[2]
        if not path:  # rename: old and new paths follow as separate tokens
            path = tokens[i + 1] if i + 1 < len(tokens) else ""
            i += 2
        f = files.get(path)
        if not f:
            continue
        if parts[0] == "-":
            f.binary = True
        else:
            f.added, f.removed = int(parts[0]), int(parts[1])

    diff = StagedDiff(files=list(files.values()))
    if diff.empty:
        return diff

    # Patch content, budgeted per file so one huge file cannot crowd out the rest.
    text_files = [f for f in diff.files if not f.binary and not _SKIP_CONTENT.search(f.path) and f.status != "D"]
    per_file = max(600, max_chars // max(1, len(text_files)))
    chunks, used = [], 0
    for f in text_files:
        body = _git("diff", "--cached", "-U2", "--no-color", "-M", "--", f.path, cwd=cwd)
        body = mask_secrets(body)
        if len(body) > per_file:
            body = body[:per_file] + "\n... (truncated)\n"
            diff.truncated = True
        if used + len(body) > max_chars:
            diff.truncated = True
            break
        chunks.append(body)
        used += len(body)
    diff.patch = "".join(chunks)
    return diff
