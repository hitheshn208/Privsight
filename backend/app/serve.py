"""The PrivSight backend with Prometheus monitoring.

    uvicorn app.serve:app --host 0.0.0.0 --port 8000

Same app and endpoints as app.main, plus GET /metrics for Prometheus.
"""
from .main import app as _app
from .observability import instrument

app = instrument(_app)
