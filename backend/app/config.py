import os

from dotenv import load_dotenv

load_dotenv()


def _int(name: str, default: int) -> int:
    return int(os.getenv(name, str(default)))


def _bool(name: str, default: bool) -> bool:
    return os.getenv(name, "1" if default else "0").strip().lower() in ("1", "true", "yes", "on")


# --- LLM -------------------------------------------------------------------
# One OpenAI-compatible client serves every provider. For Ollama, LLM_BASE_URL
# defaults to its OpenAI-compatible /v1 endpoint; for Mistral, to La Plateforme;
# for DeepSeek, to api.deepseek.com.
LLM_PROVIDERS = ("openai", "ollama", "mistral", "deepseek")
LLM_PROVIDER = os.getenv("LLM_PROVIDER", "openai").strip().lower()
if LLM_PROVIDER not in LLM_PROVIDERS:
    raise RuntimeError(f"LLM_PROVIDER must be one of {', '.join(LLM_PROVIDERS)} (got {LLM_PROVIDER!r})")
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
MISTRAL_API_KEY = os.getenv("MISTRAL_API_KEY", "")
DEEPSEEK_API_KEY = os.getenv("DEEPSEEK_API_KEY", "")
OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
MISTRAL_BASE_URL = os.getenv("MISTRAL_BASE_URL", "https://api.mistral.ai/v1")
DEEPSEEK_BASE_URL = os.getenv("DEEPSEEK_BASE_URL") or "https://api.deepseek.com"

if LLM_PROVIDER == "ollama":
    LLM_BASE_URL = os.getenv("LLM_BASE_URL", f"{OLLAMA_BASE_URL.rstrip('/')}/v1")
elif LLM_PROVIDER == "mistral":
    LLM_BASE_URL = os.getenv("LLM_BASE_URL") or MISTRAL_BASE_URL
elif LLM_PROVIDER == "deepseek":
    LLM_BASE_URL = os.getenv("LLM_BASE_URL") or DEEPSEEK_BASE_URL
else:
    LLM_BASE_URL = os.getenv("LLM_BASE_URL") or None


def _required(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise RuntimeError(f"{name} must be set in .env (see .env.example)")
    return value


# Models come only from .env -- no hardcoded defaults.
ACTOR_MODEL = _required("ACTOR_MODEL")
PLANNER_MODEL = _required("PLANNER_MODEL")
READER_MODEL = _required("READER_MODEL")

# Sized to fit each node's own output: a cut-off tool call / JSON is lost
# entirely (the reader's schema alone allows ~80 + 150 words).
ACTOR_MAX_TOKENS = _int("ACTOR_MAX_TOKENS", 400)
PLANNER_MAX_TOKENS = _int("PLANNER_MAX_TOKENS", 700)  # todo list with kinds/tabs/deps
READER_MAX_TOKENS = _int("READER_MAX_TOKENS", 500)
# Per-request timeout; the SDK default (600 s, 2 retries) could freeze a task for 10+ minutes.
LLM_TIMEOUT_SECONDS = _int("LLM_TIMEOUT_SECONDS", 45)

# --- Access ------------------------------------------------------------------
# Browsers always send an Origin header, so this stops ordinary web pages
# from driving the agent (and spending the API key) via ws://localhost.
# Extension origins (chrome-extension://...) are allowed; list specific ones
# here to pin a single extension id, e.g. chrome-extension://abcdefghijklmnop
ALLOWED_ORIGINS = [o.strip().rstrip("/") for o in os.getenv("ALLOWED_ORIGINS", "").split(",") if o.strip()]

# Reasoning models (gpt-5*, o-series) spend hidden reasoning tokens out of the
# same completion budget, so they get extra headroom on top of *_MAX_TOKENS.
REASONING_EFFORT = os.getenv("REASONING_EFFORT", "minimal").strip().lower()
REASONING_TOKEN_HEADROOM = _int("REASONING_TOKEN_HEADROOM", 1000)

# --- Budgets ---------------------------------------------------------------
MAX_TOTAL_STEPS = _int("MAX_TOTAL_STEPS", 30)
MAX_SCREENSHOTS = _int("MAX_SCREENSHOTS", 6)
MAX_REPLANS = _int("MAX_REPLANS", 2)
MAX_TABS = _int("MAX_TABS", 4)  # agent-opened tabs per task (multi-tab compare)
MAX_ELEMENTS = _int("MAX_ELEMENTS", 80)
MAX_LABEL_CHARS = _int("MAX_LABEL_CHARS", 60)
MAX_JOURNAL_IN_PROMPT = _int("MAX_JOURNAL_IN_PROMPT", 5)
MAX_JOURNAL_STORED = _int("MAX_JOURNAL_STORED", 12)
MAX_MEMORY_NOTES = _int("MAX_MEMORY_NOTES", 10)
MAX_PAGE_TEXT_CHARS = _int("MAX_PAGE_TEXT_CHARS", 6000)

# --- Vision ----------------------------------------------------------------
IMAGE_MAX_SIDE = _int("IMAGE_MAX_SIDE", 768)
IMAGE_JPEG_QUALITY = _int("IMAGE_JPEG_QUALITY", 55)
IMAGE_DETAIL = os.getenv("IMAGE_DETAIL", "low")
# Whether the actor model accepts image input. DeepSeek's API is text-only, so
# it defaults off there: the agent then never asks for screenshots and works
# from the element list + read_page alone.
LLM_VISION = _bool("LLM_VISION", LLM_PROVIDER != "deepseek")
DEBUG_IMAGES = _bool("DEBUG_IMAGES", False)

# --- Storage ---------------------------------------------------------------
USE_REDIS = _bool("USE_REDIS", True)
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
SESSION_TTL_MINUTES = _int("SESSION_TTL_MINUTES", 30)

if LLM_PROVIDER == "openai" and not OPENAI_API_KEY:
    raise RuntimeError("OPENAI_API_KEY is required when LLM_PROVIDER=openai")
if LLM_PROVIDER == "mistral" and not MISTRAL_API_KEY:
    raise RuntimeError("MISTRAL_API_KEY is required when LLM_PROVIDER=mistral")
if LLM_PROVIDER == "deepseek" and not DEEPSEEK_API_KEY:
    raise RuntimeError("DEEPSEEK_API_KEY is required when LLM_PROVIDER=deepseek")

# The key sent to whichever endpoint is active (Ollama ignores it).
LLM_API_KEY = {
    "mistral": MISTRAL_API_KEY,
    "deepseek": DEEPSEEK_API_KEY,
}.get(LLM_PROVIDER) or OPENAI_API_KEY or "ollama"
