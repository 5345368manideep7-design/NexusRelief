"""
Authentication, Argon2id Password Hashing, RBAC, and Persistent Session Management.
Uses argon2-cffi (Argon2id) and SHA-256 hashed opaque session tokens + session-bound CSRF tokens.
"""
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import re
import secrets
import sqlite3
import uuid

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerifyMismatchError

from backend.db import (
    ConflictError,
    DEFAULT_DB_PATH,
    EntityNotFoundError,
    get_connection,
    init_db,
    transaction,
    utc_now_iso,
)

EMAIL_REGEX = re.compile(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$")
SESSION_COOKIE_NAME = "nexus_session"
CSRF_COOKIE_NAME = "nexus_csrf"
DEFAULT_SESSION_HOURS = 24
REMEMBER_SESSION_DAYS = 30
VALID_ROLES = ("OWNER", "USER")

_argon2_hasher = PasswordHasher()


class AuthValidationError(ValueError):
    """Raised when registration, bootstrap, or login fields fail validation."""


class AuthenticationError(Exception):
    """Raised when login credentials, suspended status, or session tokens fail."""


class AuthorizationError(Exception):
    """Raised when a user lacks permission for a role-restricted operation."""


def normalize_email(email: str) -> str:
    return (email or "").strip().lower()


def validate_full_name(full_name: str) -> str:
    cleaned = " ".join((full_name or "").strip().split())
    if len(cleaned) < 2 or len(cleaned) > 80:
        raise AuthValidationError("Full name must be between 2 and 80 characters.")
    return cleaned


def validate_email(email: str) -> str:
    norm = normalize_email(email)
    if not norm or len(norm) > 254 or not EMAIL_REGEX.match(norm):
        raise AuthValidationError("Please enter a valid email address.")
    return norm


def validate_password(password: str) -> str:
    if not isinstance(password, str) or len(password) < 8:
        raise AuthValidationError("Password must be at least 8 characters long.")
    if len(password) > 128:
        raise AuthValidationError("Password must be 128 characters or fewer.")
    if not any(ch.isalpha() for ch in password) or not any(ch.isdigit() for ch in password):
        raise AuthValidationError("Password must include at least one letter and one number.")
    return password


def hash_password(password: str) -> str:
    return _argon2_hasher.hash(password)


def verify_password(password: str, stored_hash: str) -> bool:
    if not password or not stored_hash:
        return False
    if stored_hash.startswith("$argon2"):
        try:
            return bool(_argon2_hasher.verify(stored_hash, password))
        except (VerifyMismatchError, InvalidHashError, Exception):
            return False
    if stored_hash.startswith("scrypt$"):
        try:
            _scheme, n_str, r_str, p_str, salt_b64, hash_b64 = stored_hash.split("$")
            salt = base64.b64decode(salt_b64.encode("ascii"))
            expected = base64.b64decode(hash_b64.encode("ascii"))
            actual = hashlib.scrypt(
                password.encode("utf-8"),
                salt=salt,
                n=int(n_str),
                r=int(r_str),
                p=int(p_str),
                dklen=len(expected),
            )
            return hmac.compare_digest(actual, expected)
        except Exception:
            return False
    return False


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _public_user_dict(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "full_name": row["full_name"],
        "email": row["email"],
        "role": row["role"],
        "is_active": bool(row["is_active"]),
        "created_at": row["created_at"],
    }


def register_user(
    db_path: str,
    full_name: str,
    email: str,
    password: str,
    confirm_password: str,
) -> dict:
    """Public registration: ALWAYS assigns role='USER'. Never allows OWNER selection."""
    clean_name = validate_full_name(full_name)
    clean_email = validate_email(email)
    valid_pw = validate_password(password)
    if valid_pw != confirm_password:
        raise AuthValidationError("Password and confirm password do not match.")

    pw_hash = hash_password(valid_pw)
    user_id = f"USR-{uuid.uuid4().hex[:10].upper()}"
    now = utc_now_iso()

    conn = get_connection(db_path)
    try:
        with transaction(conn):
            existing = conn.execute("SELECT id FROM users WHERE email = ?", (clean_email,)).fetchone()
            if existing is not None:
                raise ConflictError("An account with this email address already exists.")
            try:
                conn.execute(
                    """
                    INSERT INTO users (id, full_name, email, password_hash, role, is_active, created_at, updated_at)
                    VALUES (?, ?, ?, ?, 'USER', 1, ?, ?)
                    """,
                    (user_id, clean_name, clean_email, pw_hash, now, now),
                )
            except sqlite3.IntegrityError as exc:
                raise ConflictError("An account with this email address already exists.") from exc

            row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            return _public_user_dict(row)
    finally:
        conn.close()


def bootstrap_first_owner(
    db_path: str,
    full_name: str,
    email: str,
    password: str,
    confirm_password: str,
) -> dict:
    """
    One-time CLI bootstrap for the first OWNER account.
    Refuses execution if any OWNER already exists in the database.
    """
    init_db(db_path)
    clean_name = validate_full_name(full_name)
    clean_email = validate_email(email)
    valid_pw = validate_password(password)
    if valid_pw != confirm_password:
        raise AuthValidationError("Password and confirm password do not match.")

    pw_hash = hash_password(valid_pw)
    user_id = f"OWN-{uuid.uuid4().hex[:10].upper()}"
    now = utc_now_iso()

    conn = get_connection(db_path)
    try:
        with transaction(conn):
            owner_exists = conn.execute("SELECT id, email FROM users WHERE role = 'OWNER' LIMIT 1").fetchone()
            if owner_exists is not None:
                raise ConflictError("An OWNER account already exists. Duplicate owner bootstrap is prohibited.")

            email_exists = conn.execute("SELECT id FROM users WHERE email = ?", (clean_email,)).fetchone()
            if email_exists is not None:
                raise ConflictError("An account with this email address already exists.")

            conn.execute(
                """
                INSERT INTO users (id, full_name, email, password_hash, role, is_active, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'OWNER', 1, ?, ?)
                """,
                (user_id, clean_name, clean_email, pw_hash, now, now),
            )
            row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            return _public_user_dict(row)
    finally:
        conn.close()


def authenticate_user(db_path: str, email: str, password: str) -> dict:
    clean_email = validate_email(email)
    if not isinstance(password, str) or not password:
        raise AuthValidationError("Password is required.")

    conn = get_connection(db_path)
    try:
        row = conn.execute("SELECT * FROM users WHERE email = ?", (clean_email,)).fetchone()
        if row is None or not verify_password(password, row["password_hash"]):
            raise AuthenticationError("Invalid email address or password.")
        if not row["is_active"]:
            raise AuthenticationError("This account has been suspended by an administrator.")
        return _public_user_dict(row)
    finally:
        conn.close()


def create_session(db_path: str, user_id: str, remember_me: bool = False) -> tuple[str, str, int | None]:
    raw_token = secrets.token_urlsafe(32)
    csrf_token = secrets.token_urlsafe(24)
    token_hash = _hash_token(raw_token)
    now_dt = datetime.now(timezone.utc)
    if remember_me:
        expires_dt = now_dt + timedelta(days=REMEMBER_SESSION_DAYS)
        max_age = REMEMBER_SESSION_DAYS * 24 * 3600
    else:
        expires_dt = now_dt + timedelta(hours=DEFAULT_SESSION_HOURS)
        max_age = None

    now_iso = now_dt.isoformat()
    expires_iso = expires_dt.isoformat()

    conn = get_connection(db_path)
    try:
        with transaction(conn):
            conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now_iso,))
            conn.execute(
                """
                INSERT INTO sessions (token_hash, user_id, csrf_token, remember_me, expires_at, created_at, last_seen_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (token_hash, user_id, csrf_token, 1 if remember_me else 0, expires_iso, now_iso, now_iso),
            )
    finally:
        conn.close()
    return raw_token, csrf_token, max_age


def get_session_context(db_path: str, raw_token: str | None) -> tuple[dict, str] | None:
    if not raw_token:
        return None
    token_hash = _hash_token(raw_token)
    now_iso = utc_now_iso()

    conn = get_connection(db_path)
    try:
        row = conn.execute(
            """
            SELECT u.id, u.full_name, u.email, u.role, u.is_active, u.created_at,
                   s.expires_at, s.csrf_token
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            """,
            (token_hash,),
        ).fetchone()
        if row is None:
            return None
        if row["expires_at"] <= now_iso or not row["is_active"]:
            with transaction(conn):
                conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
            return None
        with transaction(conn):
            conn.execute("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?", (now_iso, token_hash))
        return _public_user_dict(row), row["csrf_token"]
    finally:
        conn.close()


def get_session_user(db_path: str, raw_token: str | None) -> dict | None:
    ctx = get_session_context(db_path, raw_token)
    return ctx[0] if ctx is not None else None


def revoke_session(db_path: str, raw_token: str | None) -> None:
    if not raw_token:
        return
    token_hash = _hash_token(raw_token)
    conn = get_connection(db_path)
    try:
        with transaction(conn):
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
    finally:
        conn.close()


def list_users(db_path: str) -> list[dict]:
    conn = get_connection(db_path)
    try:
        rows = conn.execute(
            "SELECT id, full_name, email, role, is_active, created_at FROM users ORDER BY created_at ASC"
        ).fetchall()
        return [_public_user_dict(r) for r in rows]
    finally:
        conn.close()


def update_user_access(
    db_path: str,
    actor_user_id: str,
    target_user_id: str,
    role: str | None = None,
    is_active: bool | None = None,
) -> dict:
    if role is not None and role not in VALID_ROLES:
        raise AuthValidationError("Role must be OWNER or USER.")
    if actor_user_id == target_user_id:
        if role is not None and role != "OWNER":
            raise AuthorizationError("An owner cannot demote their own active account.")
        if is_active is False:
            raise AuthorizationError("An owner cannot suspend their own active account.")

    conn = get_connection(db_path)
    try:
        with transaction(conn):
            target = conn.execute("SELECT * FROM users WHERE id = ?", (target_user_id,)).fetchone()
            if target is None:
                raise EntityNotFoundError(f"User not found: {target_user_id}")

            new_role = role if role is not None else target["role"]
            new_active = (1 if is_active else 0) if is_active is not None else target["is_active"]

            if target["role"] == "OWNER" and (new_role != "OWNER" or new_active == 0):
                other_owners = conn.execute(
                    "SELECT COUNT(*) AS c FROM users WHERE role = 'OWNER' AND is_active = 1 AND id != ?",
                    (target_user_id,),
                ).fetchone()["c"]
                if other_owners == 0:
                    raise AuthorizationError("At least one active OWNER account must remain.")

            conn.execute(
                "UPDATE users SET role = ?, is_active = ?, updated_at = ? WHERE id = ?",
                (new_role, new_active, utc_now_iso(), target_user_id),
            )
            if new_active == 0:
                conn.execute("DELETE FROM sessions WHERE user_id = ?", (target_user_id,))
            updated = conn.execute("SELECT * FROM users WHERE id = ?", (target_user_id,)).fetchone()
            return _public_user_dict(updated)
    finally:
        conn.close()


def update_own_profile(db_path: str, user_id: str, full_name: str) -> dict:
    clean_name = validate_full_name(full_name)
    conn = get_connection(db_path)
    try:
        with transaction(conn):
            cur = conn.execute(
                "UPDATE users SET full_name = ?, updated_at = ? WHERE id = ?",
                (clean_name, utc_now_iso(), user_id),
            )
            if cur.rowcount != 1:
                raise EntityNotFoundError("User not found.")
            row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            return _public_user_dict(row)
    finally:
        conn.close()
