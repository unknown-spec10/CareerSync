"""Task dispatch helpers for async work (Cloud Tasks + local fallbacks).""" 

__all__ = ["create_parse_task"]
from .cloud_tasks import create_parse_task
