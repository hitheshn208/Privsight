# brownie1: wHACKiest Brownie Challenge 1

Two tools for the wHACKiest Brownie Challenge 1:

1. **Commit classification** (`cz_whackiest`, below).
2. **Personalized README generator** (`readme_gen` + a GitHub Action). See [Feature 2](#feature-2-personalized-readme-generator).

## Feature 1: commit classification

This is a [Commitizen](https://commitizen-tools.github.io/commitizen/) plugin (`cz_whackiest`) that reads your **staged changes**, classifies them into a wHACKiest prefix with an LLM, and pre-fills the commit prompt so you can review, edit, and approve it.

| Prefix | Purpose | Prefix | Purpose |
|---|---|---|---|
| `whack` | New features | `blueprint` | Architecture / refactoring |
| `unbreak` | Bug fixes | `scribble` | Documentation |
| `polish` | UI/UX | `tune` | Performance |
| `brainwave` | AI/ML | `checkpoint` | Testing / validation |
| `experiment` | Experiments / prototypes | | |

Format: `<prefix>: <description>`, for example `whack: add google login`.

### How it works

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

### Setup

```bash
pip install -e brownie1                # installs commitizen, openai, python-dotenv + registers cz_whackiest
cp brownie1/.cz.toml .cz.toml          # commitizen config at the repo root (already done in this repo)
python -m cz_whackiest install         # git hooks: prepare-commit-msg (AI suggestion) + commit-msg (cz check)
```

For another repository, run `python -m cz_whackiest install --repo /path/to/repo` and copy `.cz.toml` there. If you use the pre-commit framework, see `.pre-commit-config.example.yaml`. To remove the hooks, run `python -m cz_whackiest uninstall`. Any hooks that were there before are restored from `*.bak`.

#### LLM configuration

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

### Usage

```bash
git add .
cz commit                      # interactive: Enter accepts the AI prefix + description, or change them
git commit                     # editor opens with the suggestion and alternates as # comments
python -m cz_whackiest suggest # just print the suggestion for what is staged
git commit -m "polish: ..."    # -m messages are left as-is but still validated by cz check
```

### Testing

```bash
python brownie1/scripts/demo.py            # end-to-end demo, one scenario per prefix plus a mixed change
python brownie1/scripts/demo.py --no-ai    # force the offline heuristic
python brownie1/scripts/demo.py --keep     # keep the demo repo and try `cz commit` there by hand
cd brownie1 && python -m unittest discover -s tests -v   # unit tests (temporary repos, mocked LLM)
```

The demo creates a throwaway repository and installs the hooks in it. For each scenario it stages a realistic change, prints the suggestion, and commits through the real hooks. At the end it checks that a badly formatted message is rejected and prints a PASS/DIFF summary.

## Feature 2: personalized README generator

`readme_gen` reads the repository: its problem statement (`PROBLEM_STATEMENT.md`), file tree, languages, manifests (`package.json`, `requirements.txt`, `pyproject.toml`, browser `manifest.json`, Docker, workflows), existing docs and entry-point files. It then writes `README.whackiest.md` with sections chosen for **this** project type. The hand-written `README.md` is never touched.

```
scan (no LLM)          files, languages, manifests, docs, entry points, problem statement (secrets masked)
detect (no LLM)        scored categories with evidence: ai-ml, fintech, web-app, dev-tool, browser-extension,
                       mobile, data-pipeline, iot, game, security-privacy
LLM call 1 (JSON)      name, tagline, category, technologies, key features, section plan
                       (starts from category blueprints, keeps only sections the facts support, adds project-specific ones)
LLM call 2 (markdown)  writes the planned sections from repository facts only: real commands and paths,
                       no invented URLs or metrics, "> TODO:" when a fact is missing
post-process           planned headings checked, keep-blocks restored, fingerprint header added
```

Examples of how the sections adapt:

| Project type | Typical sections |
|---|---|
| AI/ML | Models, Datasets, Evaluation metrics, Inference pipeline |
| Fintech | Financial use case, Transaction workflow, Security considerations |
| Web app | Features, Architecture, Installation, Usage, API |
| Developer tool | Installation, Commands, Integrations, Configuration |
| Browser extension | Loading the extension, Permissions, Extension architecture, Privacy |

Behaviour:
- **Preserving docs:** existing READMEs are inputs, so their setup steps and explanations carry over. Text you add to `README.whackiest.md` inside `<!-- whackiest:keep -->` ... `<!-- /whackiest:keep -->` survives every regeneration.
- **Only on relevant changes:** a fingerprint of everything the generator reads is stored in the file header. A push that changes none of it exits early, with no LLM call and no PR.
- **Never fails:** with no key, or if the LLM fails, it writes an offline, facts-only README.

### Run locally

```bash
python -m readme_gen                       # writes README.whackiest.md (LLM from backend/.env)
python -m readme_gen --dry-run             # print instead of writing
python -m readme_gen --repo path/to/other  # any repository
python -m readme_gen --force               # ignore the fingerprint
```

The model comes from `README_MODEL`, then `COMMIT_MODEL`, then `READER_MODEL`.

### GitHub Action

`.github/workflows/whackiest-readme.yml` runs on every push to `main` and on manual dispatch. When the README changed, it opens or updates one pull request: branch `whackiest/readme`, title `scribble: update generated README`.

One-time repository setup:
1. Add the secret `WHACK_LLM_API_KEY` (your DeepSeek key): Settings → Secrets and variables → Actions.
2. Optional variables: `LLM_PROVIDER` (default `deepseek`) and `README_MODEL` (default `deepseek-chat`).
3. So the action can open the PR itself, either turn on "Allow GitHub Actions to create and approve pull requests" (Settings → Actions → General, admin only), or add a personal access token as the secret `WHACK_PR_TOKEN` (Contents and Pull requests: read & write). If PR creation is blocked, the job still succeeds: the `whackiest/readme` branch is pushed and the run summary links to a one-click "create pull request" page.

To use it in another repository:

```yaml
- uses: actions/checkout@v4
- id: readme
  uses: hitheshn208/Privsight-wHACKiest/brownie1/readme-action@main
  with:
    llm-provider: deepseek
    llm-model: deepseek-chat
    llm-api-key: ${{ secrets.WHACK_LLM_API_KEY }}
- if: steps.readme.outputs.changed == 'true'
  uses: peter-evans/create-pull-request@v6
  with:
    branch: whackiest/readme
    title: "scribble: update generated README"
    commit-message: "scribble: update generated README"
    body-path: ${{ steps.readme.outputs.summary-path }}
```

Action inputs:

| Input | Default |
|---|---|
| `output-path` | `README.whackiest.md` |
| `problem-statement-path` | `PROBLEM_STATEMENT.md` |
| `llm-provider` | `deepseek` |
| `llm-api-key` | (empty = offline mode) |
| `llm-model` | `deepseek-chat` |
| `llm-base-url` | (empty) |
| `force` | `false` |

Action outputs: `changed`, `category`, `technologies`, `source`, `summary-path`.

