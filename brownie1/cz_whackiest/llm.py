"""LLM access using the same provider settings as the PrivSight backend (backend/.env).

Provider / key / base-url resolution mirrors backend/app/config.py. That module cannot be
imported directly: it hard-requires every backend setting (actor/planner models, Redis, ...).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

_PROVIDERS = ("openai", "ollama", "mistral", "deepseek")


def _repo_root() -> Path | None:
    try:
        out = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=True)
        return Path(out.stdout.strip())
    except (OSError, subprocess.CalledProcessError):
        return None


def load_env() -> Path | None:
    """Load WHACK_ENV_FILE, else <repo>/backend/.env, else <repo>/.env. Real env vars win."""
    candidates = []
    if os.getenv("WHACK_ENV_FILE"):
        candidates.append(Path(os.environ["WHACK_ENV_FILE"]))
    root = _repo_root()
    if root:
        candidates += [root / "backend" / ".env", root / ".env"]
    for path in candidates:
        if path.is_file():
            from dotenv import load_dotenv

            load_dotenv(path, override=False)
            return path
    return None


COMMIT_MODEL_VARS = ("COMMIT_MODEL", "READER_MODEL", "PLANNER_MODEL")


def settings(model_vars: tuple[str, ...] = COMMIT_MODEL_VARS, default_timeout: float = 20) -> dict | None:
    """Resolved {provider, api_key, base_url, model, timeout}, or None when the LLM is not usable.

    The model is the first non-empty variable of `model_vars`. WHACK_LLM_API_KEY (one secret for CI)
    overrides the provider-specific key.
    """
    if os.getenv("WHACK_AI", "1").strip().lower() in ("0", "false", "no", "off"):
        return None
    load_env()
    provider = os.getenv("LLM_PROVIDER", "openai").strip().lower()
    if provider not in _PROVIDERS:
        return None

    if provider == "ollama":
        base_url = os.getenv("LLM_BASE_URL") or f"{os.getenv('OLLAMA_BASE_URL', 'http://localhost:11434').rstrip('/')}/v1"
        api_key = "ollama"
    elif provider == "mistral":
        base_url = os.getenv("LLM_BASE_URL") or os.getenv("MISTRAL_BASE_URL") or "https://api.mistral.ai/v1"
        api_key = os.getenv("MISTRAL_API_KEY", "")
    elif provider == "deepseek":
        base_url = os.getenv("LLM_BASE_URL") or os.getenv("DEEPSEEK_BASE_URL") or "https://api.deepseek.com"
        api_key = os.getenv("DEEPSEEK_API_KEY", "")
    else:
        base_url = os.getenv("LLM_BASE_URL") or None
        api_key = os.getenv("OPENAI_API_KEY", "")

    api_key = os.getenv("WHACK_LLM_API_KEY") or api_key
    # Strip inline comments that dotenv may leave on unquoted values (e.g. "model   #gpt-4.1-mini").
    model = next((v.split("#")[0].strip() for v in (os.getenv(n, "") for n in model_vars) if v.split("#")[0].strip()), "")
    api_key = api_key.split("#")[0].strip()
    if not model or not api_key:
        missing = f"a model ({' or '.join(model_vars)})" if not model else f"an API key for LLM_PROVIDER={provider}"
        print(f"wHACKiest: LLM config is missing {missing}.", file=sys.stderr)
        return None
    return {
        "provider": provider,
        "api_key": api_key,
        "base_url": base_url,
        "model": model,
        "timeout": float(os.getenv("WHACK_LLM_TIMEOUT", str(default_timeout))),
    }


def _extract_json(text: str) -> dict:
    text = text.strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", text, re.S)
        if not m:
            raise
        return json.loads(m.group(0))


def _chat(system: str, user: str, cfg: dict, max_tokens: int, json_mode: bool) -> str:
    from openai import OpenAI

    client = OpenAI(api_key=cfg["api_key"], base_url=cfg["base_url"], timeout=cfg["timeout"], max_retries=0)
    messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    kwargs = {"model": cfg["model"], "messages": messages, "temperature": 0.2, "max_tokens": max_tokens}
    if not json_mode:
        return client.chat.completions.create(**kwargs).choices[0].message.content or ""
    try:
        resp = client.chat.completions.create(response_format={"type": "json_object"}, **kwargs)
    except Exception as err:  # some models/endpoints reject response_format: retry plain
        if "response_format" not in str(err) and "json" not in str(err).lower():
            raise
        resp = client.chat.completions.create(**kwargs)
    return resp.choices[0].message.content or ""


def complete_json(system: str, user: str, cfg: dict, max_tokens: int = 400) -> dict:
    """One chat completion that must return a JSON object. Raises on any failure."""
    return _extract_json(_chat(system, user, cfg, max_tokens, json_mode=True))


def complete_text(system: str, user: str, cfg: dict, max_tokens: int = 4000) -> str:
    """One plain-text chat completion. Raises on any failure."""
    return _chat(system, user, cfg, max_tokens, json_mode=False)
