from __future__ import annotations

from dataclasses import dataclass, field

from .conventions import MAX_SUBJECT


@dataclass
class Suggestion:
    prefix: str
    description: str
    confidence: float = 0.5  # 0..1
    alternates: list[tuple[str, str]] = field(default_factory=list)  # (prefix, description)
    split_hint: str = ""  # non-empty when the change mixes unrelated categories
    source: str = "heuristic"  # "ai" | "heuristic"

    @property
    def subject(self) -> str:
        return f"{self.prefix}: {self.description}"

    @property
    def ambiguous(self) -> bool:
        return self.confidence < 0.6 or bool(self.alternates and self.confidence < 0.75)


def render_panel(s: Suggestion) -> str:
    tag = "AI" if s.source == "ai" else "offline heuristic"
    lines = ["", f"  wHACKiest suggestion ({tag}, confidence {s.confidence:.0%}):", f"    {s.subject}"]
    if s.ambiguous:
        lines.append("  This change is ambiguous - double-check the category.")
    for p, d in s.alternates:
        lines.append(f"    alt: {p}: {d}")
    if s.split_hint:
        lines.append(f"  Consider splitting this commit -> {s.split_hint}")
    lines.append("  Press Enter to accept the pre-filled answers, or change them.\n")
    return "\n".join(lines)


def clean_description(text: str, prefix: str = "") -> str:
    """Lowercase-first, single line, no trailing period, no repeated prefix, fits the subject limit."""
    text = " ".join(str(text).split()).strip().strip("\"'`")
    for p in (f"{prefix}:", f"{prefix} :"):
        if prefix and text.lower().startswith(p):
            text = text[len(p):].strip()
    text = text.rstrip(".")
    if text[:1].isupper() and not text[1:2].isupper():  # keep acronyms like "API"
        text = text[0].lower() + text[1:]
    limit = MAX_SUBJECT - len(prefix) - 2
    if len(text) > limit:
        text = text[:limit].rsplit(" ", 1)[0]
    return text
