"""Summarise backend/logs/usage.jsonl (one line per real LLM call made by the
running backend) into reports/eval/results/usage_summary.json.

Only counts, token numbers and timings are read; the log holds no task text."""

import json
import statistics as st
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOG = HERE.parents[1] / "backend" / "logs" / "usage.jsonl"


def pct(values, q):
    values = sorted(values)
    if not values:
        return None
    k = max(0, min(len(values) - 1, round(q * (len(values) - 1))))
    return values[k]


def main():
    rows = [json.loads(line) for line in LOG.read_text(encoding="utf-8").splitlines() if line.strip()]
    by_node = defaultdict(list)
    for r in rows:
        by_node[r["node"]].append(r)
    nodes = {}
    for node, rs in sorted(by_node.items(), key=lambda kv: -len(kv[1])):
        ms = [r["ms"] for r in rs if "ms" in r]
        prompt = sum(r["prompt"] for r in rs)
        nodes[node] = {
            "calls": len(rs),
            "mean_prompt_tokens": round(st.mean(r["prompt"] for r in rs)),
            "mean_completion_tokens": round(st.mean(r["completion"] for r in rs)),
            "cached_share_pct": round(100 * sum(r["cached"] for r in rs) / prompt, 1) if prompt else 0.0,
            "median_ms": st.median(ms) if ms else None,
            "p95_ms": pct(ms, 0.95),
        }
    sessions = {r.get("session") for r in rows if r.get("session")}
    actor = len(by_node.get("actor", []))
    retry = len(by_node.get("actor_retry", []))
    per_session = Counter(r.get("session") for r in rows if r.get("session"))
    summary = {
        "calls": len(rows),
        "first": rows[0]["ts"],
        "last": rows[-1]["ts"],
        "sessions": len(sessions),
        "models": dict(Counter(r["model"] for r in rows)),
        "calls_per_session_median": st.median(per_session.values()),
        "actor_retry_rate_pct": round(100 * retry / actor, 1) if actor else None,
        "image_calls": sum(1 for r in rows if r.get("image")),
        "overall_cached_share_pct": round(100 * sum(r["cached"] for r in rows) / sum(r["prompt"] for r in rows), 1),
        "nodes": nodes,
    }
    out = HERE / "results" / "usage_summary.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
