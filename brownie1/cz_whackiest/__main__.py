"""CLI: python -m cz_whackiest {suggest|install|uninstall} [--repo PATH]"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

MARKER = "# installed by cz_whackiest"


def _hooks_dir(repo: Path) -> Path:
    out = subprocess.run(["git", "rev-parse", "--git-path", "hooks"], cwd=repo, capture_output=True, text=True, check=True)
    path = Path(out.stdout.strip())
    return path if path.is_absolute() else repo / path


def _hook_scripts() -> dict[str, str]:
    py = Path(sys.executable).as_posix()
    return {
        "prepare-commit-msg": f'#!/bin/sh\n{MARKER}\n"{py}" -m cz_whackiest.prepare_msg "$@" || true\n',
        "commit-msg": f'#!/bin/sh\n{MARKER}\n"{py}" -m commitizen check --commit-msg-file "$1"\n',
    }


def install(repo: Path) -> None:
    hooks = _hooks_dir(repo)
    hooks.mkdir(parents=True, exist_ok=True)
    for name, body in _hook_scripts().items():
        target = hooks / name
        if target.exists() and MARKER not in target.read_text(encoding="utf-8", errors="replace"):
            backup = target.with_name(name + ".bak")
            target.replace(backup)
            print(f"backed up existing {name} -> {backup.name}")
        target.write_text(body, encoding="utf-8", newline="\n")
        target.chmod(0o755)
        print(f"installed {target}")
    if not (repo / ".cz.toml").exists() and not (repo / "pyproject.toml").exists():
        print("note: no .cz.toml in the repo root - copy brownie1/.cz.toml there so `cz commit`/`cz check` use wHACKiest.")


def uninstall(repo: Path) -> None:
    hooks = _hooks_dir(repo)
    for name in _hook_scripts():
        target = hooks / name
        if target.exists() and MARKER in target.read_text(encoding="utf-8", errors="replace"):
            target.unlink()
            backup = target.with_name(name + ".bak")
            if backup.exists():
                backup.replace(target)
            print(f"removed {target}")


def main() -> int:
    parser = argparse.ArgumentParser(prog="cz_whackiest")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("suggest", help="print the suggested message for the staged changes")
    for name in ("install", "uninstall"):
        p = sub.add_parser(name, help=f"{name} the git hooks (prepare-commit-msg + commit-msg)")
        p.add_argument("--repo", default=".", help="target repository (default: current directory)")
    args = parser.parse_args()

    if args.cmd == "suggest":
        from .suggest import suggest
        from .suggestion import render_panel

        s = suggest(verbose=True)
        if s is None:
            print("nothing staged")
            return 1
        print(render_panel(s))
        return 0
    repo = Path(args.repo).resolve()
    (install if args.cmd == "install" else uninstall)(repo)
    return 0


if __name__ == "__main__":
    sys.exit(main())
