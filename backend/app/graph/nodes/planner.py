import time
from concurrent.futures import ThreadPoolExecutor

from langchain_core.runnables import RunnableConfig

from ...llm import add_turn_llm_ms, add_usage, call_json, turn_llm_ms
from ...prompts import PLAN_SCHEMA, PLANNER_SYSTEM, host_of, short_url
from ._common import clean_plan

# The first turn used to run planner then actor back to back (two sequential
# LLM round trips). The actor now runs alongside the planner against a
# provisional one-goal plan; its action is used unless the planner decides to
# open a different site first.
_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="first-actor")


def _provisional_plan(state: dict) -> list[dict]:
    return [{"goal": state["task"], "done_when": "the task is complete"}]


def _actor_would_run(state: dict) -> bool:
    """Mirror route_after_plan: the actor only runs after the planner when the
    vision gate doesn't ask for a screenshot first."""
    from ..router import vision_gate  # local import: router imports this package

    return not vision_gate(state)


def planner(state: dict, config: RunnableConfig) -> dict:
    """Runs once per task, text only."""
    from .actor import actor  # local import keeps module load order simple

    early = None
    if _actor_would_run(state):
        early = _pool.submit(actor, {**state, "plan": _provisional_plan(state), "plan_idx": 0}, config)

    messages = [
        {"role": "system", "content": PLANNER_SYSTEM},
        {
            "role": "user",
            "content": (
                f"TASK: {state['task']}\n"
                f"CURRENT PAGE: {state.get('title') or '(untitled)'} | {short_url(state.get('url'))}"
            ),
        },
    ]
    section_start = time.perf_counter()
    llm_before = turn_llm_ms()
    data, usage = call_json("planner", messages, PLAN_SCHEMA, name="planner", meta={"session": state["session_id"]})
    plan = clean_plan(data.get("plan")) or _provisional_plan(state)
    update = {"plan": plan, "plan_idx": 0, "usage": add_usage(state.get("usage"), usage)}

    # Skip the actor's answer when the planner already knows where to go.
    start_url = (data.get("start_url") or "").strip()
    navigate = bool(start_url and host_of(start_url) != host_of(state.get("url")))

    if early is not None:
        acted = early.result()
        # Both calls overlap, so this whole section is LLM wall time.
        planner_ms = turn_llm_ms() - llm_before
        add_turn_llm_ms(max(0.0, (time.perf_counter() - section_start) * 1000 - planner_ms))
        # The actor's tokens were spent either way.
        update["usage"] = add_usage(acted.get("usage"), usage)
        if not navigate:
            for key in ("memory", "status", "summary", "pending_action"):
                if key in acted:
                    update[key] = acted[key]
            # plan_idx stays 0: subgoal_done referred to the provisional plan.

    if navigate:
        update["pending_action"] = {"type": "open_url", "url": start_url, "reason": "Opening the site needed for this task"}
    return update
