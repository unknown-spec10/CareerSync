import datetime


def utcnow() -> datetime.datetime:
    """Naive UTC now. Deliberately tz-naive: the SQLite columns are naive and every
    existing comparison assumes that. This is the one place to change if the schema
    ever moves to aware datetimes."""
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
