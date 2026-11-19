"""Interview module.

Deliberately import-free: the router and service pull in the full interview
stack, and importing this package should not. Submodules stay importable and
`from app.interview import router` still resolves — Python falls back to
importing the `app.interview.router` submodule on attribute lookup.
"""
