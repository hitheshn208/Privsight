# wHACKiest Commit Tool: Setup and Usage

Every commit in Privsight-wHACKiest now uses the format `<prefix>: <description>`. When you commit, a git hook reads your staged changes, asks the project's LLM which prefix fits, and suggests a message. You accept it or edit it. A commit whose message doesn't follow the format is rejected.

## What changed in the repo

These were added at the repo root. No code in `backend/`, `extension/` or `Script Redaction/` changed.

| Path | What it is |
|---|---|
| `.cz.toml` | Commitizen config: the 9 prefixes and the format rule |
| `brownie1/` | The tools: the commit plugin with the AI layer (`cz_whackiest/`), the README generator (`readme_gen/`, `readme-action/`), a demo script and tests |
| `.github/workflows/whackiest-readme.yml` | Regenerates `README.whackiest.md` on push and opens a PR (see [Generated README](#generated-readme-feature-2)) |
| `README.whackiest.md` | The AI-generated README. Don't edit it by hand except inside keep blocks |

The tool uses the same LLM settings as the backend (`backend/.env`), so there is nothing extra to configure if you already run the backend.

Git hooks live in `.git/hooks`, which git never shares. Pulling the repo does not turn anything on: each person runs the setup below once.

## Setup (about 2 minutes)

You need Python 3.10 or newer and git. Run every command from the repo root.

1. Pull the latest `main`.
2. Install the tool. This also installs Commitizen, `openai` and `python-dotenv`:
   ```bash
   pip install -e brownie1
   ```
3. Install the git hooks in your clone:
   ```bash
   python -m cz_whackiest install
   ```
   This adds two hooks:
   - `prepare-commit-msg` writes the AI suggestion into your commit message.
   - `commit-msg` runs `cz check` to enforce the format.

   Any hooks you already had are kept as `*.bak`.
4. Set up the LLM in `backend/.env`. If you don't have the file, copy `backend/.env.example`. The tool reads these values:

   | Variable | Example |
   |---|---|
   | `LLM_PROVIDER` | `deepseek` (or `openai`, `mistral`, `ollama`) |
   | API key for that provider | `DEEPSEEK_API_KEY=...` |
   | `READER_MODEL` | `deepseek-chat` |
   | `COMMIT_MODEL` (optional) | uses a different model for commits only |

   If the LLM settings are missing, commits still work. Suggestions then come from simple file-path rules instead of the AI.
5. Check that it works. Stage any change and run:
   ```bash
   python -m cz_whackiest suggest
   ```
   You should see `wHACKiest suggestion (AI, confidence ...)` and a message.

Optional: `python brownie1/scripts/demo.py` runs the whole flow in a throwaway repo, one example commit per prefix, without touching your work.

To remove the hooks, run `python -m cz_whackiest uninstall`.

## Making a commit

Stage your changes (`git add ...`), then use one of these:

| Command | What happens |
|---|---|
| `cz commit` (recommended) | A panel shows the AI suggestion, its confidence and any alternates. The prefix list opens with the suggestion selected and the description already typed. Press Enter twice to accept, or change either one. |
| `git commit` | Your editor opens with the suggestion on the first line. Alternates and hints are `#` comment lines, which git drops. Edit, save and close. |
| `git commit -m "polish: tighten popup spacing"` | The AI is skipped and your message is used as written, but it must already follow the format. |

Example `cz commit` session:

```
  wHACKiest suggestion (AI, confidence 90%):
    whack: add google oauth login and callback
    alt: blueprint: scaffold auth module with google oauth
  Press Enter to accept the pre-filled answers, or change them.

? Select wHACKiest category  whack: New features  * suggested
? Describe your changes  add google oauth login and callback
```

If you stage unrelated work together, the suggestion says `Consider splitting this commit` and lists the files for each prefix. Committing tests together with the code they cover is fine and gives no hint.

In the VS Code commit box, type a message in the format yourself, or run `cz commit` in the terminal.

## Which prefix

Choose the prefix by what the change does for the project, not by which files it touches. A new feature that also adds CSS is still `whack`.

| Prefix | Use for | Frontend example (`extension/`) | Backend example (`backend/`) |
|---|---|---|---|
| `whack` | New features | `whack: add saved logins tab to sidepanel` | `whack: add websocket endpoint for task status` |
| `unbreak` | Bug fixes | `unbreak: stop popup closing on redaction review` | `unbreak: handle missing session id in agent loop` |
| `polish` | UI/UX | `polish: improve dashboard spacing and hover states` | `polish: clearer error messages in API responses` |
| `brainwave` | AI/ML | `brainwave: tune face detection threshold` | `brainwave: refine planner prompt for multi-tab tasks` |
| `experiment` | Prototypes, spikes | `experiment: try offscreen OCR for screenshots` | `experiment: prototype redis-free session store` |
| `blueprint` | Refactors, architecture | `blueprint: split content script into modules` | `blueprint: move llm client into its own package` |
| `scribble` | Documentation | `scribble: document extension permissions` | `scribble: update WEBSOCKET_API.md` |
| `tune` | Performance | `tune: debounce DOM scans in content script` | `tune: cache page text between steps` |
| `checkpoint` | Tests | `checkpoint: add review payload tests` | `checkpoint: add tests for config loading` |

Description rules:
- start lowercase
- use the imperative ("add", not "added")
- no trailing period
- keep the whole line under 72 characters

## Troubleshooting

The AI never blocks a commit: if it fails, you get a suggestion from the file-path rules instead. Only a badly formatted message stops a commit.

| You see | Fix |
|---|---|
| `commit validation: failed!` | The message doesn't match `<prefix>: <description>`. Use one of the 9 prefixes, then a colon and a space. |
| `LLM config is missing an API key for LLM_PROVIDER=...` | `backend/.env` has no key for that provider. Add the key or change `LLM_PROVIDER`. |
| `AI suggestion failed (... model ...)` | `READER_MODEL` doesn't exist at your provider. For DeepSeek, use `deepseek-chat`. Or set `COMMIT_MODEL`. |
| Suggestion says `offline heuristic` | No working LLM config. Commits still work; fix `backend/.env` to get AI suggestions. |
| `cz: command not found` / `No module named cz_whackiest` | Run `pip install -e brownie1` again, using the same Python you use in the terminal. |
| Hooks stop working after a Python change | The hooks remember the Python they were installed with. Run `python -m cz_whackiest install` again. |
| You must commit now, whatever the message | `git commit --no-verify` skips the hooks. Use it rarely. |
| No AI for one commit | Bash: `WHACK_AI=0 git commit`. PowerShell: `$env:WHACK_AI="0"; git commit` |

## Privacy

Only the staged diff is sent to the LLM configured in `backend/.env`. It is capped at about 8,000 characters. Values that look like API keys, tokens or passwords are masked before sending. Content from lock files and minified files is never sent.

## Generated README (feature 2)

A GitHub Action keeps a second, AI-written README up to date: `README.whackiest.md`. Our hand-written `README.md` is never changed.

How it reaches you:
1. Someone pushes to `main`.
2. The action checks whether anything it reads has changed: code, manifests, READMEs or `PROBLEM_STATEMENT.md`. If not, it stops without calling the LLM.
3. Otherwise it regenerates the file and opens a pull request titled `scribble: update generated README` (or updates the one already open).
4. Review the PR like any other. If something is wrong, fix the source (code, a README, `PROBLEM_STATEMENT.md`) rather than the generated text, because the generated text is overwritten on the next run.

To keep your own text in the generated file, wrap it in keep markers. It stays put on every run:

```markdown
<!-- whackiest:keep -->
Demo video: https://...
<!-- /whackiest:keep -->
```

To run it yourself before pushing:

```bash
python -m readme_gen --dry-run     # print what it would write (uses backend/.env)
python -m readme_gen               # write README.whackiest.md
```

To help it understand the project, put the hackathon problem statement in `PROBLEM_STATEMENT.md` at the repo root. It is the strongest signal of what the project is for.

One-time setup:
- Add the secret `WHACK_LLM_API_KEY` under Settings → Secrets and variables → Actions.
- So the action can open the PR itself, do one of these:
  - A repo admin turns on "Allow GitHub Actions to create and approve pull requests" under Settings → Actions → General.
  - Someone adds a personal access token as the secret `WHACK_PR_TOKEN`. A fine-grained token for this repo needs Contents: read & write and Pull requests: read & write.
- If neither is done, the action still pushes the `whackiest/readme` branch. The run's summary page shows a **Create the pull request** link; open the PR from there.

## Reference

| Command | Purpose |
|---|---|
| `python -m cz_whackiest install [--repo PATH]` | Install the hooks (in this repo or another one) |
| `python -m cz_whackiest uninstall` | Remove the hooks and restore any you had before |
| `python -m cz_whackiest suggest` | Print the suggestion for what's staged |
| `python brownie1/scripts/demo.py [--no-ai] [--keep]` | End-to-end demo in a throwaway repo |
| `python -m readme_gen [--dry-run] [--force] [--repo PATH]` | Generate `README.whackiest.md` |
| `cd brownie1 && python -m unittest discover -s tests` | Unit tests (both features) |

| Env variable | Effect |
|---|---|
| `WHACK_AI=0` | Turn the AI off and use the file-path rules only |
| `WHACK_ENV_FILE` | Load a different `.env` file |
| `WHACK_LLM_TIMEOUT` | LLM timeout in seconds (default 20) |
| `COMMIT_MODEL` | Use a different model for commits than `READER_MODEL` |
| `README_MODEL` | Model for the README generator (falls back to `COMMIT_MODEL`, then `READER_MODEL`) |
