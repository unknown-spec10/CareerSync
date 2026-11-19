"""Learning paths — personalized study plans generated from interview results.

Deliberately import-free: the routers load the learning generator stack, and
importing this package should not. `from app.learning import router` still
resolves because Python imports the submodule on attribute lookup.
"""
