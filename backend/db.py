"""
SQLite Database Layer for NexusRelief (PostgreSQL/PostGIS-compatible relational schema).
Uses explicit BEGIN IMMEDIATE transactions and strict CHECK / UNIQUE constraints
to prevent stock over-allocation and vehicle double-booking.
"""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
import sqlite3
import uuid

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_DB_PATH = (
    "/tmp/nexusrelief.db"
    if os.environ.get("VERCEL")
    else os.path.join(BASE_DIR, "data", "nexusrelief.db")
)


class NexusError(Exception):
    """Base domain error for NexusRelief backend."""


class EntityNotFoundError(NexusError):
    """Raised when a requested incident, depot, vehicle, or mission does not exist."""


class InsufficientStockError(NexusError):
    """Raised when depot available stock is insufficient for reservation."""


class ConflictError(NexusError):
    """Raised when a state transition or concurrent allocation violates invariants."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def get_connection(db_path: str = DEFAULT_DB_PATH) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=10.0, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    return conn


@contextmanager
def transaction(conn: sqlite3.Connection):
    """Explicit BEGIN IMMEDIATE transaction for atomic multi-step mutations."""
    conn.execute("BEGIN IMMEDIATE;")
    try:
        yield conn
        conn.execute("COMMIT;")
    except Exception:
        conn.execute("ROLLBACK;")
        raise


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS incidents (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    scenario_key TEXT NOT NULL,
    region_label TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PAUSED', 'RESOLVED', 'ARCHIVED')),
    severity TEXT NOT NULL CHECK (severity IN ('LOW', 'MODERATE', 'HIGH', 'CRITICAL')),
    center_lat REAL NOT NULL,
    center_lng REAL NOT NULL,
    sim_minutes REAL NOT NULL DEFAULT 480.0,
    tick INTEGER NOT NULL DEFAULT 0,
    is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
    owner_user_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    full_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('OWNER', 'USER')),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    csrf_token TEXT NOT NULL DEFAULT '',
    remember_me INTEGER NOT NULL DEFAULT 0 CHECK (remember_me IN (0, 1)),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS locations (
    id TEXT NOT NULL,
    incident_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('depot', 'shelter', 'junction')),
    lat REAL NOT NULL CHECK (lat BETWEEN -90.0 AND 90.0),
    lng REAL NOT NULL CHECK (lng BETWEEN -180.0 AND 180.0),
    geom_wkt TEXT NOT NULL,
    elevation TEXT NOT NULL CHECK (elevation IN ('low', 'mid', 'high')),
    population INTEGER NOT NULL DEFAULT 0 CHECK (population >= 0),
    critical_tag TEXT NOT NULL DEFAULT '',
    is_bridge INTEGER NOT NULL DEFAULT 0 CHECK (is_bridge IN (0, 1)),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('imported', 'owner_verified', 'unverified')),
    coord_source TEXT NOT NULL,
    occupancy_source TEXT NOT NULL DEFAULT 'simulated',
    PRIMARY KEY (incident_id, id),
    FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS road_segments (
    id TEXT NOT NULL,
    incident_id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    distance_km REAL NOT NULL CHECK (distance_km > 0.0),
    base_speed_kmh REAL NOT NULL CHECK (base_speed_kmh > 0.0),
    elevation TEXT NOT NULL CHECK (elevation IN ('low', 'mid', 'high')),
    has_bridge INTEGER NOT NULL DEFAULT 0 CHECK (has_bridge IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'clear' CHECK (status IN ('clear', 'flooded', 'blocked')),
    manual_lock INTEGER NOT NULL DEFAULT 0 CHECK (manual_lock IN (0, 1)),
    weather_risk REAL NOT NULL DEFAULT 0.0 CHECK (weather_risk >= 0.0 AND weather_risk <= 1.0),
    network_source TEXT NOT NULL DEFAULT 'local_test_corridor',
    geometry_json TEXT NOT NULL,
    PRIMARY KEY (incident_id, id),
    FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE,
    FOREIGN KEY (incident_id, from_id) REFERENCES locations(incident_id, id) ON DELETE CASCADE,
    FOREIGN KEY (incident_id, to_id) REFERENCES locations(incident_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS depot_inventory (
    depot_id TEXT NOT NULL,
    incident_id TEXT NOT NULL,
    supply_type TEXT NOT NULL CHECK (supply_type IN ('water', 'medical', 'food', 'power')),
    available_qty INTEGER NOT NULL CHECK (available_qty >= 0),
    reserved_qty INTEGER NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (incident_id, depot_id, supply_type),
    FOREIGN KEY (incident_id, depot_id) REFERENCES locations(incident_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS shelter_demands (
    shelter_id TEXT NOT NULL,
    incident_id TEXT NOT NULL,
    supply_type TEXT NOT NULL CHECK (supply_type IN ('water', 'medical', 'food', 'power')),
    needed_qty INTEGER NOT NULL CHECK (needed_qty >= 0),
    fulfilled_qty INTEGER NOT NULL DEFAULT 0 CHECK (fulfilled_qty >= 0),
    priority_boost INTEGER NOT NULL DEFAULT 0 CHECK (priority_boost >= 0),
    demand_source TEXT NOT NULL DEFAULT 'simulated',
    PRIMARY KEY (incident_id, shelter_id, supply_type),
    FOREIGN KEY (incident_id, shelter_id) REFERENCES locations(incident_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS vehicles (
    id TEXT NOT NULL,
    incident_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('truck', 'amphibious', 'drone')),
    capacity INTEGER NOT NULL CHECK (capacity > 0),
    speed_kmh REAL NOT NULL CHECK (speed_kmh > 0.0),
    current_node_id TEXT NOT NULL,
    lat REAL NOT NULL CHECK (lat BETWEEN -90.0 AND 90.0),
    lng REAL NOT NULL CHECK (lng BETWEEN -180.0 AND 180.0),
    status TEXT NOT NULL CHECK (status IN ('IDLE', 'TO_DEPOT', 'DELIVERING', 'REROUTING')),
    telemetry_source TEXT NOT NULL DEFAULT 'simulated',
    PRIMARY KEY (incident_id, id),
    FOREIGN KEY (incident_id, current_node_id) REFERENCES locations(incident_id, id)
);

CREATE TABLE IF NOT EXISTS missions (
    id TEXT PRIMARY KEY,
    incident_id TEXT NOT NULL,
    vehicle_id TEXT NOT NULL,
    depot_id TEXT NOT NULL,
    shelter_id TEXT NOT NULL,
    supply_type TEXT NOT NULL CHECK (supply_type IN ('water', 'medical', 'food', 'power')),
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    phase TEXT NOT NULL CHECK (phase IN ('TO_DEPOT', 'TO_SHELTER', 'COMPLETED', 'CANCELLED')),
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
    route_nodes_json TEXT NOT NULL,
    route_edges_json TEXT NOT NULL,
    route_coords_json TEXT NOT NULL,
    distance_km REAL NOT NULL CHECK (distance_km >= 0.0),
    eta_minutes INTEGER NOT NULL CHECK (eta_minutes >= 0),
    safety_score INTEGER NOT NULL CHECK (safety_score >= 0 AND safety_score <= 100),
    routing_source TEXT NOT NULL DEFAULT 'dijkstra_local_graph',
    segment_index INTEGER NOT NULL DEFAULT 0 CHECK (segment_index >= 0),
    segment_progress REAL NOT NULL DEFAULT 0.0 CHECK (segment_progress >= 0.0 AND segment_progress <= 1.0),
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (incident_id, vehicle_id) REFERENCES vehicles(incident_id, id),
    FOREIGN KEY (incident_id, depot_id) REFERENCES locations(incident_id, id),
    FOREIGN KEY (incident_id, shelter_id) REFERENCES locations(incident_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_mission_per_vehicle
    ON missions(incident_id, vehicle_id)
    WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS hazard_zones (
    id TEXT NOT NULL,
    incident_id TEXT NOT NULL,
    name TEXT NOT NULL,
    lat REAL NOT NULL CHECK (lat BETWEEN -90.0 AND 90.0),
    lng REAL NOT NULL CHECK (lng BETWEEN -180.0 AND 180.0),
    radius_km REAL NOT NULL CHECK (radius_km > 0.0),
    vx REAL NOT NULL DEFAULT 0.0,
    vy REAL NOT NULL DEFAULT 0.0,
    intensity REAL NOT NULL CHECK (intensity >= 0.0 AND intensity <= 1.0),
    source TEXT NOT NULL CHECK (source IN ('simulated', 'manual', 'open_meteo_advisory', 'usgs_seismic')),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    PRIMARY KEY (incident_id, id),
    FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id TEXT NOT NULL,
    cycle_no INTEGER NOT NULL,
    trigger_reason TEXT NOT NULL,
    stage_states_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id TEXT NOT NULL,
    agent_run_id INTEGER,
    from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('HAZARD', 'TRIAGE', 'INVENTORY', 'ROUTE', 'DISPATCH', 'SYSTEM')),
    message TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE,
    FOREIGN KEY (agent_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL
);
"""


def init_db(db_path: str = DEFAULT_DB_PATH) -> None:
    conn = get_connection(db_path)
    try:
        conn.executescript(SCHEMA_SQL)
        # Safe migrations for pre-existing Phase 1 databases
        inc_cols = {r["name"] for r in conn.execute("PRAGMA table_info(incidents)").fetchall()}
        if "owner_user_id" not in inc_cols:
            conn.execute("ALTER TABLE incidents ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE;")

        user_cols = {r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "role" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('OWNER', 'USER'));")
        if "is_active" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1));")

        sess_cols = {r["name"] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
        if "csrf_token" not in sess_cols:
            conn.execute("ALTER TABLE sessions ADD COLUMN csrf_token TEXT NOT NULL DEFAULT '';")

        loc_cols = {r["name"] for r in conn.execute("PRAGMA table_info(locations)").fetchall()}
        if "is_active" not in loc_cols:
            conn.execute("ALTER TABLE locations ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1));")
        if "verification_status" not in loc_cols:
            conn.execute("ALTER TABLE locations ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified';")
    finally:
        conn.close()


def append_activity_log(
    conn: sqlite3.Connection,
    incident_id: str,
    from_agent: str,
    to_agent: str,
    category: str,
    message: str,
    payload: dict | None = None,
    agent_run_id: int | None = None,
) -> int:
    cur = conn.execute(
        """
        INSERT INTO activity_logs (incident_id, agent_run_id, from_agent, to_agent, category, message, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            incident_id,
            agent_run_id,
            from_agent,
            to_agent,
            category,
            message,
            json.dumps(payload or {}),
            utc_now_iso(),
        ),
    )
    return int(cur.lastrowid)


def reserve_depot_stock(
    conn: sqlite3.Connection,
    incident_id: str,
    depot_id: str,
    supply_type: str,
    qty: int,
) -> None:
    if qty <= 0:
        raise ValueError("Reservation quantity must be positive.")
    cur = conn.execute(
        """
        UPDATE depot_inventory
        SET available_qty = available_qty - ?,
            reserved_qty = reserved_qty + ?,
            updated_at = ?
        WHERE incident_id = ?
          AND depot_id = ?
          AND supply_type = ?
          AND available_qty >= ?
        """,
        (qty, qty, utc_now_iso(), incident_id, depot_id, supply_type, qty),
    )
    if cur.rowcount != 1:
        row = conn.execute(
            "SELECT available_qty FROM depot_inventory WHERE incident_id = ? AND depot_id = ? AND supply_type = ?",
            (incident_id, depot_id, supply_type),
        ).fetchone()
        if row is None:
            raise EntityNotFoundError(f"Depot inventory row not found: {depot_id}/{supply_type}")
        raise InsufficientStockError(
            f"Insufficient {supply_type} at depot {depot_id}: requested {qty}, available {row['available_qty']}"
        )


def release_depot_stock(
    conn: sqlite3.Connection,
    incident_id: str,
    depot_id: str,
    supply_type: str,
    qty: int,
) -> None:
    if qty <= 0:
        raise ValueError("Release quantity must be positive.")
    cur = conn.execute(
        """
        UPDATE depot_inventory
        SET available_qty = available_qty + ?,
            reserved_qty = reserved_qty - ?,
            updated_at = ?
        WHERE incident_id = ?
          AND depot_id = ?
          AND supply_type = ?
          AND reserved_qty >= ?
        """,
        (qty, qty, utc_now_iso(), incident_id, depot_id, supply_type, qty),
    )
    if cur.rowcount != 1:
        raise ConflictError(f"Cannot release {qty} reserved {supply_type} at depot {depot_id}.")


def consume_reserved_stock(
    conn: sqlite3.Connection,
    incident_id: str,
    depot_id: str,
    supply_type: str,
    qty: int,
) -> None:
    if qty <= 0:
        raise ValueError("Consume quantity must be positive.")
    cur = conn.execute(
        """
        UPDATE depot_inventory
        SET reserved_qty = reserved_qty - ?,
            updated_at = ?
        WHERE incident_id = ?
          AND depot_id = ?
          AND supply_type = ?
          AND reserved_qty >= ?
        """,
        (qty, utc_now_iso(), incident_id, depot_id, supply_type, qty),
    )
    if cur.rowcount != 1:
        raise ConflictError(f"Cannot consume {qty} reserved {supply_type} at depot {depot_id}.")


def restock_depot(
    conn: sqlite3.Connection,
    incident_id: str,
    depot_id: str,
    additions: dict[str, int],
) -> None:
    now = utc_now_iso()
    for supply_type, qty in additions.items():
        if qty < 0:
            raise ValueError("Restock quantity cannot be negative.")
        if qty == 0:
            continue
        cur = conn.execute(
            """
            UPDATE depot_inventory
            SET available_qty = available_qty + ?, updated_at = ?
            WHERE incident_id = ? AND depot_id = ? AND supply_type = ?
            """,
            (qty, now, incident_id, depot_id, supply_type),
        )
        if cur.rowcount != 1:
            raise EntityNotFoundError(f"Depot inventory row not found: {depot_id}/{supply_type}")


def assign_vehicle_mission(
    conn: sqlite3.Connection,
    incident_id: str,
    vehicle_id: str,
    depot_id: str,
    shelter_id: str,
    supply_type: str,
    quantity: int,
    route_nodes: list[str],
    route_edges: list[str],
    route_coords: list[list[float]],
    distance_km: float,
    eta_minutes: int,
    safety_score: int,
    routing_source: str = "dijkstra_local_graph",
    reason: str = "",
) -> str:
    """Atomically reserve stock, verify vehicle capacity/availability, and create mission."""
    vehicle = conn.execute(
        "SELECT * FROM vehicles WHERE incident_id = ? AND id = ?",
        (incident_id, vehicle_id),
    ).fetchone()
    if vehicle is None:
        raise EntityNotFoundError(f"Vehicle not found: {vehicle_id}")
    if vehicle["status"] != "IDLE":
        raise ConflictError(f"Vehicle {vehicle_id} is not IDLE (current status: {vehicle['status']})")
    if quantity <= 0 or quantity > vehicle["capacity"]:
        raise ValueError(f"Quantity {quantity} exceeds vehicle {vehicle_id} capacity {vehicle['capacity']}.")

    reserve_depot_stock(conn, incident_id, depot_id, supply_type, quantity)

    at_depot = vehicle["current_node_id"] == depot_id
    phase = "TO_SHELTER" if at_depot else "TO_DEPOT"
    v_status = "DELIVERING" if at_depot else "TO_DEPOT"
    mission_id = f"MSN-{uuid.uuid4().hex[:8].upper()}"
    now = utc_now_iso()

    try:
        conn.execute(
            """
            INSERT INTO missions (
                id, incident_id, vehicle_id, depot_id, shelter_id, supply_type, quantity,
                phase, status, route_nodes_json, route_edges_json, route_coords_json,
                distance_km, eta_minutes, safety_score, routing_source,
                segment_index, segment_progress, reason, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, 0, 0.0, ?, ?, ?)
            """,
            (
                mission_id,
                incident_id,
                vehicle_id,
                depot_id,
                shelter_id,
                supply_type,
                quantity,
                phase,
                json.dumps(route_nodes),
                json.dumps(route_edges),
                json.dumps(route_coords),
                float(distance_km),
                int(eta_minutes),
                int(safety_score),
                routing_source,
                reason,
                now,
                now,
            ),
        )
    except sqlite3.IntegrityError as exc:
        raise ConflictError(f"Vehicle {vehicle_id} already has an ACTIVE mission.") from exc

    conn.execute(
        "UPDATE vehicles SET status = ? WHERE incident_id = ? AND id = ?",
        (v_status, incident_id, vehicle_id),
    )
    return mission_id


def cancel_mission(conn: sqlite3.Connection, incident_id: str, mission_id: str) -> dict:
    msn = conn.execute(
        "SELECT * FROM missions WHERE incident_id = ? AND id = ?",
        (incident_id, mission_id),
    ).fetchone()
    if msn is None:
        raise EntityNotFoundError(f"Mission not found: {mission_id}")
    if msn["status"] != "ACTIVE":
        raise ConflictError(f"Mission {mission_id} cannot be cancelled (status: {msn['status']})")

    release_depot_stock(conn, incident_id, msn["depot_id"], msn["supply_type"], msn["quantity"])
    now = utc_now_iso()
    conn.execute(
        "UPDATE missions SET status = 'CANCELLED', phase = 'CANCELLED', updated_at = ? WHERE id = ?",
        (now, mission_id),
    )
    conn.execute(
        "UPDATE vehicles SET status = 'IDLE' WHERE incident_id = ? AND id = ?",
        (incident_id, msn["vehicle_id"]),
    )
    append_activity_log(
        conn,
        incident_id,
        "FleetCoordinator",
        "InventoryScout",
        "SYSTEM",
        f"Mission {mission_id} ({msn['vehicle_id']}) cancelled; {msn['quantity']} {msn['supply_type']} released back to depot {msn['depot_id']}.",
        {"mission_id": mission_id, "released_qty": msn["quantity"], "supply_type": msn["supply_type"]},
    )
    return {"mission_id": mission_id, "status": "CANCELLED", "released_qty": msn["quantity"]}


def complete_mission(conn: sqlite3.Connection, incident_id: str, mission_id: str) -> dict:
    msn = conn.execute(
        "SELECT * FROM missions WHERE incident_id = ? AND id = ?",
        (incident_id, mission_id),
    ).fetchone()
    if msn is None:
        raise EntityNotFoundError(f"Mission not found: {mission_id}")
    if msn["status"] != "ACTIVE":
        raise ConflictError(f"Mission {mission_id} is not ACTIVE (status: {msn['status']})")

    consume_reserved_stock(conn, incident_id, msn["depot_id"], msn["supply_type"], msn["quantity"])

    shelter = conn.execute(
        "SELECT lat, lng FROM locations WHERE incident_id = ? AND id = ?",
        (incident_id, msn["shelter_id"]),
    ).fetchone()
    if shelter is None:
        raise EntityNotFoundError(f"Shelter location not found: {msn['shelter_id']}")

    conn.execute(
        """
        UPDATE shelter_demands
        SET fulfilled_qty = fulfilled_qty + ?,
            needed_qty = MAX(0, needed_qty - ?)
        WHERE incident_id = ? AND shelter_id = ? AND supply_type = ?
        """,
        (msn["quantity"], msn["quantity"], incident_id, msn["shelter_id"], msn["supply_type"]),
    )
    now = utc_now_iso()
    conn.execute(
        "UPDATE missions SET status = 'COMPLETED', phase = 'COMPLETED', segment_progress = 1.0, updated_at = ? WHERE id = ?",
        (now, mission_id),
    )
    conn.execute(
        """
        UPDATE vehicles
        SET status = 'IDLE', current_node_id = ?, lat = ?, lng = ?
        WHERE incident_id = ? AND id = ?
        """,
        (msn["shelter_id"], shelter["lat"], shelter["lng"], incident_id, msn["vehicle_id"]),
    )
    append_activity_log(
        conn,
        incident_id,
        "FleetCoordinator",
        "DemandTriage",
        "DISPATCH",
        f"DELIVERED: {msn['vehicle_id']} delivered {msn['quantity']} {msn['supply_type']} to shelter {msn['shelter_id']}.",
        {"mission_id": mission_id, "quantity": msn["quantity"], "supply_type": msn["supply_type"]},
    )
    return {"mission_id": mission_id, "status": "COMPLETED", "delivered_qty": msn["quantity"]}
