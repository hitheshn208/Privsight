import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

BROWNIE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BROWNIE))

from cz_whackiest import llm  # noqa: E402
from readme_gen import generate as gen  # noqa: E402
from readme_gen.detect import detect  # noqa: E402
from readme_gen.merge import fingerprint, preserve_keep_blocks, read_fingerprint  # noqa: E402
from readme_gen.profiles import blueprint  # noqa: E402
from readme_gen.scan import scan  # noqa: E402

FIXTURES = {
    "ai-ml": {
        "requirements.txt": "torch==2.3\nscikit-learn\npandas\n",
        "train.py": "import torch\n\ndef train():\n    model = torch.nn.Linear(4, 2)\n",
        "models/classifier.py": "class Classifier: pass\n",
        "README.md": "# Churn predictor\nA model that predicts customer churn from a dataset of usage logs.\n",
    },
    "fintech": {
        "package.json": json.dumps({"name": "payflow", "dependencies": {"stripe": "^14", "express": "^4"}}),
        "src/payments/charge.js": "const stripe = require('stripe');\n",
        "src/ledger/entries.js": "module.exports = {};\n",
        "README.md": "# PayFlow\nSplit bills and settle payment transactions between friends with a shared ledger and wallet.\n",
    },
    "web-app": {
        "package.json": json.dumps({"name": "taskboard", "dependencies": {"react": "^18", "react-dom": "^18", "vite": "^5"},
                                    "scripts": {"dev": "vite", "build": "vite build"}}),
        "src/pages/Home.jsx": "export default function Home() { return null }\n",
        "index.html": "<div id=root></div>\n",
        "README.md": "# Taskboard\nA web app dashboard for team tasks.\n",
    },
    "dev-tool": {
        "pyproject.toml": '[project]\nname = "lintfix"\ndependencies = ["click"]\n[project.scripts]\nlintfix = "lintfix.cli:main"\n',
        "lintfix/cli.py": "import click\n",
        "lintfix/__main__.py": "from .cli import main\nmain()\n",
        "action.yml": "name: lintfix\nruns:\n  using: composite\n",
        "README.md": "# lintfix\nA command-line developer tool and GitHub Action that fixes lint errors.\n",
    },
    "browser-extension": {
        "manifest.json": json.dumps({"manifest_version": 3, "name": "TabZen", "permissions": ["tabs", "storage"],
                                     "background": {"service_worker": "background.js"}}),
        "background.js": "chrome.tabs.onCreated.addListener(() => {});\n",
        "popup/popup.html": "<html></html>\n",
        "README.md": "# TabZen\nA Chrome extension that groups tabs.\n",
    },
}


def make_repo(files: dict) -> Path:
    root = Path(tempfile.mkdtemp())
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    return root


class DetectTests(unittest.TestCase):
    def test_each_fixture_detects_its_category(self):
        for expected, files in FIXTURES.items():
            root = make_repo(files)
            try:
                cats = detect(scan(root))
                self.assertEqual(cats[0].id, expected, f"{expected}: {cats}")
                self.assertTrue(cats[0].evidence)
            finally:
                shutil.rmtree(root, ignore_errors=True)

    def test_problem_statement_is_read_and_weighs_in(self):
        root = make_repo({"app.py": "print(1)\n", "PROBLEM_STATEMENT.md": "Build a payment wallet for UPI transactions with a ledger."})
        try:
            facts = scan(root)
            self.assertIn("UPI", facts.problem_statement)
            self.assertEqual(detect(facts)[0].id, "fintech")
            self.assertIn("Hackathon problem statement", facts.to_prompt())
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_blueprints_adapt_to_project_type(self):
        ai = [t for t, _ in blueprint(["ai-ml"])]
        fin = [t for t, _ in blueprint(["fintech"])]
        tool = [t for t, _ in blueprint(["dev-tool"])]
        self.assertIn("Evaluation metrics", ai)
        self.assertIn("Transaction workflow", fin)
        self.assertIn("Commands", tool)
        self.assertNotIn("Datasets", fin)


class GenerateTests(unittest.TestCase):
    def setUp(self):
        self.root = make_repo(FIXTURES["ai-ml"])
        self.facts = scan(self.root)
        self.cats = detect(self.facts)
        self.cfg = {"provider": "deepseek", "api_key": "k", "base_url": None, "model": "m", "timeout": 1}

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def analysis(self):
        return {"name": "Churn predictor", "tagline": "Predicts churn from usage logs.", "category": "ai-ml",
                "secondary_categories": [], "technologies": ["Python", "PyTorch"], "key_features": ["training"],
                "audience": "analysts", "sections": [{"title": t, "purpose": "x"} for t in ("Overview", "Models", "Datasets", "Evaluation metrics")]}

    def test_ai_path_follows_the_plan(self):
        md = "# Churn predictor\n\nPredicts churn.\n\n## Overview\n\nText.\n\n## Models\n\nA linear model.\n\n## Datasets\n\n## Evaluation metrics\n\n> TODO: none"
        with mock.patch.object(llm, "complete_json", return_value=self.analysis()), mock.patch.object(llm, "complete_text", return_value=md):
            r = gen.generate_ai(self.facts, self.cats, self.cfg)
        self.assertEqual(r.source, "ai")
        self.assertIn("## Models", r.markdown)
        # empty "Datasets" section gets an explicit TODO instead of staying blank
        self.assertRegex(r.markdown, r"## Datasets\n\n> TODO")

    def test_missing_planned_section_is_added(self):
        md = "# X\n\n## Overview\n\na\n\n## Models\n\nb\n\n## Datasets\n\nc\n"
        with mock.patch.object(llm, "complete_json", return_value=self.analysis()), mock.patch.object(llm, "complete_text", return_value=md):
            r = gen.generate_ai(self.facts, self.cats, self.cfg)
        self.assertIn("## Evaluation metrics", r.markdown)

    def test_llm_failure_falls_back_to_offline(self):
        with mock.patch.object(llm, "settings", return_value=self.cfg), mock.patch.object(llm, "complete_json", side_effect=TimeoutError("slow")), mock.patch("sys.stderr"):
            r = gen.generate(self.facts, "fp123")
        self.assertEqual(r.source, "offline")
        self.assertIn("fingerprint=fp123", r.markdown)
        self.assertIn("## Tech stack", r.markdown)
        self.assertIn("pip install -r requirements.txt", r.markdown)


class MergeTests(unittest.TestCase):
    def test_keep_blocks_survive(self):
        old = "# P\n\n## Usage\n\nold text\n\n<!-- whackiest:keep -->\nDemo video: see slides\n<!-- /whackiest:keep -->\n\n## Gone\n\n<!-- whackiest:keep -->\norphan\n<!-- /whackiest:keep -->\n"
        new = "# P\n\n## Usage\n\nnew text\n\n## Testing\n\nrun tests\n"
        out = preserve_keep_blocks(old, new)
        self.assertLess(out.index("Demo video"), out.index("## Testing"))
        self.assertIn("## Notes", out)
        self.assertIn("orphan", out)
        self.assertEqual(preserve_keep_blocks(old, out), out)  # idempotent

    def test_fingerprint_stable_and_sensitive(self):
        root = make_repo(FIXTURES["web-app"])
        try:
            a, b = fingerprint(scan(root)), fingerprint(scan(root))
            self.assertEqual(a, b)
            (root / "src/pages/About.jsx").write_text("export default 1\n", encoding="utf-8")
            self.assertNotEqual(a, fingerprint(scan(root)))
            self.assertEqual(read_fingerprint(f"<!-- whackiest:generated fingerprint={a} category=x source=ai -->"), a)
        finally:
            shutil.rmtree(root, ignore_errors=True)


class CliTests(unittest.TestCase):
    def test_writes_then_skips_when_unchanged(self):
        root = make_repo(FIXTURES["dev-tool"])
        env = dict(os.environ, WHACK_AI="0", PYTHONPATH=str(BROWNIE), PYTHONIOENCODING="utf-8")
        env.pop("GITHUB_OUTPUT", None)
        try:
            run = lambda: subprocess.run([sys.executable, "-m", "readme_gen", "--repo", str(root)], env=env,
                                         capture_output=True, text=True, encoding="utf-8", check=True)
            first = run()
            out = root / "README.whackiest.md"
            self.assertIn("wrote", first.stdout)
            self.assertIn("category=dev-tool", out.read_text(encoding="utf-8"))
            self.assertEqual((root / "README.md").read_text(encoding="utf-8"), FIXTURES["dev-tool"]["README.md"])
            second = run()
            self.assertIn("up to date", second.stdout)
        finally:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
