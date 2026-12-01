"""Heuristic project-category detection with evidence. The LLM gets these as hints, not verdicts."""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .scan import RepoFacts


@dataclass
class Category:
    id: str
    score: float
    evidence: list[str] = field(default_factory=list)


# category -> (dependency names, file-path regex, text keywords searched in docs + problem statement)
SIGNALS: dict[str, tuple[set[str], str, str]] = {
    "ai-ml": (
        {"torch", "tensorflow", "keras", "scikit-learn", "sklearn", "transformers", "onnxruntime", "onnxruntime-web",
         "openai", "anthropic", "langchain", "langgraph", "llama-index", "xgboost", "lightgbm", "spacy", "nltk",
         "sentence-transformers", "@tensorflow/tfjs", "mistralai", "ollama", "huggingface-hub"},
        r"\.(ipynb|onnx|pt|pth|pkl|h5|safetensors)$|(^|/)(models?|training|notebooks|datasets?)/|(^|/)llm\.\w+$",
        r"\b(machine learning|deep learning|neural|llm|language model|model|inference|dataset|prediction|classifier|agent)\b",
    ),
    "fintech": (
        {"stripe", "razorpay", "plaid", "paypal-rest-sdk", "braintree", "web3", "ethers", "yfinance", "alpaca-trade-api"},
        r"(^|/)(payments?|billing|ledger|wallet|transactions?|invoices?)[/._]|\.sol$",
        r"\b(payment|transaction|ledger|wallet|banking|finance|financial|upi|invoice|trading|loan|credit)\b",
    ),
    "web-app": (
        {"react", "react-dom", "next", "vue", "nuxt", "svelte", "@angular/core", "express", "fastapi", "flask",
         "django", "uvicorn", "koa", "nestjs", "@nestjs/core", "vite", "tailwindcss", "streamlit"},
        r"(^|/)(pages|routes|views|templates|static|public|frontend|api)/|(^|/)index\.html$",
        r"\b(web app|website|dashboard|frontend|backend|rest api|websocket|server)\b",
    ),
    "dev-tool": (
        {"click", "typer", "commander", "yargs", "commitizen", "pre-commit", "@actions/core", "oclif", "argparse"},
        r"(^|/)action\.ya?ml$|(^|/)(cli|bin|hooks)/|(^|/)__main__\.py$|\.pre-commit-hooks\.yaml$",
        r"\b(cli|command[- ]line|developer tool|git hook|pre-commit|github action|plugin|sdk|library)\b",
    ),
    "browser-extension": (
        {"webextension-polyfill", "@types/chrome", "plasmo", "wxt"},
        r"(^|/)manifest\.json$",
        r"\b(chrome extension|browser extension|extension|side ?panel|content script|service worker)\b",
    ),
    "mobile": (
        {"react-native", "expo", "flutter", "@capacitor/core", "@ionic/angular"},
        r"(^|/)(android|ios)/|\.(kt|swift|dart)$|pubspec\.yaml$",
        r"\b(mobile app|android|ios|flutter)\b",
    ),
    "data-pipeline": (
        {"pandas", "polars", "pyspark", "airflow", "apache-airflow", "dbt-core", "dagster", "prefect", "kafka-python"},
        r"(^|/)(etl|pipelines?|dags|data)/|\.sql$",
        r"\b(etl|pipeline|data warehouse|analytics|ingestion)\b",
    ),
    "iot": (
        {"paho-mqtt", "rpi.gpio", "pyserial", "johnny-five", "mqtt"},
        r"\.(ino)$|(^|/)(firmware|arduino|esp32|sensors?)/",
        r"\b(iot|sensor|arduino|raspberry pi|esp32|mqtt|embedded)\b",
    ),
    "game": (
        {"pygame", "phaser", "three", "babylonjs", "godot"},
        r"\.(unity|gd|tscn)$|(^|/)(scenes|sprites)/",
        r"\b(game|player|level|score|sprite)\b",
    ),
    "security-privacy": (
        {"cryptography", "pycryptodome", "bcrypt", "argon2-cffi", "jsonwebtoken", "presidio-analyzer", "gitleaks"},
        r"(^|/)(security|crypto|redact\w*|privacy|auth)[/._]|\.gitleaks\.toml$",
        r"\b(privacy|redact\w*|pii|encryption|security|threat|anonymi[sz]\w*|sensitive data|leak)\b",
    ),
}


def detect(facts: RepoFacts, limit: int = 4) -> list[Category]:
    text = (facts.problem_statement + "\n" + "\n".join(facts.docs.values())).lower()
    deps = set(facts.dependencies)
    results = []
    for cat, (dep_set, path_rx, kw_rx) in SIGNALS.items():
        score, evidence = 0.0, []
        hit_deps = sorted(deps & dep_set)
        if hit_deps:
            score += 3 * min(len(hit_deps), 4)
            evidence.append("dependencies: " + ", ".join(hit_deps[:6]))
        rx = re.compile(path_rx, re.I)
        hit_files = [f for f in facts.files if rx.search(f)]
        if hit_files:
            score += 2 * min(len(hit_files), 5) ** 0.5 * 2
            evidence.append("files: " + ", ".join(hit_files[:4]))
        if cat == "browser-extension":
            if any(m.kind == "browser-extension" for m in facts.manifests):
                score += 10
                evidence.append("extension manifest.json")
            elif hit_files:  # a manifest.json that is not a browser manifest says nothing
                score -= 2 * min(len(hit_files), 5) ** 0.5 * 2
        if cat == "dev-tool" and any(m.kind == "github-action" for m in facts.manifests):
            score += 4
        kw = re.findall(kw_rx, text)
        if kw:
            # The problem statement is the strongest statement of purpose: weigh its keywords double.
            ps_hits = len(re.findall(kw_rx, facts.problem_statement.lower()))
            score += min(len(kw), 15) * 0.4 + min(ps_hits, 8) * 0.8
            evidence.append("keywords: " + ", ".join(sorted(set(kw))[:6]))
        if score > 1.5:
            results.append(Category(cat, round(score, 1), evidence))
    results.sort(key=lambda c: c.score, reverse=True)
    return results[:limit] or [Category("web-app" if facts.languages else "dev-tool", 0.5, ["no strong signals"])]
