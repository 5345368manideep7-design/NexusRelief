"""
NexusRelief FastAPI Application Server
- Separate Protected Dashboards: OWNER (/owner/dashboard) & USER (/user/dashboard)
- Argon2id Password Hashing, HTTP-Only Session Cookies, CSRF Verification & RBAC
- Persistent SQLite Storage (Phase 1 DB preserved & safely migrated)
"""
import hmac
import json
import os
from typing import Literal
import uuid

from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict
import uvicorn

from backend.auth import (
    AuthenticationError,
    AuthorizationError,
    AuthValidationError,
    CSRF_COOKIE_NAME,
    SESSION_COOKIE_NAME,
    authenticate_user,
    create_session,
    get_session_context,
    list_users,
    register_user,
    revoke_session,
    update_own_profile,
    update_user_access,
)
from backend.db import (
    ConflictError,
    DEFAULT_DB_PATH,
    EntityNotFoundError,
    InsufficientStockError,
    append_activity_log,
    assign_vehicle_mission,
    cancel_mission,
    get_connection,
    restock_depot,
    transaction,
    utc_now_iso,
)
from backend.seed import ROAD_TORTUOSITY, SCENARIOS, SUPPLY_TYPES, ensure_default_incidents, haversine_km, seed_incident
from backend.maps_service import (
    MapsIntegrationError,
    compute_google_route,
    geocode_address,
    get_maps_public_config,
    reverse_geocode,
    search_hospitals_places,
)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ALLOWED_JS_FILES = {"data.js", "routing.js", "agents.js", "simulation.js", "ui.js", "auth.js", "owner.js", "user.js", "maps_ui.js"}


class RegisterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    full_name: str
    email: str
    password: str
    confirm_password: str
    remember_me: bool = False


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str
    password: str
    remember_me: bool = False


class ProfileUpdateRequest(BaseModel):
    full_name: str


class CreateIncidentRequest(BaseModel):
    title: str
    scenario_key: str = "delhi_flood"
    severity: Literal["LOW", "MODERATE", "HIGH", "CRITICAL"] = "HIGH"


class UpdateIncidentRequest(BaseModel):
    title: str | None = None
    severity: Literal["LOW", "MODERATE", "HIGH", "CRITICAL"] | None = None
    status: Literal["ACTIVE", "PAUSED", "RESOLVED", "ARCHIVED"] | None = None


class CreateWarehouseRequest(BaseModel):
    name: str
    lat: float
    lng: float
    elevation: Literal["low", "mid", "high"] = "mid"
    water: int = 200
    medical: int = 50
    food: int = 200
    power: int = 10


class UpdateLocationRequest(BaseModel):
    name: str | None = None
    lat: float | None = None
    lng: float | None = None
    elevation: Literal["low", "mid", "high"] | None = None
    population: int | None = None
    critical_tag: str | None = None
    is_active: bool | None = None
    verification_status: Literal["imported", "owner_verified", "unverified"] | None = None


class RestockRequest(BaseModel):
    depot_id: str
    water: int = 0
    medical: int = 0
    food: int = 0
    power: int = 0


class CreateHospitalRequest(BaseModel):
    name: str
    lat: float
    lng: float
    elevation: Literal["low", "mid", "high"] = "mid"
    population: int = 0
    critical_tag: str = ""
    verification_status: Literal["imported", "owner_verified", "unverified"] = "owner_verified"


class CreateVehicleRequest(BaseModel):
    name: str
    kind: Literal["truck", "amphibious", "drone"]
    capacity: int
    speed_kmh: float
    current_node_id: str


class UpdateVehicleRequest(BaseModel):
    name: str | None = None
    capacity: int | None = None
    speed_kmh: float | None = None
    status: Literal["IDLE", "TO_DEPOT", "DELIVERING", "REROUTING"] | None = None


class AssignMissionRequest(BaseModel):
    vehicle_id: str
    depot_id: str
    shelter_id: str
    supply_type: Literal["water", "medical", "food", "power"]
    quantity: int


class UpdateUserAccessRequest(BaseModel):
    role: Literal["OWNER", "USER"] | None = None
    is_active: bool | None = None


class PlacesSearchRequest(BaseModel):
    lat: float
    lng: float
    radius_m: int = 6000
    query: str = "hospital"


class GeocodeRequest(BaseModel):
    address: str


class ReverseGeocodeRequest(BaseModel):
    lat: float
    lng: float


class RouteCalcRequest(BaseModel):
    origin_lat: float
    origin_lng: float
    dest_lat: float
    dest_lng: float
    travel_mode: Literal["DRIVE", "TWO_WHEELER", "WALK"] = "DRIVE"
    allow_fallback: bool = True


class ImportHospitalRequest(BaseModel):
    name: str
    lat: float
    lng: float
    address: str = ""
    phone: str = "Unavailable"
    place_id: str = ""


def _read_asset_bytes(rel_path: str) -> bytes:
    with open(os.path.join(BASE_DIR, rel_path), "rb") as f:
        return f.read()


def _set_auth_cookies(
    response: Response,
    request: Request,
    session_token: str,
    csrf_token: str,
    max_age: int | None,
) -> None:
    is_https = request.url.scheme == "https"
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=session_token,
        max_age=max_age,
        httponly=True,
        samesite="lax",
        secure=is_https,
        path="/",
    )
    response.set_cookie(
        key=CSRF_COOKIE_NAME,
        value=csrf_token,
        max_age=max_age,
        httponly=False,
        samesite="lax",
        secure=is_https,
        path="/",
    )


def _dashboard_url_for_role(role: str) -> str:
    return "/owner/dashboard" if role == "OWNER" else "/user/dashboard"


def create_app(db_path: str = DEFAULT_DB_PATH) -> FastAPI:
    ensure_default_incidents(db_path)

    app = FastAPI(title="NexusRelief Emergency Coordination Platform", version="2.1.0")
    app.state.db_path = db_path

    def get_optional_context(request: Request) -> tuple[dict, str] | None:
        token = request.cookies.get(SESSION_COOKIE_NAME)
        return get_session_context(app.state.db_path, token)

    async def require_user(request: Request) -> dict:
        ctx = get_optional_context(request)
        if ctx is None:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required.")
        user, expected_csrf = ctx
        if request.method in ("POST", "PUT", "PATCH", "DELETE"):
            header_csrf = request.headers.get("x-csrf-token", "")
            if not expected_csrf or not hmac.compare_digest(header_csrf, expected_csrf):
                raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid or missing CSRF token.")
        return user

    async def require_owner(user: dict = Depends(require_user)) -> dict:
        if user["role"] != "OWNER":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="OWNER administrative permissions required.")
        return user

    def _assert_incident_read(conn, incident_id: str, user: dict):
        inc = conn.execute("SELECT * FROM incidents WHERE id = ?", (incident_id,)).fetchone()
        if inc is None:
            raise HTTPException(status_code=404, detail="Incident not found.")
        if user["role"] != "OWNER" and inc["owner_user_id"] is not None and inc["owner_user_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Access denied for this incident.")
        return inc

    # ---------- Public Health ----------
    @app.get("/api/health")
    async def api_health():
        return {"status": "ok", "database": "sqlite", "auth": "argon2id_session"}

    # ---------- Authentication Endpoints ----------
    @app.post("/api/auth/register", status_code=status.HTTP_201_CREATED)
    async def api_register(payload: RegisterRequest, request: Request, response: Response):
        try:
            user = register_user(
                app.state.db_path,
                full_name=payload.full_name,
                email=payload.email,
                password=payload.password,
                confirm_password=payload.confirm_password,
            )
        except AuthValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except ConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

        token, csrf_token, max_age = create_session(app.state.db_path, user["id"], remember_me=payload.remember_me)
        _set_auth_cookies(response, request, token, csrf_token, max_age)
        return {"user": user, "redirect_to": _dashboard_url_for_role(user["role"])}

    @app.post("/api/auth/login")
    async def api_login(payload: LoginRequest, request: Request, response: Response):
        try:
            user = authenticate_user(app.state.db_path, email=payload.email, password=payload.password)
        except AuthValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except AuthenticationError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc

        token, csrf_token, max_age = create_session(app.state.db_path, user["id"], remember_me=payload.remember_me)
        _set_auth_cookies(response, request, token, csrf_token, max_age)
        return {"user": user, "redirect_to": _dashboard_url_for_role(user["role"])}

    @app.post("/api/auth/logout")
    async def api_logout(request: Request, response: Response):
        ctx = get_optional_context(request)
        if ctx is not None:
            _user, expected_csrf = ctx
            header_csrf = request.headers.get("x-csrf-token", "")
            if expected_csrf and not hmac.compare_digest(header_csrf, expected_csrf):
                raise HTTPException(status_code=403, detail="Invalid or missing CSRF token.")
        revoke_session(app.state.db_path, request.cookies.get(SESSION_COOKIE_NAME))
        response.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
        response.delete_cookie(key=CSRF_COOKIE_NAME, path="/")
        return {"ok": True, "redirect_to": "/login"}

    @app.get("/api/auth/me")
    async def api_me(user: dict = Depends(require_user)):
        return {"user": user}

    # ---------- Permitted User Endpoints (USER + OWNER) ----------
    @app.patch("/api/user/profile")
    async def api_update_profile(payload: ProfileUpdateRequest, user: dict = Depends(require_user)):
        try:
            updated = update_own_profile(app.state.db_path, user["id"], payload.full_name)
            return {"user": updated}
        except AuthValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/incidents")
    async def list_incidents(user: dict = Depends(require_user)):
        conn = get_connection(app.state.db_path)
        try:
            if user["role"] == "OWNER":
                rows = conn.execute("SELECT * FROM incidents ORDER BY created_at ASC").fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM incidents WHERE owner_user_id IS NULL OR owner_user_id = ? ORDER BY created_at ASC",
                    (user["id"],),
                ).fetchall()
            return {"incidents": [dict(r) for r in rows]}
        finally:
            conn.close()

    @app.get("/api/incidents/{incident_id}/state")
    async def get_incident_state(incident_id: str, user: dict = Depends(require_user)):
        conn = get_connection(app.state.db_path)
        try:
            inc = _assert_incident_read(conn, incident_id, user)
            locations = [dict(r) for r in conn.execute("SELECT * FROM locations WHERE incident_id = ? ORDER BY id", (incident_id,)).fetchall()]
            roads = [dict(r) for r in conn.execute("SELECT * FROM road_segments WHERE incident_id = ? ORDER BY id", (incident_id,)).fetchall()]
            inventory = [dict(r) for r in conn.execute("SELECT * FROM depot_inventory WHERE incident_id = ? ORDER BY depot_id, supply_type", (incident_id,)).fetchall()]
            demands = [dict(r) for r in conn.execute("SELECT * FROM shelter_demands WHERE incident_id = ? ORDER BY shelter_id, supply_type", (incident_id,)).fetchall()]
            vehicles = [dict(r) for r in conn.execute("SELECT * FROM vehicles WHERE incident_id = ? ORDER BY id", (incident_id,)).fetchall()]
            missions = [dict(r) for r in conn.execute("SELECT * FROM missions WHERE incident_id = ? ORDER BY created_at DESC LIMIT 30", (incident_id,)).fetchall()]
            hazards = [dict(r) for r in conn.execute("SELECT * FROM hazard_zones WHERE incident_id = ? ORDER BY id", (incident_id,)).fetchall()]
            logs = [dict(r) for r in conn.execute("SELECT * FROM activity_logs WHERE incident_id = ? ORDER BY id DESC LIMIT 60", (incident_id,)).fetchall()]
            return {
                "incident": dict(inc),
                "locations": locations,
                "roads": roads,
                "inventory": inventory,
                "demands": demands,
                "vehicles": vehicles,
                "missions": missions,
                "hazards": hazards,
                "logs": logs,
            }
        finally:
            conn.close()

    # ---------- OWNER-Only Administrative Endpoints ----------
    @app.get("/api/owner/users")
    async def owner_list_users(_owner: dict = Depends(require_owner)):
        return {"users": list_users(app.state.db_path)}

    @app.patch("/api/owner/users/{target_user_id}")
    async def owner_update_user(target_user_id: str, payload: UpdateUserAccessRequest, owner: dict = Depends(require_owner)):
        try:
            updated = update_user_access(
                app.state.db_path,
                actor_user_id=owner["id"],
                target_user_id=target_user_id,
                role=payload.role,
                is_active=payload.is_active,
            )
            return {"user": updated}
        except AuthValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except AuthorizationError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except EntityNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @app.post("/api/owner/incidents", status_code=status.HTTP_201_CREATED)
    async def owner_create_incident(payload: CreateIncidentRequest, owner: dict = Depends(require_owner)):
        title = (payload.title or "").strip()
        if len(title) < 3 or len(title) > 120:
            raise HTTPException(status_code=422, detail="Incident title must be 3-120 characters.")
        if payload.scenario_key not in SCENARIOS:
            raise HTTPException(status_code=422, detail="Unknown scenario_key.")

        new_id = f"INC-{uuid.uuid4().hex[:8].upper()}"
        seed_incident(app.state.db_path, scenario_key=payload.scenario_key, incident_id=new_id, overwrite=True)
        conn = get_connection(app.state.db_path)
        try:
            with transaction(conn):
                conn.execute(
                    "UPDATE incidents SET title = ?, severity = ?, owner_user_id = ?, updated_at = ? WHERE id = ?",
                    (title, payload.severity, owner["id"], utc_now_iso(), new_id),
                )
                append_activity_log(conn, new_id, "OwnerAdmin", "System", "SYSTEM", f"Owner {owner['email']} created incident '{title}'.")
            row = conn.execute("SELECT * FROM incidents WHERE id = ?", (new_id,)).fetchone()
            return {"incident": dict(row)}
        finally:
            conn.close()

    @app.patch("/api/owner/incidents/{incident_id}")
    async def owner_update_incident(incident_id: str, payload: UpdateIncidentRequest, owner: dict = Depends(require_owner)):
        conn = get_connection(app.state.db_path)
        try:
            inc = conn.execute("SELECT * FROM incidents WHERE id = ?", (incident_id,)).fetchone()
            if inc is None:
                raise HTTPException(status_code=404, detail="Incident not found.")
            new_title = (payload.title or inc["title"]).strip()
            new_sev = payload.severity or inc["severity"]
            new_status = payload.status or inc["status"]
            with transaction(conn):
                conn.execute(
                    "UPDATE incidents SET title = ?, severity = ?, status = ?, updated_at = ? WHERE id = ?",
                    (new_title, new_sev, new_status, utc_now_iso(), incident_id),
                )
                append_activity_log(
                    conn, incident_id, "OwnerAdmin", "System", "SYSTEM",
                    f"Owner updated incident: status={new_status}, severity={new_sev}.",
                )
            row = conn.execute("SELECT * FROM incidents WHERE id = ?", (incident_id,)).fetchone()
            return {"incident": dict(row)}
        finally:
            conn.close()

    @app.post("/api/owner/incidents/{incident_id}/warehouses", status_code=status.HTTP_201_CREATED)
    async def owner_create_warehouse(incident_id: str, payload: CreateWarehouseRequest, owner: dict = Depends(require_owner)):
        name = payload.name.strip()
        if len(name) < 2 or not (-90 <= payload.lat <= 90) or not (-180 <= payload.lng <= 180):
            raise HTTPException(status_code=422, detail="Invalid warehouse name or coordinates.")
        loc_id = f"WH-{uuid.uuid4().hex[:6].upper()}"
        now = utc_now_iso()
        conn = get_connection(app.state.db_path)
        try:
            if conn.execute("SELECT id FROM incidents WHERE id = ?", (incident_id,)).fetchone() is None:
                raise HTTPException(status_code=404, detail="Incident not found.")
            with transaction(conn):
                conn.execute(
                    """
                    INSERT INTO locations (id, incident_id, name, kind, lat, lng, geom_wkt, elevation, population, critical_tag, is_bridge, is_active, verification_status, coord_source, occupancy_source)
                    VALUES (?, ?, ?, 'depot', ?, ?, ?, ?, 0, 'Owner Warehouse', 0, 1, 'owner_verified', 'owner_manual_entry', 'owner_managed')
                    """,
                    (loc_id, incident_id, name, payload.lat, payload.lng, f"POINT({payload.lng:.6f} {payload.lat:.6f})", payload.elevation),
                )
                stocks = {"water": payload.water, "medical": payload.medical, "food": payload.food, "power": payload.power}
                for st in SUPPLY_TYPES:
                    if stocks[st] < 0:
                        raise HTTPException(status_code=422, detail="Inventory cannot be negative.")
                    conn.execute(
                        "INSERT INTO depot_inventory (depot_id, incident_id, supply_type, available_qty, reserved_qty, updated_at) VALUES (?, ?, ?, ?, 0, ?)",
                        (loc_id, incident_id, st, stocks[st], now),
                    )
                append_activity_log(conn, incident_id, "OwnerAdmin", "InventoryScout", "INVENTORY", f"Owner {owner['email']} added warehouse {name} ({loc_id}).")
            row = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ?", (incident_id, loc_id)).fetchone()
            return {"warehouse": dict(row)}
        finally:
            conn.close()

    @app.patch("/api/owner/incidents/{incident_id}/locations/{loc_id}")
    async def owner_update_location(incident_id: str, loc_id: str, payload: UpdateLocationRequest, owner: dict = Depends(require_owner)):
        conn = get_connection(app.state.db_path)
        try:
            loc = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ?", (incident_id, loc_id)).fetchone()
            if loc is None:
                raise HTTPException(status_code=404, detail="Location not found.")
            new_name = (payload.name if payload.name is not None else loc["name"]).strip()
            new_lat = payload.lat if payload.lat is not None else loc["lat"]
            new_lng = payload.lng if payload.lng is not None else loc["lng"]
            new_elev = payload.elevation if payload.elevation is not None else loc["elevation"]
            new_pop = payload.population if payload.population is not None else loc["population"]
            new_tag = payload.critical_tag if payload.critical_tag is not None else loc["critical_tag"]
            new_active = (1 if payload.is_active else 0) if payload.is_active is not None else loc["is_active"]
            new_ver = payload.verification_status if payload.verification_status is not None else loc["verification_status"]

            if not (-90 <= new_lat <= 90) or not (-180 <= new_lng <= 180) or new_pop < 0 or len(new_name) < 2:
                raise HTTPException(status_code=422, detail="Invalid location parameters.")

            with transaction(conn):
                conn.execute(
                    """
                    UPDATE locations
                    SET name = ?, lat = ?, lng = ?, geom_wkt = ?, elevation = ?, population = ?,
                        critical_tag = ?, is_active = ?, verification_status = ?
                    WHERE incident_id = ? AND id = ?
                    """,
                    (new_name, new_lat, new_lng, f"POINT({new_lng:.6f} {new_lat:.6f})", new_elev, new_pop, new_tag, new_active, new_ver, incident_id, loc_id),
                )
                append_activity_log(conn, incident_id, "OwnerAdmin", "System", "SYSTEM", f"Owner updated location {new_name} ({loc_id}): active={bool(new_active)}, status={new_ver}.")
            updated = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ?", (incident_id, loc_id)).fetchone()
            return {"location": dict(updated)}
        finally:
            conn.close()

    @app.post("/api/owner/incidents/{incident_id}/hospitals", status_code=status.HTTP_201_CREATED)
    async def owner_create_hospital(incident_id: str, payload: CreateHospitalRequest, owner: dict = Depends(require_owner)):
        name = payload.name.strip()
        if len(name) < 2 or not (-90 <= payload.lat <= 90) or not (-180 <= payload.lng <= 180) or payload.population < 0:
            raise HTTPException(status_code=422, detail="Invalid hospital/shelter parameters.")
        loc_id = f"HS-{uuid.uuid4().hex[:6].upper()}"
        conn = get_connection(app.state.db_path)
        try:
            if conn.execute("SELECT id FROM incidents WHERE id = ?", (incident_id,)).fetchone() is None:
                raise HTTPException(status_code=404, detail="Incident not found.")
            with transaction(conn):
                conn.execute(
                    """
                    INSERT INTO locations (id, incident_id, name, kind, lat, lng, geom_wkt, elevation, population, critical_tag, is_bridge, is_active, verification_status, coord_source, occupancy_source)
                    VALUES (?, ?, ?, 'shelter', ?, ?, ?, ?, ?, ?, 0, 1, ?, 'owner_manual_entry', 'unavailable')
                    """,
                    (loc_id, incident_id, name, payload.lat, payload.lng, f"POINT({payload.lng:.6f} {payload.lat:.6f})", payload.elevation, payload.population, payload.critical_tag, payload.verification_status),
                )
                for st in SUPPLY_TYPES:
                    conn.execute(
                        "INSERT INTO shelter_demands (shelter_id, incident_id, supply_type, needed_qty, fulfilled_qty, priority_boost, demand_source) VALUES (?, ?, ?, 0, 0, 0, 'owner_entry')",
                        (loc_id, incident_id, st),
                    )
                append_activity_log(conn, incident_id, "OwnerAdmin", "DemandTriage", "TRIAGE", f"Owner {owner['email']} added hospital/shelter {name} ({loc_id}).")
            row = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ?", (incident_id, loc_id)).fetchone()
            return {"hospital": dict(row)}
        finally:
            conn.close()

    @app.post("/api/owner/incidents/{incident_id}/inventory/restock")
    async def owner_restock(incident_id: str, payload: RestockRequest, owner: dict = Depends(require_owner)):
        conn = get_connection(app.state.db_path)
        try:
            with transaction(conn):
                restock_depot(
                    conn,
                    incident_id,
                    payload.depot_id,
                    {"water": payload.water, "medical": payload.medical, "food": payload.food, "power": payload.power},
                )
                append_activity_log(
                    conn, incident_id, "OwnerAdmin", "InventoryScout", "INVENTORY",
                    f"Owner {owner['email']} restocked depot {payload.depot_id} (+{payload.water} water, +{payload.medical} medical, +{payload.food} food, +{payload.power} power).",
                )
            rows = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM depot_inventory WHERE incident_id = ? AND depot_id = ?", (incident_id, payload.depot_id)
                ).fetchall()
            ]
            return {"inventory": rows}
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except EntityNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        finally:
            conn.close()

    @app.post("/api/owner/incidents/{incident_id}/vehicles", status_code=status.HTTP_201_CREATED)
    async def owner_create_vehicle(incident_id: str, payload: CreateVehicleRequest, owner: dict = Depends(require_owner)):
        name = payload.name.strip()
        if len(name) < 2 or payload.capacity <= 0 or payload.speed_kmh <= 0:
            raise HTTPException(status_code=422, detail="Invalid vehicle parameters.")
        veh_id = f"VEH-{uuid.uuid4().hex[:5].upper()}"
        conn = get_connection(app.state.db_path)
        try:
            node = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ?", (incident_id, payload.current_node_id)).fetchone()
            if node is None:
                raise HTTPException(status_code=404, detail="Stationed location not found.")
            with transaction(conn):
                conn.execute(
                    """
                    INSERT INTO vehicles (id, incident_id, name, kind, capacity, speed_kmh, current_node_id, lat, lng, status, telemetry_source)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'IDLE', 'simulated')
                    """,
                    (veh_id, incident_id, name, payload.kind, payload.capacity, payload.speed_kmh, node["id"], node["lat"], node["lng"]),
                )
                append_activity_log(conn, incident_id, "OwnerAdmin", "FleetCoordinator", "DISPATCH", f"Owner {owner['email']} registered vehicle {veh_id} ({name}).")
            row = conn.execute("SELECT * FROM vehicles WHERE incident_id = ? AND id = ?", (incident_id, veh_id)).fetchone()
            return {"vehicle": dict(row)}
        finally:
            conn.close()

    @app.patch("/api/owner/incidents/{incident_id}/vehicles/{vehicle_id}")
    async def owner_update_vehicle(incident_id: str, vehicle_id: str, payload: UpdateVehicleRequest, owner: dict = Depends(require_owner)):
        conn = get_connection(app.state.db_path)
        try:
            v = conn.execute("SELECT * FROM vehicles WHERE incident_id = ? AND id = ?", (incident_id, vehicle_id)).fetchone()
            if v is None:
                raise HTTPException(status_code=404, detail="Vehicle not found.")
            new_name = (payload.name if payload.name is not None else v["name"]).strip()
            new_cap = payload.capacity if payload.capacity is not None else v["capacity"]
            new_spd = payload.speed_kmh if payload.speed_kmh is not None else v["speed_kmh"]
            new_status = payload.status if payload.status is not None else v["status"]
            if len(new_name) < 2 or new_cap <= 0 or new_spd <= 0:
                raise HTTPException(status_code=422, detail="Invalid vehicle update.")
            with transaction(conn):
                conn.execute(
                    "UPDATE vehicles SET name = ?, capacity = ?, speed_kmh = ?, status = ? WHERE incident_id = ? AND id = ?",
                    (new_name, new_cap, new_spd, new_status, incident_id, vehicle_id),
                )
                append_activity_log(conn, incident_id, "OwnerAdmin", "FleetCoordinator", "SYSTEM", f"Owner updated vehicle {vehicle_id}: status={new_status}.")
            updated = conn.execute("SELECT * FROM vehicles WHERE incident_id = ? AND id = ?", (incident_id, vehicle_id)).fetchone()
            return {"vehicle": dict(updated)}
        finally:
            conn.close()

    @app.post("/api/owner/incidents/{incident_id}/missions/assign", status_code=status.HTTP_201_CREATED)
    async def owner_assign_mission(incident_id: str, payload: AssignMissionRequest, owner: dict = Depends(require_owner)):
        conn = get_connection(app.state.db_path)
        try:
            depot = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ? AND kind = 'depot'", (incident_id, payload.depot_id)).fetchone()
            shelter = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ? AND kind = 'shelter'", (incident_id, payload.shelter_id)).fetchone()
            veh = conn.execute("SELECT * FROM vehicles WHERE incident_id = ? AND id = ?", (incident_id, payload.vehicle_id)).fetchone()
            if not depot or not shelter or not veh:
                raise HTTPException(status_code=404, detail="Vehicle, depot, or shelter not found.")

            dist_km = round(max(0.8, haversine_km(depot["lat"], depot["lng"], shelter["lat"], shelter["lng"]) * ROAD_TORTUOSITY), 2)
            eta = max(3, round((dist_km / veh["speed_kmh"]) * 60))
            with transaction(conn):
                msn_id = assign_vehicle_mission(
                    conn,
                    incident_id=incident_id,
                    vehicle_id=payload.vehicle_id,
                    depot_id=payload.depot_id,
                    shelter_id=payload.shelter_id,
                    supply_type=payload.supply_type,
                    quantity=payload.quantity,
                    route_nodes=[payload.depot_id, payload.shelter_id],
                    route_edges=[],
                    route_coords=[[depot["lng"], depot["lat"]], [shelter["lng"], shelter["lat"]]],
                    distance_km=dist_km,
                    eta_minutes=eta,
                    safety_score=85,
                    routing_source="owner_direct_dispatch",
                    reason=f"Owner {owner['email']} manual dispatch",
                )
                append_activity_log(conn, incident_id, "OwnerAdmin", payload.vehicle_id, "DISPATCH", f"Owner assigned {payload.vehicle_id} ({payload.quantity} {payload.supply_type}) to {shelter['name']}.")
            msn = conn.execute("SELECT * FROM missions WHERE id = ?", (msn_id,)).fetchone()
            return {"mission": dict(msn)}
        except InsufficientStockError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        finally:
            conn.close()

    @app.post("/api/owner/incidents/{incident_id}/missions/{mission_id}/cancel")
    async def owner_cancel_mission(incident_id: str, mission_id: str, _owner: dict = Depends(require_owner)):
        conn = get_connection(app.state.db_path)
        try:
            with transaction(conn):
                res = cancel_mission(conn, incident_id, mission_id)
            return res
        except EntityNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            conn.close()

    # ---------- Google Maps & Geographic Endpoints (Authenticated) ----------
    @app.get("/api/maps/config")
    async def api_maps_config(_user: dict = Depends(require_user)):
        return get_maps_public_config()

    @app.post("/api/maps/places/hospitals")
    async def api_places_hospitals(payload: PlacesSearchRequest, _user: dict = Depends(require_user)):
        if not (-90 <= payload.lat <= 90) or not (-180 <= payload.lng <= 180):
            raise HTTPException(status_code=422, detail="Invalid coordinates.")
        try:
            return search_hospitals_places(payload.lat, payload.lng, payload.radius_m, payload.query)
        except MapsIntegrationError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/maps/geocode")
    async def api_geocode(payload: GeocodeRequest, _user: dict = Depends(require_user)):
        try:
            return geocode_address(payload.address)
        except MapsIntegrationError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/maps/reverse-geocode")
    async def api_reverse_geocode(payload: ReverseGeocodeRequest, _user: dict = Depends(require_user)):
        try:
            return reverse_geocode(payload.lat, payload.lng)
        except MapsIntegrationError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/maps/route")
    async def api_compute_route(payload: RouteCalcRequest, _user: dict = Depends(require_user)):
        if (
            not (-90 <= payload.origin_lat <= 90)
            or not (-180 <= payload.origin_lng <= 180)
            or not (-90 <= payload.dest_lat <= 90)
            or not (-180 <= payload.dest_lng <= 180)
        ):
            raise HTTPException(status_code=422, detail="Invalid origin or destination coordinates.")
        try:
            return compute_google_route(
                payload.origin_lat,
                payload.origin_lng,
                payload.dest_lat,
                payload.dest_lng,
                travel_mode=payload.travel_mode,
                allow_fallback=payload.allow_fallback,
            )
        except MapsIntegrationError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/owner/incidents/{incident_id}/hospitals/import", status_code=status.HTTP_201_CREATED)
    async def owner_import_hospital(incident_id: str, payload: ImportHospitalRequest, owner: dict = Depends(require_owner)):
        name = payload.name.strip()
        if len(name) < 2 or not (-90 <= payload.lat <= 90) or not (-180 <= payload.lng <= 180):
            raise HTTPException(status_code=422, detail="Invalid hospital coordinates or name.")
        loc_id = f"PL-{uuid.uuid4().hex[:6].upper()}"
        tag = f"Places import · {payload.address[:60]}" if payload.address else "Places import"
        conn = get_connection(app.state.db_path)
        try:
            if conn.execute("SELECT id FROM incidents WHERE id = ?", (incident_id,)).fetchone() is None:
                raise HTTPException(status_code=404, detail="Incident not found.")
            with transaction(conn):
                conn.execute(
                    """
                    INSERT INTO locations (id, incident_id, name, kind, lat, lng, geom_wkt, elevation, population, critical_tag, is_bridge, is_active, verification_status, coord_source, occupancy_source)
                    VALUES (?, ?, ?, 'shelter', ?, ?, ?, 'mid', 0, ?, 0, 1, 'imported', 'google_places_api', 'unavailable')
                    """,
                    (loc_id, incident_id, name, payload.lat, payload.lng, f"POINT({payload.lng:.6f} {payload.lat:.6f})", tag),
                )
                for st in SUPPLY_TYPES:
                    conn.execute(
                        "INSERT INTO shelter_demands (shelter_id, incident_id, supply_type, needed_qty, fulfilled_qty, priority_boost, demand_source) VALUES (?, ?, ?, 0, 0, 0, 'unavailable')",
                        (loc_id, incident_id, st),
                    )
                append_activity_log(conn, incident_id, "OwnerAdmin", "DemandTriage", "TRIAGE", f"Owner {owner['email']} imported hospital '{name}' from Places API (status: imported/unverified).")
            row = conn.execute("SELECT * FROM locations WHERE incident_id = ? AND id = ?", (incident_id, loc_id)).fetchone()
            return {"hospital": dict(row)}
        finally:
            conn.close()

    # ---------- Protected Page Routes ----------
    @app.get("/login")
    @app.get("/login.html")
    async def serve_login(request: Request):
        ctx = get_optional_context(request)
        if ctx is not None:
            return RedirectResponse(url=_dashboard_url_for_role(ctx[0]["role"]), status_code=302)
        return HTMLResponse(_read_asset_bytes("login.html"), headers={"Cache-Control": "no-store"})

    @app.get("/register")
    @app.get("/register.html")
    async def serve_register(request: Request):
        ctx = get_optional_context(request)
        if ctx is not None:
            return RedirectResponse(url=_dashboard_url_for_role(ctx[0]["role"]), status_code=302)
        return HTMLResponse(_read_asset_bytes("register.html"), headers={"Cache-Control": "no-store"})

    @app.get("/")
    @app.get("/index.html")
    async def serve_root(request: Request):
        ctx = get_optional_context(request)
        if ctx is None:
            return RedirectResponse(url="/login", status_code=302)
        return RedirectResponse(url=_dashboard_url_for_role(ctx[0]["role"]), status_code=302)

    @app.get("/owner/dashboard")
    async def serve_owner_dashboard(request: Request):
        ctx = get_optional_context(request)
        if ctx is None:
            return RedirectResponse(url="/login", status_code=302)
        user, _csrf = ctx
        if user["role"] != "OWNER":
            return HTMLResponse(
                """<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>403 Forbidden — NexusRelief</title>
                <link rel="stylesheet" href="/auth.css"></head><body><main class="auth-shell"><section class="auth-card" style="max-width:520px;grid-template-columns:1fr">
                <div class="auth-form-pane"><h1 class="auth-heading">403 · Owner Access Required</h1>
                <p class="auth-subtitle">Your account has role <strong>USER</strong> and cannot open the administrative Owner Dashboard.</p>
                <a class="submit-btn" style="display:grid;place-items:center;text-decoration:none" href="/user/dashboard">Return to User Dashboard</a>
                </div></section></main></body></html>""",
                status_code=403,
                headers={"Cache-Control": "no-store"},
            )
        return HTMLResponse(_read_asset_bytes("owner_dashboard.html"), headers={"Cache-Control": "no-store"})

    @app.get("/user/dashboard")
    async def serve_user_dashboard(request: Request):
        ctx = get_optional_context(request)
        if ctx is None:
            return RedirectResponse(url="/login", status_code=302)
        return HTMLResponse(_read_asset_bytes("user_dashboard.html"), headers={"Cache-Control": "no-store"})

    # ---------- Static Assets ----------
    @app.get("/styles.css")
    async def serve_styles():
        return Response(_read_asset_bytes("styles.css"), media_type="text/css")

    @app.get("/auth.css")
    async def serve_auth_css():
        return Response(_read_asset_bytes("auth.css"), media_type="text/css")

    @app.get("/js/{filename}")
    async def serve_js(filename: str):
        if filename not in ALLOWED_JS_FILES:
            raise HTTPException(status_code=404, detail="Not found.")
        return Response(_read_asset_bytes(os.path.join("js", filename)), media_type="application/javascript")

    return app


app = create_app()

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8080, log_level="info")
