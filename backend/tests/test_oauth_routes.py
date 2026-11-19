"""Route-wiring guards for the OAuth endpoints.

A helper inserted between a decorator and its function silently re-registers
the route on the helper — the symptom is a 422 listing the helper's arguments
instead of the endpoint's. These checks fail fast on that mistake.
"""

from fastapi.routing import APIRoute

from app.main import app


def _iter_api_routes(routes):
    """Yield real APIRoute objects, descending into included routers.

    A flat scan of ``app.routes`` is no longer enough: this FastAPI version
    (0.163) keeps the result of ``include_router()`` as an ``_IncludedRouter``
    wrapper instead of flattening the child routes into ``app.routes``. The
    wrappers expose the original APIRouter as ``original_router``, and those
    can nest (a router that includes another router), so recurse.
    """
    for route in routes:
        if isinstance(route, APIRoute):
            yield route
            continue
        included = getattr(route, "original_router", None)
        if included is not None:
            yield from _iter_api_routes(included.routes)


def _endpoint_for(path: str, method: str = "GET"):
    for route in _iter_api_routes(app.routes):
        if route.path == path and method in (route.methods or set()):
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
    names = {route.endpoint.__name__ for route in _iter_api_routes(app.routes)}
    # Guard against a vacuous pass if the traversal ever stops finding routes.
    assert names, "no APIRoute objects found through included routers"
    assert "_resolve_oauth_user" not in names
