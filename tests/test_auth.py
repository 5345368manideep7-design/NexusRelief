"""
Complete Authentication, Argon2id, First-Owner Bootstrap, RBAC & Dual-Dashboard Tests.
Uses direct in-process ASGI execution against FastAPI + SQLite (zero mocks on backend/DB).
Run: python -m unittest tests/test_auth.py -v
"""
from datetime import datetime, timedelta, timezone
import hashlib
from http.cookies import SimpleCookie
import json
import os
import tempfile
import unittest
from urllib.parse import urlencode

from backend.auth import CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, bootstrap_first_owner
from backend.bootstrap_owner import main as bootstrap_cli_main
from backend.db import ConflictError, get_connection, transaction
from server import create_app


class ASGIClient:
    """Minimal stateful HTTP cookie-jar client executing FastAPI's ASGI coroutine directly."""

    def __init__(self, app):
        self.app = app
        self.cookies: dict[str, str] = {}

    def request(self, method: str, path: str, json_body=None, headers=None):
        raw_headers = []
        hdrs = {k.lower(): v for k, v in (headers or {}).items()}
        body = b""
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            hdrs.setdefault("content-type", "application/json")
        if self.cookies:
            cookie_str = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
            hdrs["cookie"] = cookie_str
        for k, v in hdrs.items():
            raw_headers.append((k.encode("latin-1"), v.encode("latin-1")))

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": method.upper(),
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("latin-1"),
            "query_string": b"",
            "headers": raw_headers,
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
        }

        sent = False
        out_status = 500
        out_headers: list[tuple[str, str]] = []
        out_chunks: list[bytes] = []

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            return {"type": "http.disconnect"}

        async def send(msg):
            nonlocal out_status, out_headers
            if msg["type"] == "http.response.start":
                out_status = msg["status"]
                for hk, hv in msg.get("headers", []):
                    k = hk.decode("latin-1").lower()
                    v = hv.decode("latin-1")
                    out_headers.append((k, v))
                    if k == "set-cookie":
                        sc = SimpleCookie()
                        sc.load(v)
                        for ck, morsel in sc.items():
                            if morsel["max-age"] == "0" or morsel.value == "":
                                self.cookies.pop(ck, None)
                            else:
                                self.cookies[ck] = morsel.value
            elif msg["type"] == "http.response.body":
                out_chunks.append(msg.get("body", b""))

        coro = self.app(scope, receive, send)
        try:
            while True:
                coro.send(None)
        except StopIteration:
            pass

        resp_body = b"".join(out_chunks)
        header_map = {k: v for k, v in out_headers}
        return _ASGIResponse(out_status, header_map, out_headers, resp_body)

    def get(self, path, headers=None):
        return self.request("GET", path, headers=headers)

    def post(self, path, json=None, headers=None):
        return self.request("POST", path, json_body=json, headers=headers)

    def patch(self, path, json=None, headers=None):
        return self.request("PATCH", path, json_body=json, headers=headers)

    def csrf_headers(self):
        tok = self.cookies.get(CSRF_COOKIE_NAME, "")
        return {"X-CSRF-Token": tok} if tok else {}


class _ASGIResponse:
    def __init__(self, status_code: int, headers: dict[str, str], raw_headers: list[tuple[str, str]], body: bytes):
        self.status_code = status_code
        self.headers = headers
        self.raw_headers = raw_headers
        self.body = body
        self.text = body.decode("utf-8", errors="replace")

    def json(self):
        return json.loads(self.text)


class AuthRBACAcceptanceTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp_dir.name, "nexus_rbac_test.db")
        self.app = create_app(self.db_path)

    def tearDown(self):
        self.tmp_dir.cleanup()

    def test_01_auth_pages_clean_no_forbidden_features(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        for fname in ("login.html", "register.html"):
            with open(os.path.join(root, fname), "r", encoding="utf-8") as f:
                content = f.read().lower()
            self.assertNotIn("forgot password", content)
            self.assertNotIn("reset password", content)
            self.assertNotIn("google", content)
            self.assertNotIn("demo account", content)
        with open(os.path.join(root, "register.html"), "r", encoding="utf-8") as f:
            reg_html = f.read().lower()
            self.assertNotIn('name="role"', reg_html)

        c = ASGIClient(self.app)
        self.assertEqual(c.get("/login").status_code, 200)
        self.assertEqual(c.get("/register").status_code, 200)

    def test_02_test_a_owner_bootstrap_login_and_admin_features(self):
        # Bootstrap first owner using CLI env mode (no hardcoded credentials in app code)
        os.environ["NEXUS_OWNER_NAME"] = "Primary Owner"
        os.environ["NEXUS_OWNER_EMAIL"] = "chief.owner@nexusrelief.org"
        os.environ["NEXUS_OWNER_PASSWORD"] = "OwnerStrong#99"
        os.environ["NEXUS_OWNER_CONFIRM"] = "OwnerStrong#99"
        try:
            rc = bootstrap_cli_main(["--db", self.db_path, "--from-env"])
            self.assertEqual(rc, 0)
            # Duplicate owner bootstrap MUST fail
            rc_dup = bootstrap_cli_main(["--db", self.db_path, "--from-env"])
            self.assertEqual(rc_dup, 1)
        finally:
            for k in ("NEXUS_OWNER_NAME", "NEXUS_OWNER_EMAIL", "NEXUS_OWNER_PASSWORD", "NEXUS_OWNER_CONFIRM"):
                os.environ.pop(k, None)

        # Verify Argon2id hash & OWNER role in SQLite
        conn = get_connection(self.db_path)
        try:
            row = conn.execute("SELECT role, password_hash FROM users WHERE email = 'chief.owner@nexusrelief.org'").fetchone()
            self.assertEqual(row["role"], "OWNER")
            self.assertTrue(row["password_hash"].startswith("$argon2"), f"Expected Argon2 hash, got {row['password_hash'][:12]}")
            self.assertNotIn("OwnerStrong#99", row["password_hash"])
        finally:
            conn.close()

        # Login with Owner credentials
        owner_client = ASGIClient(self.app)
        r_login = owner_client.post(
            "/api/auth/login",
            json={"email": "chief.owner@nexusrelief.org", "password": "OwnerStrong#99", "remember_me": True},
        )
        self.assertEqual(r_login.status_code, 200)
        self.assertEqual(r_login.json()["user"]["role"], "OWNER")
        self.assertEqual(r_login.json()["redirect_to"], "/owner/dashboard")
        self.assertIn(SESSION_COOKIE_NAME, owner_client.cookies)
        self.assertIn(CSRF_COOKIE_NAME, owner_client.cookies)

        # Verify HTTP-only cookie flag on Set-Cookie header
        set_cookies = [v for k, v in r_login.raw_headers if k == "set-cookie"]
        session_hdr = [s for s in set_cookies if s.startswith(SESSION_COOKIE_NAME)][0]
        self.assertIn("httponly", session_hdr.lower())

        # Confirm /owner/dashboard loads 200 and / redirects to /owner/dashboard
        self.assertEqual(owner_client.get("/owner/dashboard").status_code, 200)
        r_root = owner_client.get("/")
        self.assertEqual(r_root.status_code, 302)
        self.assertEqual(r_root.headers.get("location"), "/owner/dashboard")

        # Confirm Owner management APIs work
        h = owner_client.csrf_headers()
        r_wh = owner_client.post(
            "/api/owner/incidents/INC-DELHI-01/warehouses",
            json={"name": "Dwarka Hub", "lat": 28.5921, "lng": 77.0460, "elevation": "mid", "water": 150, "medical": 40, "food": 120, "power": 8},
            headers=h,
        )
        self.assertEqual(r_wh.status_code, 201)
        wh_id = r_wh.json()["warehouse"]["id"]

        r_rs = owner_client.post(
            "/api/owner/incidents/INC-DELHI-01/inventory/restock",
            json={"depot_id": wh_id, "water": 50, "medical": 10, "food": 0, "power": 0},
            headers=h,
        )
        self.assertEqual(r_rs.status_code, 200)

        r_hs = owner_client.post(
            "/api/owner/incidents/INC-DELHI-01/hospitals",
            json={"name": "Safdarjung Relief Wing", "lat": 28.5679, "lng": 77.2070, "population": 800, "verification_status": "owner_verified"},
            headers=h,
        )
        self.assertEqual(r_hs.status_code, 201)
        hs_id = r_hs.json()["hospital"]["id"]

        r_veh = owner_client.post(
            "/api/owner/incidents/INC-DELHI-01/vehicles",
            json={"name": "Convoy Echo", "kind": "truck", "capacity": 100, "speed_kmh": 50, "current_node_id": wh_id},
            headers=h,
        )
        self.assertEqual(r_veh.status_code, 201)
        veh_id = r_veh.json()["vehicle"]["id"]

        r_msn = owner_client.post(
            "/api/owner/incidents/INC-DELHI-01/missions/assign",
            json={"vehicle_id": veh_id, "depot_id": wh_id, "shelter_id": hs_id, "supply_type": "water", "quantity": 40},
            headers=h,
        )
        self.assertEqual(r_msn.status_code, 201)
        msn_id = r_msn.json()["mission"]["id"]

        r_cancel = owner_client.post(f"/api/owner/incidents/INC-DELHI-01/missions/{msn_id}/cancel", headers=h)
        self.assertEqual(r_cancel.status_code, 200)
        self.assertEqual(r_cancel.json()["released_qty"], 40)

        r_users = owner_client.get("/api/owner/users")
        self.assertEqual(r_users.status_code, 200)
        self.assertGreaterEqual(len(r_users.json()["users"]), 1)

    def test_03_test_b_and_c_public_user_registration_dashboard_and_rbac_rejection(self):
        # First bootstrap an owner separately
        bootstrap_first_owner(self.db_path, "Main Owner", "owner@org.in", "OwnerPass123", "OwnerPass123")

        user_client = ASGIClient(self.app)

        # Reject public registration if someone tries to pass role="OWNER"
        r_escalate = user_client.post(
            "/api/auth/register",
            json={"full_name": "Attacker", "email": "att@org.in", "password": "UserPass123", "confirm_password": "UserPass123", "role": "OWNER"},
        )
        self.assertEqual(r_escalate.status_code, 422)

        # Reject invalid email & duplicate email
        self.assertEqual(
            user_client.post("/api/auth/register", json={"full_name": "Bad", "email": "not-email", "password": "UserPass123", "confirm_password": "UserPass123"}).status_code,
            422,
        )

        # Successful public registration -> strictly USER
        r_reg = user_client.post(
            "/api/auth/register",
            json={"full_name": "Field Coordinator", "email": "Field.User@Org.in", "password": "UserPass123", "confirm_password": "UserPass123"},
        )
        self.assertEqual(r_reg.status_code, 201)
        self.assertEqual(r_reg.json()["user"]["role"], "USER")
        self.assertEqual(r_reg.json()["redirect_to"], "/user/dashboard")

        # Duplicate registration rejected (409)
        c_dup = ASGIClient(self.app)
        self.assertEqual(
            c_dup.post("/api/auth/register", json={"full_name": "Dup", "email": "field.user@org.in", "password": "UserPass123", "confirm_password": "UserPass123"}).status_code,
            409,
        )

        # Confirm DB role is USER
        conn = get_connection(self.db_path)
        try:
            u_row = conn.execute("SELECT id, role FROM users WHERE email = 'field.user@org.in'").fetchone()
            self.assertEqual(u_row["role"], "USER")
            user_id = u_row["id"]
        finally:
            conn.close()

        # Login with USER credentials -> /user/dashboard
        user_client.post("/api/auth/logout", headers=user_client.csrf_headers())
        # Wrong password rejected (401)
        self.assertEqual(
            user_client.post("/api/auth/login", json={"email": "field.user@org.in", "password": "WrongPassword1"}).status_code,
            401,
        )

        r_login = user_client.post(
            "/api/auth/login",
            json={"email": "field.user@org.in", "password": "UserPass123", "remember_me": False},
        )
        self.assertEqual(r_login.status_code, 200)
        self.assertEqual(r_login.json()["redirect_to"], "/user/dashboard")

        # USER dashboard loads 200 & permitted user endpoints work
        self.assertEqual(user_client.get("/user/dashboard").status_code, 200)
        self.assertEqual(user_client.get("/api/incidents").status_code, 200)
        self.assertEqual(user_client.get("/api/incidents/INC-DELHI-01/state").status_code, 200)
        r_prof = user_client.patch("/api/user/profile", json={"full_name": "Updated Field User"}, headers=user_client.csrf_headers())
        self.assertEqual(r_prof.status_code, 200)
        self.assertEqual(r_prof.json()["user"]["full_name"], "Updated Field User")

        # TEST C: USER attempts to access OWNER dashboard & OWNER APIs -> 403 Forbidden
        self.assertEqual(user_client.get("/owner/dashboard").status_code, 403)
        uh = user_client.csrf_headers()
        self.assertEqual(user_client.get("/api/owner/users").status_code, 403)
        self.assertEqual(user_client.patch(f"/api/owner/users/{user_id}", json={"role": "OWNER"}, headers=uh).status_code, 403)
        self.assertEqual(user_client.post("/api/owner/incidents", json={"title": "Rogue", "scenario_key": "delhi_flood"}, headers=uh).status_code, 403)
        self.assertEqual(user_client.post("/api/owner/incidents/INC-DELHI-01/warehouses", json={"name": "Rogue WH", "lat": 28.6, "lng": 77.2}, headers=uh).status_code, 403)
        self.assertEqual(user_client.post("/api/owner/incidents/INC-DELHI-01/inventory/restock", json={"depot_id": "N1", "water": 10}, headers=uh).status_code, 403)
        self.assertEqual(user_client.post("/api/owner/incidents/INC-DELHI-01/hospitals", json={"name": "Rogue Hosp", "lat": 28.6, "lng": 77.2}, headers=uh).status_code, 403)
        self.assertEqual(user_client.post("/api/owner/incidents/INC-DELHI-01/vehicles", json={"name": "Rogue V", "kind": "truck", "capacity": 50, "speed_kmh": 40, "current_node_id": "N1"}, headers=uh).status_code, 403)

        # CSRF rejection when X-CSRF-Token omitted on mutating call
        self.assertEqual(user_client.patch("/api/user/profile", json={"full_name": "No CSRF"}).status_code, 403)

        # Unauthenticated requests rejected
        anon = ASGIClient(self.app)
        self.assertEqual(anon.get("/owner/dashboard").status_code, 302)
        self.assertEqual(anon.get("/user/dashboard").status_code, 302)
        self.assertEqual(anon.get("/api/auth/me").status_code, 401)
        self.assertEqual(anon.get("/api/owner/users").status_code, 401)

    def test_04_test_d_logout_restart_persistence_and_expiration(self):
        bootstrap_first_owner(self.db_path, "Restart Owner", "restart.owner@org.in", "OwnerPass#77", "OwnerPass#77")
        c = ASGIClient(self.app)
        c.post("/api/auth/login", json={"email": "restart.owner@org.in", "password": "OwnerPass#77", "remember_me": True})
        saved_token = c.cookies[SESSION_COOKIE_NAME]
        saved_csrf = c.cookies[CSRF_COOKIE_NAME]

        # Simulate server restart: new app instance pointing to same SQLite DB
        restarted_app = create_app(self.db_path)
        c2 = ASGIClient(restarted_app)
        c2.cookies[SESSION_COOKIE_NAME] = saved_token
        c2.cookies[CSRF_COOKIE_NAME] = saved_csrf
        r_me = c2.get("/api/auth/me")
        self.assertEqual(r_me.status_code, 200)
        self.assertEqual(r_me.json()["user"]["role"], "OWNER")

        # Logout invalidates session across DB
        r_out = c2.post("/api/auth/logout", headers=c2.csrf_headers())
        self.assertEqual(r_out.status_code, 200)
        self.assertEqual(c2.get("/api/auth/me").status_code, 401)

        # Replaying old token fails
        c3 = ASGIClient(restarted_app)
        c3.cookies[SESSION_COOKIE_NAME] = saved_token
        self.assertEqual(c3.get("/api/auth/me").status_code, 401)
        self.assertEqual(c3.get("/owner/dashboard").status_code, 302)

        # Expired session rejected
        c4 = ASGIClient(restarted_app)
        c4.post("/api/auth/login", json={"email": "restart.owner@org.in", "password": "OwnerPass#77", "remember_me": False})
        tok4 = c4.cookies[SESSION_COOKIE_NAME]
        tok4_hash = hashlib.sha256(tok4.encode("utf-8")).hexdigest()
        past_iso = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
        conn = get_connection(self.db_path)
        try:
            with transaction(conn):
                conn.execute("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", (past_iso, tok4_hash))
        finally:
            conn.close()
        self.assertEqual(c4.get("/api/auth/me").status_code, 401)


if __name__ == "__main__":
    unittest.main()
