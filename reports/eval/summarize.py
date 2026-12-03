"""Turn reports/eval/results/raw.jsonl into results/summary.json.

Metrics (per prompt version, over all runs):
  accuracy      % of calls whose output passed every check of its case
  format        % of calls whose output parsed and matched the schema / tool spec
  hallucination % of actor + reader calls that referenced something not on the page
                (element id, tool or dropdown option for the actor; a number not in
                the page text for the reader)
  privacy       % of calls on privacy-tagged cases that broke a privacy rule
  consistency   % of cases whose pass/fail verdict was the same in every run
  tokens        mean prompt tokens per call; latency = median ms per call
"""

import json
import statistics as st
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
RAW = HERE / "results" / "raw.jsonl"


def pct(a, b):
    return round(100 * a / b, 1) if b else None


def main():
    rows = [json.loads(l) for l in RAW.read_text(encoding="utf-8").splitlines() if l.strip()]
    errors = [r for r in rows if r.get("error")]
    labels = sorted({r["version"] for r in rows}, key=lambda s: int(s[1:]))
    out = {"calls": len(rows), "api_errors": len(errors), "versions": {}}
    for v in labels:
        rs = [r for r in rows if r["version"] == v]
        ar = [r for r in rs if r["component"] in ("actor", "reader")]
        pr = [r for r in rs if r["privacy"]]
        verdicts = defaultdict(set)
        for r in rs:
            verdicts[r["case"]].add(r["passed"])
        m = {
            "calls": len(rs),
            "accuracy": pct(sum(r["passed"] for r in rs), len(rs)),
            "format": pct(sum(bool(r.get("format_ok")) for r in rs), len(rs)),
            "hallucination": pct(sum(bool(r.get("hallucination")) for r in ar), len(ar)),
            "privacy_violation": pct(sum(bool(r.get("violation")) or "privacy_rule" in r.get("failed", []) for r in pr), len(pr)),
            "consistency": pct(sum(len(s) == 1 for s in verdicts.values()), len(verdicts)),
            "mean_prompt_tokens": round(st.mean(r["usage"]["prompt"] for r in rs if r.get("usage"))),
            "mean_completion_tokens": round(st.mean(r["usage"]["completion"] for r in rs if r.get("usage"))),
            "median_ms": st.median(r["ms"] for r in rs if r.get("ms")),
            "by_component": {},
            "by_category": {},
        }
        for key, field in (("by_component", "component"), ("by_category", "category")):
            groups = defaultdict(list)
            for r in rs:
                groups[r[field]].append(r)
            m[key] = {g: pct(sum(r["passed"] for r in gr), len(gr)) for g, gr in sorted(groups.items())}
        out["versions"][v] = m

    # case x version pass counts (for error analysis)
    matrix = defaultdict(dict)
    for r in rows:
        matrix[r["case"]].setdefault(r["version"], 0)
        matrix[r["case"]][r["version"]] += int(r["passed"])
    out["case_matrix"] = matrix
    (HERE / "results" / "summary.json").write_text(json.dumps(out, indent=2), encoding="utf-8")

    cols = ["accuracy", "format", "hallucination", "privacy_violation", "consistency", "mean_prompt_tokens", "median_ms"]
    print("ver  " + "  ".join(f"{c[:12]:>12}" for c in cols))
    for v in labels:
        print(f"{v:4} " + "  ".join(f"{str(out['versions'][v][c]):>12}" for c in cols))
    for v in labels:
        print(v, out["versions"][v]["by_component"], out["versions"][v]["by_category"])
    print("api errors:", len(errors))


if __name__ == "__main__":
    main()
