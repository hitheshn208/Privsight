"""Per-category README section blueprints. Guidance for the LLM, not a fixed template:
the LLM keeps a section only when the repository has facts for it."""

from __future__ import annotations

# Sections every README gets, whatever the category.
CORE = [
    ("Overview", "what the project is and the problem it solves, from the problem statement"),
    ("Key features", "the concrete capabilities found in the code"),
    ("Tech stack", "languages, frameworks and services actually used"),
    ("Project structure", "the main folders and what each holds"),
]

BLUEPRINTS: dict[str, list[tuple[str, str]]] = {
    "ai-ml": [
        ("Models", "which models are used or trained, where they run, how they are called"),
        ("Datasets", "data sources, formats, preprocessing; say so when none are bundled"),
        ("Evaluation metrics", "how quality is measured; TODO note when no metrics exist in the repo"),
        ("Inference pipeline", "how input flows through the model(s) to output"),
        ("Configuration", "model/provider settings and environment variables"),
    ],
    "fintech": [
        ("Financial use case", "the money problem addressed and who it serves"),
        ("Transaction workflow", "step-by-step flow of a transaction through the system"),
        ("Security considerations", "auth, data protection, compliance-relevant handling"),
        ("Integrations", "payment gateways, banks or APIs used"),
    ],
    "web-app": [
        ("Architecture", "frontend, backend, data stores and how they talk"),
        ("Installation", "exact setup commands from the manifests"),
        ("Usage", "how to run it and what a user does"),
        ("API", "endpoints or socket messages, when present"),
    ],
    "dev-tool": [
        ("Installation", "how to install the tool"),
        ("Commands", "every command or entry point with what it does"),
        ("Integrations", "git hooks, CI, editors or other tools it plugs into"),
        ("Configuration", "config files and environment variables"),
    ],
    "browser-extension": [
        ("Loading the extension", "how to load it unpacked in the browser"),
        ("Permissions", "each manifest permission and why it is needed"),
        ("Extension architecture", "background/service worker, content scripts, popup, side panel and their messaging"),
        ("Privacy", "what data the extension touches and where it goes"),
    ],
    "mobile": [
        ("Supported platforms", "Android/iOS versions and devices"),
        ("Building and running", "emulator and device setup commands"),
        ("App flow", "main screens and navigation"),
    ],
    "data-pipeline": [
        ("Data sources", "where data comes from"),
        ("Pipeline stages", "each transformation step in order"),
        ("Outputs", "tables, files or dashboards produced"),
        ("Scheduling", "how and when it runs"),
    ],
    "iot": [
        ("Hardware", "boards, sensors and wiring"),
        ("Firmware setup", "flashing and configuration"),
        ("Data flow", "from sensor to backend/dashboard"),
    ],
    "game": [
        ("Gameplay", "rules, controls and goal"),
        ("Running the game", "build and launch steps"),
        ("Assets and engine", "engine, scenes and asset layout"),
    ],
    "security-privacy": [
        ("Threat model", "what is protected, from whom"),
        ("Data handling", "what sensitive data is detected, redacted, stored or sent"),
        ("Security considerations", "limits, trust boundaries and safe-use notes"),
    ],
}

CLOSING = [
    ("Getting started", "prerequisites and first run, using real commands"),
    ("Contributing", "how to work on it, including the commit convention if the repo has one"),
]


def blueprint(categories: list[str]) -> list[tuple[str, str]]:
    """Core + the primary category's sections + secondary categories' sections, de-duplicated by title."""
    seen, out = set(), []
    for title, why in CORE + [s for c in categories for s in BLUEPRINTS.get(c, [])] + CLOSING:
        if title.lower() not in seen:
            seen.add(title.lower())
            out.append((title, why))
    return out
