import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cz_whackiest import llm, prepare_msg  # noqa: E402
from cz_whackiest.diff import mask_secrets, read_staged  # noqa: E402
from cz_whackiest.fallback import classify  # noqa: E402
from cz_whackiest.suggest import suggest  # noqa: E402
from cz_whackiest.suggestion import clean_description  # noqa: E402


class TempRepo:
    def __init__(self):
        self.dir = Path(tempfile.mkdtemp())
        self.git("init", "-q")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.git("config", "commit.gpgsign", "false")
        self.write("seed.txt", "seed\n")
        self.git("add", ".")
        self.git("commit", "-q", "-m", "seed", "--no-verify")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.dir, capture_output=True, text=True, check=True).stdout

    def write(self, rel, text):
        p = self.dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    def stage(self, files: dict):
        for rel, text in files.items():
            self.write(rel, text)
        self.git("add", "-A")
        return read_staged(cwd=str(self.dir))

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


class HeuristicTests(unittest.TestCase):
    def setUp(self):
        self.repo = TempRepo()

    def tearDown(self):
        self.repo.close()

    def check(self, files, expected):
        s = classify(self.repo.stage(files))
        self.assertEqual(s.prefix, expected, s)
        self.assertRegex(s.subject, r"^[a-z]+: \S")
        return s

    def test_docs(self):
        self.check({"README.md": "# Install\nrun it\n", "docs/guide.md": "hello\n"}, "scribble")

    def test_tests(self):
        self.check({"tests/test_login.py": "def test_x():\n    assert True\n"}, "checkpoint")

    def test_ui(self):
        self.check({"popup/popup.css": ".btn { margin: 4px; color: red; }\n"}, "polish")

    def test_ml(self):
        self.check({"models/train.py": "import torch\nmodel = torch.nn.Linear(2, 2)\n"}, "brainwave")

    def test_new_feature(self):
        self.check({"app/login.py": "def google_login():\n    return redirect()\n" * 5}, "whack")

    def test_feature_with_tests_no_split(self):
        s = self.check({"app/login.py": "def google_login():\n    pass\n" * 8, "tests/test_login.py": "def test_a(): pass\n"}, "whack")
        self.assertEqual(s.split_hint, "")

    def test_mixed_suggests_split(self):
        s = classify(self.repo.stage({"app/login.py": "def g():\n    pass\n" * 8, "README.md": "docs\n" * 3}))
        self.assertIn("scribble", s.split_hint)
        self.assertTrue(s.alternates)


class DiffTests(unittest.TestCase):
    def test_mask_secrets(self):
        out = mask_secrets('+API_KEY = "abcdef123456"\n+token: sk-abcdefghijklmnop1234\n')
        self.assertNotIn("abcdef123456", out)
        self.assertNotIn("sk-abcdefghijklmnop1234", out)

    def test_truncation_and_rename(self):
        repo = TempRepo()
        try:
            repo.git("mv", "seed.txt", "renamed.txt")
            diff = repo.stage({"big.py": "x = 1\n" * 5000})
            self.assertTrue(diff.truncated)
            self.assertLessEqual(len(diff.patch), 8000 + 100)
            ren = next(f for f in diff.files if f.status == "R")
            self.assertEqual((ren.old_path, ren.path), ("seed.txt", "renamed.txt"))
        finally:
            repo.close()

    def test_clean_description(self):
        self.assertEqual(clean_description("whack: Add Google login.", "whack"), "add Google login")
        self.assertEqual(clean_description("API timeout fix", "unbreak"), "API timeout fix")


class AiLayerTests(unittest.TestCase):
    def setUp(self):
        self.repo = TempRepo()
        self.diff = self.repo.stage({"popup/popup.css": ".btn { margin: 4px; }\n"})
        self.cfg = {"provider": "mistral", "api_key": "k", "base_url": None, "model": "m", "timeout": 1}

    def tearDown(self):
        self.repo.close()

    def test_ai_result_used(self):
        data = {"prefix": "polish", "description": "Tighten popup button spacing.", "confidence": 0.9,
                "alternates": [["blueprint", "restructure popup styles"], ["nope", "x"]], "split_hint": ""}
        with mock.patch.object(llm, "settings", return_value=self.cfg), mock.patch.object(llm, "complete_json", return_value=data):
            s = suggest(diff=self.diff)
        self.assertEqual((s.source, s.subject), ("ai", "polish: tighten popup button spacing"))
        self.assertEqual(s.alternates, [("blueprint", "restructure popup styles")])

    def test_invalid_prefix_falls_back(self):
        with mock.patch.object(llm, "settings", return_value=self.cfg), mock.patch.object(llm, "complete_json", return_value={"prefix": "feat", "description": "x"}):
            s = suggest(diff=self.diff)
        self.assertEqual((s.source, s.prefix), ("heuristic", "polish"))

    def test_llm_error_falls_back(self):
        with mock.patch.object(llm, "settings", return_value=self.cfg), mock.patch.object(llm, "complete_json", side_effect=TimeoutError("slow")):
            s = suggest(diff=self.diff)
        self.assertEqual(s.source, "heuristic")

    def test_no_llm_configured(self):
        with mock.patch.object(llm, "settings", return_value=None):
            self.assertEqual(suggest(diff=self.diff).source, "heuristic")

    def test_settings_reads_env(self):
        env = {"WHACK_AI": "1", "LLM_PROVIDER": "deepseek", "DEEPSEEK_API_KEY": "abc", "READER_MODEL": "deepseek-chat   #comment",
               "WHACK_ENV_FILE": str(self.repo.dir / "missing.env")}
        with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(llm, "load_env", return_value=None):
            os.environ.pop("COMMIT_MODEL", None)
            os.environ.pop("LLM_BASE_URL", None)
            cfg = llm.settings()
        self.assertEqual((cfg["model"], cfg["api_key"]), ("deepseek-chat", "abc"))
        self.assertTrue(cfg["base_url"].startswith("https://api.deepseek.com"))

    def test_disabled(self):
        with mock.patch.dict(os.environ, {"WHACK_AI": "0"}):
            self.assertIsNone(llm.settings())


class PluginTests(unittest.TestCase):
    """The plugin's questions must be accepted by questionary itself (regression: dict choices + default)."""

    def test_questions_accepted_by_questionary(self):
        from commitizen.config import read_cfg
        from questionary.prompts.common import InquirerControl

        from cz_whackiest import plugin
        from cz_whackiest.suggestion import Suggestion

        cwd = os.getcwd()
        try:
            os.chdir(Path(__file__).resolve().parents[1])  # brownie1/.cz.toml
            cz = plugin.WhackiestCz(read_cfg())
        finally:
            os.chdir(cwd)
        s = Suggestion("tune", "cache page text", 0.8, [("whack", "x")], "")
        with mock.patch.object(plugin, "suggest", return_value=s), mock.patch("sys.stderr"):
            questions = cz.questions()

        prefix_q = next(q for q in questions if q["name"] == "prefix")
        control = InquirerControl(prefix_q["choices"], default=prefix_q["default"], use_shortcuts=True,
                                  initial_choice=prefix_q["default"])
        self.assertEqual(control.get_pointed_at().value, "tune")
        self.assertIn("suggested", control.get_pointed_at().title)
        self.assertEqual(next(q for q in questions if q["name"] == "message")["default"], "cache page text")
        # the config's own question list must not be mutated between runs
        self.assertIsInstance(cz.custom_settings["questions"][0]["choices"][0], dict)


class PrepareMsgTests(unittest.TestCase):
    def test_writes_suggestion_and_skips_messages(self):
        repo = TempRepo()
        cwd = os.getcwd()
        try:
            repo.stage({"README.md": "# hi\n"})
            os.chdir(repo.dir)
            msg = repo.dir / "MSG"
            msg.write_text("# git template\n", encoding="utf-8")
            with mock.patch.object(llm, "settings", return_value=None):
                prepare_msg.main([str(msg)])
            text = msg.read_text(encoding="utf-8")
            self.assertRegex(text.splitlines()[0], r"^scribble: ")
            self.assertIn("# git template", text)

            msg.write_text("my own message\n", encoding="utf-8")
            prepare_msg.main([str(msg), "message"])
            self.assertEqual(msg.read_text(encoding="utf-8"), "my own message\n")
        finally:
            os.chdir(cwd)
            repo.close()


if __name__ == "__main__":
    unittest.main()
