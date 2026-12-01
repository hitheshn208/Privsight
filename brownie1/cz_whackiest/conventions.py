"""The wHACKiest commit convention: prefixes and what each one means."""

PREFIXES: dict[str, str] = {
    "whack": "New features",
    "unbreak": "Bug fixes",
    "polish": "UI/UX improvements",
    "brainwave": "AI/ML implementations",
    "experiment": "Experiments and prototypes",
    "blueprint": "Architecture and refactoring",
    "scribble": "Documentation",
    "tune": "Performance improvements",
    "checkpoint": "Testing and validation",
}

SCHEMA_PATTERN = r"^(" + "|".join(PREFIXES) + r"): .+$"
MAX_SUBJECT = 72
