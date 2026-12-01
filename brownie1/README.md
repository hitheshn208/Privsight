# brownie1: wHACKiest Commit Classification

This is wHACKiest Brownie Challenge 1, feature 1. It is a [Commitizen](https://commitizen-tools.github.io/commitizen/) plugin (`cz_whackiest`) that reads your **staged changes**, classifies them into a wHACKiest prefix with an LLM, and pre-fills the commit prompt so you can review, edit, and approve it.

| Prefix | Purpose | Prefix | Purpose |
|---|---|---|---|
| `whack` | New features | `blueprint` | Architecture / refactoring |
| `unbreak` | Bug fixes | `scribble` | Documentation |
| `polish` | UI/UX | `tune` | Performance |
| `brainwave` | AI/ML | `checkpoint` | Testing / validation |
| `experiment` | Experiments / prototypes | | |

Format: `<prefix>: <description>`, for example `whack: add google login`.

## How it works

```
git add ...                    staged diff (name-status, numstat, patch; secrets masked, ~8k chars)
     │
     ├─ offline heuristic       paths/extensions/keywords → prefix + guess (always runs)
     └─ LLM (backend/.env)      diff + heuristic guess → {prefix, description, confidence, alternates, split_hint}
     │                          invalid / timeout / no key → heuristic result is used
     ▼
cz commit                      prefix list pre-selected ("* suggested"), description pre-filled → Enter / edit
git commit                     prepare-commit-msg hook writes the suggestion into the editor
any commit                     commit-msg hook runs `cz check` against the schema_pattern
```

The tool handles ambiguous and mixed changes in two ways:
- When confidence is low, it flags the change as ambiguous and shows up to two alternate `prefix: description` options.
- When unrelated purposes are mixed, for example a feature plus an unrelated docs edit, it suggests splitting the commit and groups the files by prefix. Tests that go with the code they cover are not treated as a reason to split.

## Setup

```bash
pip install -e brownie1                # installs commitizen, openai, python-dotenv + registers cz_whackiest
cp brownie1/.cz.toml .cz.toml          # commitizen config at the repo root (already done in this repo)
python -m cz_whackiest install         # git hooks: prepare-commit-msg (AI suggestion) + commit-msg (cz check)
```

For another repository, run `python -m cz_whackiest install --repo /path/to/repo` and copy `.cz.toml` there. If you use the pre-commit framework, see `.pre-commit-config.example.yaml`. To remove the hooks, run `python -m cz_whackiest uninstall`. Any hooks that were there before are restored from `*.bak`.

### LLM configuration

The plugin uses the same LLM as the PrivSight backend. It reads settings from `backend/.env`, and if that file is missing, from `<repo>/.env`:

| Variable | Use |
|---|---|
| `LLM_PROVIDER` | `openai` \| `mistral` \| `deepseek` \| `ollama` |
| `OPENAI_API_KEY` / `MISTRAL_API_KEY` / `DEEPSEEK_API_KEY` | key for that provider (none needed for ollama) |
| `LLM_BASE_URL`, `MISTRAL_BASE_URL`, `DEEPSEEK_BASE_URL`, `OLLAMA_BASE_URL` | endpoint overrides, same as the backend |
| `READER_MODEL` | model used for classification (`COMMIT_MODEL` overrides it) |

Extra settings:

| Variable | Effect |
|---|---|
| `WHACK_ENV_FILE` | load a different `.env` file |
| `WHACK_AI=0` | turn the AI off and use the offline heuristic only |
| `WHACK_LLM_TIMEOUT` | LLM timeout in seconds (default 20) |

If no key is set, the tool still works and uses the offline heuristic.

## Usage

```bash
git add .
cz commit                      # interactive: Enter accepts the AI prefix + description, or change them
git commit                     # editor opens with the suggestion and alternates as # comments
python -m cz_whackiest suggest # just print the suggestion for what is staged
git commit -m "polish: ..."    # -m messages are left as-is but still validated by cz check
```

## Testing

```bash
python brownie1/scripts/demo.py            # end-to-end demo, one scenario per prefix plus a mixed change
python brownie1/scripts/demo.py --no-ai    # force the offline heuristic
python brownie1/scripts/demo.py --keep     # keep the demo repo and try `cz commit` there by hand
cd brownie1 && python -m unittest discover -s tests -v   # unit tests (temporary repos, mocked LLM)
```

The demo creates a throwaway repository and installs the hooks in it. For each scenario it stages a realistic change, prints the suggestion, and commits through the real hooks. At the end it checks that a badly formatted message is rejected and prints a PASS/DIFF summary.
