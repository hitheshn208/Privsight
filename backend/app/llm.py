"""Single OpenAI-compatible client for OpenAI, Mistral, DeepSeek and Ollama, plus lightweight
token-usage logging (append-only JSONL, one line per call)."""

import json
import logging
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from typing import Any, Literal

from openai import OpenAI

from .config import (
    ACTOR_MAX_TOKENS,
    ACTOR_MODEL,
    LLM_API_KEY,
    LLM_BASE_URL,
    LLM_PROVIDER,
    LLM_TIMEOUT_SECONDS,
    LLM_VISION,
    PLANNER_MAX_TOKENS,
    PLANNER_MODEL,
    READER_MAX_TOKENS,
    READER_MODEL,
    REASONING_EFFORT,
    REASONING_TOKEN_HEADROOM,
)

Role = Literal["actor", "planner", "reader"]

_MODELS = {"actor": ACTOR_MODEL, "planner": PLANNER_MODEL, "reader": READER_MODEL}
_MAX_TOKENS = {"actor": ACTOR_MAX_TOKENS, "planner": PLANNER_MAX_TOKENS, "reader": READER_MAX_TOKENS}

log = logging.getLogger("privsight")

client = OpenAI(
    api_key=LLM_API_KEY,
    base_url=LLM_BASE_URL,
    timeout=LLM_TIMEOUT_SECONDS,
    max_retries=1,
)

LOG_PATH = Path(__file__).resolve().parents[1] / "logs" / "usage.jsonl"
LOG_PATH.parent.mkdir(exist_ok=True, parents=True)
_LOG_LOCK = Lock()

# Per-thread LLM time for the current turn (each turn runs in its own worker
# thread via asyncio.to_thread; the planner's parallel actor call adds to the
# caller's total explicitly). main._run reads it to split turn time into
# LLM vs everything else (graph + checkpointing).
_turn = threading.local()


def reset_turn_llm_ms() -> None:
    _turn.ms = 0.0


def turn_llm_ms() -> float:
    return getattr(_turn, "ms", 0.0)


def add_turn_llm_ms(ms: float) -> None:
    _turn.ms = turn_llm_ms() + ms


def _timed_create(**kwargs):
    started = time.perf_counter()
    response = client.chat.completions.create(**kwargs)
    ms = (time.perf_counter() - started) * 1000
    add_turn_llm_ms(ms)
    return response, round(ms)


def is_reasoning_model(model: str) -> bool:
    """OpenAI reasoning models (gpt-5 family, o1/o3/o4) reject `temperature`
    and `max_tokens`. The gpt-5 *chat* variants are not reasoning models."""
    if LLM_PROVIDER != "openai":
        return False
    name = model.lower().rsplit("/", 1)[-1]
    if name.startswith("gpt-5"):
        return "-chat" not in name
    return name[:2] in ("o1", "o3", "o4")


def _generation_params(role: Role) -> dict:
    """Sampling / length params for the role's model, in the shape it accepts."""
    model, max_tokens = _MODELS[role], _MAX_TOKENS[role]
    if is_reasoning_model(model):
        # Reasoning tokens count against max_completion_tokens; without the
        # headroom a small budget is used up before any visible output.
        params = {"max_completion_tokens": max_tokens + REASONING_TOKEN_HEADROOM}
        if REASONING_EFFORT:
            params["reasoning_effort"] = REASONING_EFFORT
        return params
    return {"max_tokens": max_tokens, "temperature": 0}


def _usage(response) -> dict:
    usage = getattr(response, "usage", None)
    if usage is None:
        return {"prompt": 0, "completion": 0, "cached": 0}
    details = getattr(usage, "prompt_tokens_details", None)
    cached = (getattr(details, "cached_tokens", 0) or 0) if details else 0
    # DeepSeek reports its context-cache hits under its own field name.
    cached = cached or getattr(usage, "prompt_cache_hit_tokens", 0) or 0
    return {
        "prompt": getattr(usage, "prompt_tokens", 0) or 0,
        "completion": getattr(usage, "completion_tokens", 0) or 0,
        "cached": cached,
    }


def _warn_if_truncated(response, node: str) -> None:
    """A reply cut at max_tokens loses its tool arguments / JSON entirely."""
    if getattr(response.choices[0], "finish_reason", None) == "length":
        log.warning("%s output hit max_tokens and was truncated; raise the *_MAX_TOKENS setting", node)


def parse_json_object(content: str) -> dict:
    """Parse model JSON; tolerate prose/code fences and never raise."""
    try:
        data = json.loads(content or "{}")
    except json.JSONDecodeError:
        # Local models occasionally wrap JSON in prose/code fences.
        start, end = content.find("{"), content.rfind("}")
        try:
            data = json.loads(content[start : end + 1]) if start != -1 and end > start else {}
        except json.JSONDecodeError:
            data = {}
    return data if isinstance(data, dict) else {}


def log_usage(*, node: str, model: str, usage: dict, meta: dict | None = None) -> None:
    entry = {"ts": datetime.now(UTC).isoformat(), "node": node, "model": model, **usage, **(meta or {})}
    with _LOG_LOCK, LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


def add_usage(totals: dict | None, usage: dict) -> dict:
    totals = dict(totals or {})
    for key in ("prompt", "completion", "cached"):
        totals[key] = totals.get(key, 0) + usage.get(key, 0)
    totals["calls"] = totals.get("calls", 0) + 1
    return totals


def parse_tool_call(tool_call: Any) -> dict:
    """Normalise an SDK object or a raw dict into {id, name, arguments(dict), raw_arguments}."""
    fn = tool_call.get("function", {}) if isinstance(tool_call, dict) else tool_call.function
    name = fn.get("name") if isinstance(fn, dict) else fn.name
    raw = fn.get("arguments", "{}") if isinstance(fn, dict) else fn.arguments
    if isinstance(raw, dict):
        args, raw = raw, json.dumps(raw)
    else:
        try:
            args = json.loads(raw or "{}")
        except json.JSONDecodeError:
            args = {}
    call_id = tool_call.get("id") if isinstance(tool_call, dict) else tool_call.id
    return {"id": call_id or "call_0", "name": name, "arguments": args, "raw_arguments": raw}


def _strip_images(messages: list[dict]) -> list[dict]:
    """Drop image parts for text-only models (e.g. DeepSeek), which reject them."""
    out = []
    for m in messages:
        content = m.get("content")
        if isinstance(content, list):
            parts = [p for p in content if p.get("type") != "image_url"]
            m = {**m, "content": "\n\n".join(p.get("text", "") for p in parts if p.get("type") == "text")}
        out.append(m)
    return out


def call_tools(messages: list[dict], tools: list[dict], *, node: str, meta: dict | None = None) -> tuple[dict | None, dict]:
    """Forced single tool call. Returns (parsed_tool_call | None, usage)."""
    if not LLM_VISION:
        messages = _strip_images(messages)
    extra = {"parallel_tool_calls": False} if LLM_PROVIDER in ("openai", "mistral") else {}
    # Mistral's native spelling of "must call a tool" is "any".
    tool_choice = "any" if LLM_PROVIDER == "mistral" else "required"
    response, ms = _timed_create(
        model=_MODELS["actor"],
        messages=messages,
        tools=tools,
        tool_choice=tool_choice,
        **_generation_params("actor"),
        **extra,
    )
    usage = _usage(response)
    log_usage(node=node, model=_MODELS["actor"], usage=usage, meta={**(meta or {}), "ms": ms})
    _warn_if_truncated(response, node)
    tool_calls = response.choices[0].message.tool_calls or []
    return (parse_tool_call(tool_calls[0]) if tool_calls else None), usage


def call_json(role: Role, messages: list[dict], schema: dict, *, name: str, meta: dict | None = None) -> tuple[dict, dict]:
    """Structured output against a strict JSON schema. Returns (data, usage)."""
    if LLM_PROVIDER == "deepseek":
        # DeepSeek only has JSON mode (no json_schema): put the schema in the
        # prompt instead. JSON mode also requires the word "json" in the prompt.
        messages = [*messages, {
            "role": "system",
            "content": f"Reply with a single JSON object only, matching this JSON schema:\n{json.dumps(schema)}",
        }]
        response_format = {"type": "json_object"}
    else:
        response_format = {
            "type": "json_schema",
            "json_schema": {"name": name, "schema": schema, "strict": True},
        }
    response, ms = _timed_create(
        model=_MODELS[role],
        messages=messages,
        response_format=response_format,
        **_generation_params(role),
    )
    usage = _usage(response)
    log_usage(node=name, model=_MODELS[role], usage=usage, meta={**(meta or {}), "ms": ms})
    _warn_if_truncated(response, name)
    return parse_json_object(response.choices[0].message.content or "{}"), usage
