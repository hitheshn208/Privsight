"""The PrivSight backend with Prometheus monitoring.

    uvicorn app.serve:app --host 0.0.0.0 --port 8000

Same app and endpoints as app.main, plus GET /metrics for Prometheus.
If prometheus-client isn't installed, the backend still starts (without
/metrics) and logs how to fix it.
"""
import logging

from .main import app as _app

try:
    from .observability import instrument
except ImportError as exc:  # prometheus-client missing from this environment
    logging.getLogger("privsight").warning(
        "Monitoring is off: %s. Install it with `pip install -r requirements.txt` "
        "in the environment that runs uvicorn; until then GET /metrics returns 404.", exc)
    app = _app
else:
    app = instrument(_app)
