"""End-to-end demo of the wHACKiest commit classifier.

Creates a throwaway git repo, installs the hooks + .cz.toml, then for each scenario stages a
realistic change, shows the suggestion, commits it through the real prepare-commit-msg and
commit-msg hooks (editor auto-accepts), and finally checks that a bad message is rejected.

    python brownie1/scripts/demo.py            # uses the LLM from backend/.env if present
    python brownie1/scripts/demo.py --no-ai    # offline heuristic only
    python brownie1/scripts/demo.py --keep     # keep the repo to try `cz commit` by hand
    python brownie1/scripts/demo.py --only polish unbreak
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

BROWNIE = Path(__file__).resolve().parents[1]
REPO_ROOT = BROWNIE.parent

BASE = {
    "app/server.py": "from flask import Flask\napp = Flask(__name__)\n\n\ndef get_user(users, uid):\n    return users[uid]\n",
    "app/search.py": "def search(items, q):\n    out = []\n    for i in items:\n        for j in items:\n            if q in i:\n                out.append(i)\n    return out\n",
    "ui/style.css": ".btn { color: blue; }\n",
    "README.md": "# Demo\n",
}

README_V2 = "# Demo\n\n## Installation\n\n```bash\npip install -r requirements.txt\n```\n\n## Usage\n\nRun `flask run`.\n"

# Scenarios run in order on the same repo, each building on the previous commit.
# name -> (expected prefix, files to write, files to delete, renames)
SCENARIOS: dict[str, tuple[str, dict[str, str], list[str], list[tuple[str, str]]]] = {
    "whack": ("whack", {"app/auth.py": "from authlib import OAuth\n\n\ndef google_login(request):\n    oauth = OAuth()\n    return oauth.google.authorize_redirect(request, '/callback')\n\n\ndef google_callback(request):\n    token = request.args['code']\n    return {'token': token}\n"}, [], []),
    "unbreak": ("unbreak", {"app/server.py": "from flask import Flask\napp = Flask(__name__)\n\n\ndef get_user(users, uid):\n    # fix crash when the user id is missing\n    if uid not in users:\n        return None\n    return users[uid]\n"}, [], []),
    "polish": ("polish", {"ui/style.css": ".btn {\n  color: #1a73e8;\n  padding: 8px 16px;\n  border-radius: 6px;\n  transition: background 0.2s;\n}\n.btn:hover { background: #e8f0fe; }\n"}, [], []),
    "brainwave": ("brainwave", {"ml/predict.py": "import torch\nfrom transformers import AutoModel\n\nmodel = AutoModel.from_pretrained('bert-base-uncased')\n\n\ndef predict(batch):\n    with torch.no_grad():\n        return model(**batch).logits.argmax(-1)\n"}, [], []),
    "experiment": ("experiment", {"playground/try_websockets.py": "# quick prototype: is websockets fast enough?\nimport asyncio\n\n\nasync def main():\n    print('experimental echo')\n\nasyncio.run(main())\n"}, [], []),
    "blueprint": ("blueprint", {}, [], [("app/search.py", "app/services/search_service.py")]),
    "scribble": ("scribble", {"README.md": README_V2}, [], []),
    "tune": ("tune", {"app/services/search_service.py":"from functools import lru_cache\n\n\n@lru_cache(maxsize=256)\ndef search(items, q):\n    # optimize: single pass instead of nested loop\n    return [i for i in items if q in i]\n"}, [], []),
    "checkpoint": ("checkpoint", {"tests/test_server.py": "from app.server import get_user\n\n\ndef test_get_user():\n    assert get_user({1: 'a'}, 1) == 'a'\n\n\ndef test_missing_user():\n    assert get_user({}, 2) is None\n"}, [], []),
    "mixed (should hint split)": ("whack", {"app/payments.py": "def charge(card, amount):\n    return {'ok': True, 'amount': amount}\n\n\ndef refund(tx):\n    return {'ok': True, 'tx': tx}\n", "README.md": README_V2 + "\nContact: team@example.com\n"}, [], []),
}


def run(cmd, cwd, env=None, check=True):
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", check=check)


def write(repo: Path, files: dict[str, str]):
    for rel, text in files.items():
        p = repo / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8", newline="\n")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-ai", action="store_true", help="offline heuristic only")
    ap.add_argument("--keep", action="store_true", help="keep the demo repo afterwards")
    ap.add_argument("--only", nargs="*", help="run only these scenarios (by expected prefix)")
    args = ap.parse_args()

    env = dict(os.environ, GIT_EDITOR="true", PYTHONIOENCODING="utf-8")
    if args.no_ai:
        env["WHACK_AI"] = "0"
    elif (REPO_ROOT / "backend" / ".env").is_file():
        env.setdefault("WHACK_ENV_FILE", str(REPO_ROOT / "backend" / ".env"))
        print(f"LLM config: {env['WHACK_ENV_FILE']}")
    else:
        print("LLM config: none found (backend/.env missing) -> offline heuristic")

    repo = Path(tempfile.mkdtemp(prefix="whackiest-demo-"))
    print(f"demo repo: {repo}\n")
    py = sys.executable
    try:
        run(["git", "init", "-q"], repo)
        run(["git", "config", "user.email", "demo@example.com"], repo)
        run(["git", "config", "user.name", "demo"], repo)
        run(["git", "config", "core.autocrlf", "false"], repo)
        shutil.copy(BROWNIE / ".cz.toml", repo / ".cz.toml")
        write(repo, BASE)
        run(["git", "add", "-A"], repo)
        run(["git", "commit", "-q", "--no-verify", "-m", "whack: initial demo project"], repo)
        run([py, "-m", "cz_whackiest", "install"], repo, env)

        results = []
        for name, (expected, files, deletes, renames) in SCENARIOS.items():
            if args.only and expected not in args.only and name not in args.only:
                continue
            write(repo, files)
            for rel in deletes:
                (repo / rel).unlink()
            for old, new in renames:
                (repo / new).parent.mkdir(parents=True, exist_ok=True)
                run(["git", "mv", old, new], repo)
            run(["git", "add", "-A"], repo)

            print(f"=== {name} ".ljust(70, "="))
            sug = run([py, "-m", "cz_whackiest", "suggest"], repo, env, check=False)
            print((sug.stdout + sug.stderr).strip())
            commit = run(["git", "commit", "-q"], repo, env, check=False)
            if commit.returncode != 0:
                print(f"  COMMIT FAILED:\n{commit.stderr}")
                results.append((name, expected, "<commit failed>", False))
                run(["git", "reset", "-q", "--hard"], repo)
                continue
            subject = run(["git", "log", "-1", "--format=%s"], repo).stdout.strip()
            got = subject.split(":", 1)[0]
            print(f"  committed -> {subject}\n")
            results.append((name, expected, subject, got == expected))

        print("=== bad message must be rejected ".ljust(70, "="))
        write(repo, {"notes.txt": "x\n"})
        run(["git", "add", "-A"], repo)
        bad = run(["git", "commit", "-q", "-m", "updated stuff"], repo, env, check=False)
        rejected = bad.returncode != 0
        print(f"  git commit -m 'updated stuff' -> {'rejected (good)' if rejected else 'ACCEPTED (bad)'}\n")

        print("=== summary ".ljust(70, "="))
        for name, expected, subject, ok in results:
            print(f"  {'PASS' if ok else 'DIFF'}  {name:<28} expected {expected:<11} got  {subject}")
        print(f"  {'PASS' if rejected else 'FAIL'}  bad message rejected")
        print("\n  DIFF = classifier chose another prefix; check whether its choice is defensible.")
        print("\n  git log of the demo repo:")
        print("  " + run(["git", "log", "--oneline"], repo).stdout.strip().replace("\n", "\n  "))
        return 0 if rejected else 1
    finally:
        if args.keep:
            print(f"\nKept {repo}\n  cd \"{repo}\"\n  (edit something) && git add -A && cz commit")
        else:
            shutil.rmtree(repo, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
