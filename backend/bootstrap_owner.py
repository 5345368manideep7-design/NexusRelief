"""
Secure First-Owner Bootstrap CLI for NexusRelief.

Usage (interactive hidden password input):
    python -m backend.bootstrap_owner

Optional non-interactive environment setup (for automated scripts/CI):
    NEXUS_OWNER_NAME="Owner Name" NEXUS_OWNER_EMAIL="owner@example.com" NEXUS_OWNER_PASSWORD="..." python -m backend.bootstrap_owner --from-env
"""
import argparse
import getpass
import os
import sys

from backend.auth import AuthValidationError, bootstrap_first_owner
from backend.db import ConflictError, DEFAULT_DB_PATH


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Bootstrap the first NexusRelief OWNER account.")
    parser.add_argument("--db", default=DEFAULT_DB_PATH, help="Path to SQLite database file.")
    parser.add_argument("--from-env", action="store_true", help="Read owner fields from NEXUS_OWNER_* env vars.")
    args = parser.parse_args(argv)

    if args.from_env:
        full_name = os.environ.get("NEXUS_OWNER_NAME", "").strip()
        email = os.environ.get("NEXUS_OWNER_EMAIL", "").strip()
        password = os.environ.get("NEXUS_OWNER_PASSWORD", "")
        confirm = os.environ.get("NEXUS_OWNER_CONFIRM", password)
    else:
        print("=== NexusRelief First-Owner Bootstrap ===")
        full_name = input("Owner full name: ").strip()
        email = input("Owner email address: ").strip()
        password = getpass.getpass("Owner password (hidden): ")
        confirm = getpass.getpass("Confirm owner password (hidden): ")

    try:
        owner = bootstrap_first_owner(
            db_path=args.db,
            full_name=full_name,
            email=email,
            password=password,
            confirm_password=confirm,
        )
    except (AuthValidationError, ConflictError) as exc:
        print(f"Bootstrap rejected: {exc}", file=sys.stderr)
        return 1

    print(f"OWNER account created successfully: {owner['email']} (id={owner['id']}, role={owner['role']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
