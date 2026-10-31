"""Route-wiring guards for the OAuth endpoints.

A helper inserted between a decorator and its function silently re-registers
the route on the helper — the symptom is a 422 listing the helper's arguments
instead of the endpoint's. These checks fail fast on that mistake.
"""

from fastapi.routing import APIRoute

from app.main import app


def _endpoint_for(path: str):
    for route in app.routes:
        if isinstance(route, APIRoute) and route.path == path:
            return route.endpoint
    return None


def test_google_callback_is_handled_by_google_callback():
    endpoint = _endpoint_for("/api/auth/google/callback")
    assert endpoint is not None, "callback route is not registered"
    assert endpoint.__name__ == "google_callback"


def test_google_login_is_handled_by_google_login():
    endpoint = _endpoint_for("/api/auth/google/login")
    assert endpoint is not None, "google login route is not registered"
    assert endpoint.__name__ == "google_login"


def test_oauth_resolver_is_not_a_route():
    names = {
        route.endpoint.__name__
        for route in app.routes
        if isinstance(route, APIRoute)
    }
    assert "_resolve_oauth_user" not in names
