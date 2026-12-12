"""Set a known password on the seeded demo accounts (SQLite demo DB only).

Usage: python -m scripts.set_demo_password <sqlite_path> <password>

Prints the accounts it touched (emails only, never the hash). Never point this
at a production database.
"""

import sqlite3
import sys

from app.auth import get_password_hash


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: set_demo_password.py <sqlite_path> <password>")
        return 2
    path, password = sys.argv[1], sys.argv[2]
    digest = get_password_hash(password)

    con = sqlite3.connect(path)
    try:
        # one student that actually has applicant data, plus one admin
        student = con.execute(
            "select u.id, u.email from users u join applicants a on a.user_id = u.id "
            "order by u.id limit 1"
        ).fetchone()
        admin = con.execute(
            "select id, email from users where role = 'admin' order by id limit 1"
        ).fetchone()

        for row in (student, admin):
            if not row:
                continue
            user_id, email = row
            con.execute(
                "update users set password_hash = ?, is_verified = 1, is_active = 1 where id = ?",
                (digest, user_id),
            )
            print(f"  {email}  (id={user_id})")
        con.commit()
    finally:
        con.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
