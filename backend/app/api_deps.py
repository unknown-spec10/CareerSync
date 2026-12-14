"""Shared FastAPI request dependencies.

``get_db`` and ``_get_applicant`` used to live in :mod:`app.interview.common`,
so :mod:`app.learning.router` had to import an interview module for generic
request plumbing (P1-13). They now live here, a neutral module both feature
packages can depend on. :mod:`app.routers.deps` holds the route helpers
(``resolve_applicant``, ``authorize_applicant_access``, upload validation) but
no request-session factory.

This is the only ``get_db``: every route module depends on this function, so a
test overriding request sessions overrides ``app.api_deps.get_db`` once.
"""

from fastapi import HTTPException
from sqlalchemy.orm import Session as DBSession

from .db import Applicant, SessionLocal
from .db.helpers import latest_applicant_for_user


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _get_applicant(current_user, db: DBSession) -> Applicant:
    """Resolve the Applicant record from the authenticated user."""
    if not getattr(current_user, "is_active", True):
        raise HTTPException(status_code=403, detail="Account is deactivated")
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found.")
    return applicant
