"""Charts for the report, drawn from the measured results only:
reports/eval/results/summary.json, usage_summary.json and redaction_eval.json."""

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

HERE = Path(__file__).resolve().parent
RES = HERE.parent / "eval" / "results"
OUT = HERE / "figures"
OUT.mkdir(exist_ok=True)

BLUE, ORANGE, AQUA = "#257de0", "#f47230", "#00b894"   # default validated categorical slots 1-3
INK, INK2, GRID, AXIS = "#191919", "#666666", "#e7e7e7", "#c2c2c2"

plt.rcParams.update({
    "font.family": "Times New Roman", "font.size": 10, "axes.edgecolor": AXIS, "axes.labelcolor": INK2,
    "xtick.color": INK2, "ytick.color": INK2, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "axes.grid.axis": "y", "grid.color": GRID, "grid.linewidth": 0.6, "axes.axisbelow": True,
    "savefig.dpi": 300, "savefig.bbox": "tight",
})


def bars(ax, labels, values, color, title, ylim, fmt="{:.0f}", ylabel="%"):
    xs = range(len(labels))
    ax.bar(xs, values, width=0.62, color=color, edgecolor="white", linewidth=1)
    ax.set_xticks(list(xs), labels)
    ax.set_ylim(*ylim)
    ax.set_title(title, fontsize=11, color=INK, loc="left")
    ax.set_ylabel(ylabel)
    for x, v in zip(xs, values):
        ax.text(x, v + (ylim[1] - ylim[0]) * 0.015, fmt.format(v), ha="center", va="bottom", fontsize=8, color=INK)


def fig_versions(summary):
    vs = summary["versions"]
    labels = list(vs)
    fig, axes = plt.subplots(2, 2, figsize=(7.0, 5.0))
    bars(axes[0][0], labels, [vs[v]["accuracy"] for v in labels], BLUE, "(a) Task accuracy (higher is better)", (0, 105))
    bars(axes[0][1], labels, [vs[v]["format"] for v in labels], BLUE, "(b) Format compliance (higher is better)", (0, 105))
    bars(axes[1][0], labels, [vs[v]["hallucination"] for v in labels], BLUE, "(c) Hallucinated references (lower is better)",
         (0, max(5, max(vs[v]["hallucination"] for v in labels) * 1.3)), fmt="{:.1f}")
    bars(axes[1][1], labels, [vs[v]["privacy_violation"] for v in labels], BLUE, "(d) Privacy-rule violations (lower is better)",
         (0, max(5, max(vs[v]["privacy_violation"] for v in labels) * 1.3)), fmt="{:.1f}")
    fig.tight_layout(h_pad=1.6, w_pad=1.6)
    fig.savefig(OUT / "fig_versions.png")
    plt.close(fig)


def fig_tokens(summary):
    vs = summary["versions"]
    labels = list(vs)
    fig, ax = plt.subplots(figsize=(6.0, 2.6))
    vals = [vs[v]["mean_prompt_tokens"] for v in labels]
    bars(ax, labels, vals, BLUE, "Mean prompt tokens per call", (0, max(vals) * 1.2), ylabel="tokens")
    fig.savefig(OUT / "fig_tokens.png")
    plt.close(fig)


def fig_latency(usage):
    nodes = [n for n in ("planner", "actor", "actor_retry", "reader", "compare", "replanner") if n in usage["nodes"]]
    med = [usage["nodes"][n]["median_ms"] / 1000 for n in nodes]
    p95 = [usage["nodes"][n]["p95_ms"] / 1000 for n in nodes]
    fig, ax = plt.subplots(figsize=(6.2, 2.8))
    xs = range(len(nodes))
    w = 0.36
    ax.bar([x - w / 2 for x in xs], med, width=w, color=BLUE, edgecolor="white", linewidth=1, label="Median")
    ax.bar([x + w / 2 for x in xs], p95, width=w, color=ORANGE, edgecolor="white", linewidth=1, label="95th percentile")
    ax.set_xticks(list(xs), [f"{n}\n(n={usage['nodes'][n]['calls']})" for n in nodes])
    ax.set_ylabel("seconds per call")
    ax.set_ylim(0, max(p95) * 1.2)
    ax.legend(frameon=False, fontsize=9, loc="upper left")
    for x, v in zip(xs, med):
        ax.text(x - w / 2, v + 0.05, f"{v:.1f}", ha="center", fontsize=8, color=INK)
    for x, v in zip(xs, p95):
        ax.text(x + w / 2, v + 0.05, f"{v:.1f}", ha="center", fontsize=8, color=INK)
    fig.savefig(OUT / "fig_latency.png")
    plt.close(fig)


def fig_redaction(red):
    engines = ["legacy", "rules", "rules_ner"]
    names = {"legacy": "Legacy regex + Compromise.js", "rules": "New engine, rules only", "rules_ner": "New engine + DistilBERT-NER"}
    colors = {"legacy": BLUE, "rules": ORANGE, "rules_ner": AQUA}
    corpora = ["tuning", "holdout"]
    fig, ax = plt.subplots(figsize=(6.2, 2.8))
    w = 0.26
    for i, e in enumerate(engines):
        vals = [red[e][c]["recall"] for c in corpora]
        xs = [j + (i - 1) * w for j in range(len(corpora))]
        ax.bar(xs, vals, width=w, color=colors[e], edgecolor="white", linewidth=1, label=names[e])
        for x, v in zip(xs, vals):
            ax.text(x, v + 1.2, f"{v:.1f}", ha="center", fontsize=8, color=INK)
    ax.set_xticks([0, 1], ["Tuning corpus (85 values)", "Held-out corpus (51 values)"])
    ax.set_ylabel("recall %")
    ax.set_ylim(0, 115)
    ax.legend(frameon=False, fontsize=8.5, loc="upper center", ncol=3, bbox_to_anchor=(0.5, 1.13))
    fig.savefig(OUT / "fig_redaction.png")
    plt.close(fig)


def main():
    summary = json.loads((RES / "summary.json").read_text(encoding="utf-8"))
    usage = json.loads((RES / "usage_summary.json").read_text(encoding="utf-8"))
    red = json.loads((RES / "redaction_eval.json").read_text(encoding="utf-8"))
    fig_versions(summary)
    fig_latency(usage)
    print("figures in", OUT)


if __name__ == "__main__":
    main()
