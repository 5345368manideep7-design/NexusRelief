"""
Documented Real-World Geographic Scenarios & Idempotent SQLite Seeder for NexusRelief.

Geographic & Data Provenance Notes:
- Node latitude/longitude coordinates reflect documented real-world city landmarks.
- Road segment distances are computed mathematically via Haversine distance (x1.18 road factor)
  and explicitly marked network_source='local_test_corridor' until enriched with OSM/OSRM geometry.
- Initial depot stock, shelter demands, vehicle telemetry, and simulated hazard cells are explicitly
  marked as simulated operational test data (never misrepresented as live field sensors).
"""
import json
import math
from typing import Any

from backend.db import (
    DEFAULT_DB_PATH,
    append_activity_log,
    get_connection,
    init_db,
    transaction,
    utc_now_iso,
)

SUPPLY_TYPES = ("water", "medical", "food", "power")
ROAD_TORTUOSITY = 1.18


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Great-circle distance between two WGS84 coordinates in kilometers."""
    r = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


# Shared 14-node, 27-edge corridor topology template mapped to real coordinates per region
EDGE_TOPOLOGY = [
    ("E1", "N1", "S1", "mid", False),
    ("E2", "N1", "J1", "mid", False),
    ("E3", "N1", "S3", "low", False),
    ("E4", "S1", "N2", "high", False),
    ("E5", "S1", "J1", "mid", False),
    ("E6", "N2", "J1", "mid", False),
    ("E7", "N2", "J3", "high", False),
    ("E8", "N2", "J2", "mid", True),
    ("E9", "J1", "J2", "low", True),
    ("E10", "J1", "S3", "low", False),
    ("E11", "S3", "N4", "low", False),
    ("E12", "S3", "J4", "low", False),
    ("E13", "N4", "J4", "low", False),
    ("E14", "J4", "J2", "low", True),
    ("E15", "J4", "S2", "low", False),
    ("E16", "J2", "S2", "low", False),
    ("E17", "J2", "J3", "mid", False),
    ("E18", "J2", "J5", "low", True),
    ("E19", "N3", "J3", "high", False),
    ("E20", "N3", "S4", "mid", False),
    ("E21", "J3", "S4", "mid", False),
    ("E22", "J3", "J5", "mid", False),
    ("E23", "S2", "J5", "low", True),
    ("E24", "S2", "S5", "mid", False),
    ("E25", "J5", "S4", "mid", False),
    ("E26", "J5", "S5", "high", False),
    ("E27", "S4", "S5", "high", False),
]


SCENARIOS: dict[str, dict[str, Any]] = {
    "delhi_flood": {
        "default_incident_id": "INC-DELHI-01",
        "title": "Delhi NCR — Yamuna Floodplain Response",
        "region_label": "Delhi NCR · Yamuna Corridor",
        "severity": "HIGH",
        "center_lat": 28.6250,
        "center_lng": 77.2250,
        "nodes": [
            {"id": "N1", "name": "Rohini Logistics Depot", "kind": "depot", "lat": 28.7041, "lng": 77.1025, "elevation": "mid"},
            {"id": "N2", "name": "Civil Lines MedHub", "kind": "depot", "lat": 28.6814, "lng": 77.2226, "elevation": "high"},
            {"id": "N3", "name": "Ghazipur Supply Yard", "kind": "depot", "lat": 28.6258, "lng": 77.3264, "elevation": "high"},
            {"id": "N4", "name": "Okhla Industrial Depot", "kind": "depot", "lat": 28.5355, "lng": 77.2732, "elevation": "low"},
            {"id": "J1", "name": "Connaught Crossway", "kind": "junction", "lat": 28.6315, "lng": 77.2167, "elevation": "mid"},
            {"id": "J2", "name": "ITO Barrage Bridge", "kind": "junction", "lat": 28.6280, "lng": 77.2500, "elevation": "low", "is_bridge": True},
            {"id": "J3", "name": "Preet Vihar Ridge", "kind": "junction", "lat": 28.6415, "lng": 77.2950, "elevation": "high"},
            {"id": "J4", "name": "Sarai Kale Khan Lowland", "kind": "junction", "lat": 28.5890, "lng": 77.2550, "elevation": "low"},
            {"id": "J5", "name": "DND Yamuna Causeway", "kind": "junction", "lat": 28.5736, "lng": 77.2720, "elevation": "low", "is_bridge": True},
            {"id": "S1", "name": "LNJP Trauma Hospital", "kind": "shelter", "lat": 28.6384, "lng": 77.2392, "elevation": "mid", "population": 1400, "critical_tag": "Trauma & ICU Backup"},
            {"id": "S2", "name": "Yamuna Bank Relief Camp", "kind": "shelter", "lat": 28.6233, "lng": 77.2869, "elevation": "low", "population": 2400, "critical_tag": "Floodplain Evacuation Camp"},
            {"id": "S3", "name": "AIIMS Emergency Wing", "kind": "shelter", "lat": 28.5672, "lng": 77.2100, "elevation": "mid", "population": 1600, "critical_tag": "Dialysis & Oxygen Priority"},
            {"id": "S4", "name": "Mayur Vihar Civic Hub", "kind": "shelter", "lat": 28.6090, "lng": 77.2960, "elevation": "mid", "population": 1850, "critical_tag": "East Bank Overflow"},
            {"id": "S5", "name": "Noida Sec-18 Relief Hub", "kind": "shelter", "lat": 28.5708, "lng": 77.3261, "elevation": "high", "population": 1350, "critical_tag": "Staging & Power Grid"},
        ],
        "blocked_edges": ["E18"],
        "flooded_edges": ["E14", "E15"],
        "hazards": [
            {"id": "HZ1", "name": "Yamuna Sector-4 Surge (Simulated)", "lat": 28.6130, "lng": 77.2600, "radius_km": 3.4, "vx": 0.0004, "vy": -0.0002, "intensity": 0.85, "source": "simulated"},
            {"id": "HZ2", "name": "East Bank Squall Cell (Simulated)", "lat": 28.5850, "lng": 77.2850, "radius_km": 2.6, "vx": -0.0003, "vy": 0.0002, "intensity": 0.62, "source": "simulated"},
        ],
        "depots": {
            "N1": {"water": 420, "medical": 65, "food": 340, "power": 18},
            "N2": {"water": 180, "medical": 195, "food": 130, "power": 12},
            "N3": {"water": 360, "medical": 75, "food": 470, "power": 16},
            "N4": {"water": 280, "medical": 55, "food": 210, "power": 32},
        },
        "shelters": {
            "S1": {"water": 95, "medical": 85, "food": 45, "power": 4},
            "S2": {"water": 220, "medical": 55, "food": 180, "power": 10},
            "S3": {"water": 110, "medical": 70, "food": 65, "power": 5},
            "S4": {"water": 140, "medical": 35, "food": 150, "power": 6},
            "S5": {"water": 65, "medical": 25, "food": 90, "power": 4},
        },
    },
    "chennai_cyclone": {
        "default_incident_id": "INC-CHENNAI-01",
        "title": "Chennai — Adyar Coastal Cyclone Response",
        "region_label": "Chennai · Adyar Basin",
        "severity": "CRITICAL",
        "center_lat": 13.0250,
        "center_lng": 80.2250,
        "nodes": [
            {"id": "N1", "name": "Ambattur Industrial Depot", "kind": "depot", "lat": 13.1143, "lng": 80.1548, "elevation": "mid"},
            {"id": "N2", "name": "Chennai Port MedHub", "kind": "depot", "lat": 13.0972, "lng": 80.2923, "elevation": "high"},
            {"id": "N3", "name": "Mylapore Supply Hub", "kind": "depot", "lat": 13.0368, "lng": 80.2676, "elevation": "high"},
            {"id": "N4", "name": "Tambaram Logistics Yard", "kind": "depot", "lat": 12.9249, "lng": 80.1000, "elevation": "low"},
            {"id": "J1", "name": "Koyambedu Junction", "kind": "junction", "lat": 13.0694, "lng": 80.1948, "elevation": "mid"},
            {"id": "J2", "name": "Saidapet River Bridge", "kind": "junction", "lat": 13.0213, "lng": 80.2231, "elevation": "low", "is_bridge": True},
            {"id": "J3", "name": "Teynampet Pass", "kind": "junction", "lat": 13.0405, "lng": 80.2500, "elevation": "high"},
            {"id": "J4", "name": "Kathipara Cloverleaf", "kind": "junction", "lat": 13.0064, "lng": 80.2039, "elevation": "low"},
            {"id": "J5", "name": "Adyar Estuary Causeway", "kind": "junction", "lat": 13.0060, "lng": 80.2565, "elevation": "low", "is_bridge": True},
            {"id": "S1", "name": "Rajiv Gandhi Govt Hospital", "kind": "shelter", "lat": 13.0815, "lng": 80.2775, "elevation": "mid", "population": 1800, "critical_tag": "Critical Care & Oxygen"},
            {"id": "S2", "name": "Velachery Relief Camp", "kind": "shelter", "lat": 12.9815, "lng": 80.2180, "elevation": "low", "population": 2600, "critical_tag": "Submerged Lowland Basin"},
            {"id": "S3", "name": "Guindy Trauma Center", "kind": "shelter", "lat": 13.0067, "lng": 80.2206, "elevation": "low", "population": 1100, "critical_tag": "Dialysis & Generator Backup"},
            {"id": "S4", "name": "Thiruvanmiyur Civic Shelter", "kind": "shelter", "lat": 12.9830, "lng": 80.2594, "elevation": "mid", "population": 1750, "critical_tag": "Coastal Surge Evacuees"},
            {"id": "S5", "name": "Sholinganallur High Hub", "kind": "shelter", "lat": 12.9010, "lng": 80.2279, "elevation": "high", "population": 1500, "critical_tag": "Southern Relief Hub"},
        ],
        "blocked_edges": ["E14"],
        "flooded_edges": ["E3", "E10", "E11", "E15", "E16"],
        "hazards": [
            {"id": "HZ1", "name": "Adyar Flood Cell (Simulated)", "lat": 13.0012, "lng": 80.2250, "radius_km": 4.2, "vx": 0.0003, "vy": 0.0002, "intensity": 0.84, "source": "simulated"},
            {"id": "HZ2", "name": "Bay Squall Band (Simulated)", "lat": 12.9750, "lng": 80.2650, "radius_km": 3.5, "vx": -0.0003, "vy": -0.0001, "intensity": 0.76, "source": "simulated"},
        ],
        "depots": {
            "N1": {"water": 440, "medical": 75, "food": 350, "power": 16},
            "N2": {"water": 210, "medical": 185, "food": 150, "power": 14},
            "N3": {"water": 390, "medical": 80, "food": 490, "power": 18},
            "N4": {"water": 250, "medical": 55, "food": 220, "power": 28},
        },
        "shelters": {
            "S1": {"water": 80, "medical": 75, "food": 60, "power": 4},
            "S2": {"water": 240, "medical": 65, "food": 190, "power": 9},
            "S3": {"water": 140, "medical": 70, "food": 95, "power": 7},
            "S4": {"water": 130, "medical": 45, "food": 140, "power": 6},
            "S5": {"water": 85, "medical": 35, "food": 95, "power": 5},
        },
    },
    "uttarakhand_quake": {
        "default_incident_id": "INC-QUAKE-01",
        "title": "Dehradun–Rishikesh — Seismic Corridor Response",
        "region_label": "Uttarakhand · Doon Valley",
        "severity": "CRITICAL",
        "center_lat": 30.2000,
        "center_lng": 78.1500,
        "nodes": [
            {"id": "N1", "name": "Prem Nagar Base Depot", "kind": "depot", "lat": 30.3340, "lng": 77.9602, "elevation": "mid"},
            {"id": "N2", "name": "Dehradun Central MedHub", "kind": "depot", "lat": 30.3165, "lng": 78.0322, "elevation": "high"},
            {"id": "N3", "name": "Rishikesh Rail Depot", "kind": "depot", "lat": 30.1033, "lng": 78.2948, "elevation": "high"},
            {"id": "N4", "name": "Raiwala Supply Yard", "kind": "depot", "lat": 30.0210, "lng": 78.2200, "elevation": "low"},
            {"id": "J1", "name": "Haridwar Bypass Crossway", "kind": "junction", "lat": 30.2752, "lng": 78.0626, "elevation": "mid"},
            {"id": "J2", "name": "Lachhiwala River Bridge", "kind": "junction", "lat": 30.2145, "lng": 78.1338, "elevation": "low", "is_bridge": True},
            {"id": "J3", "name": "Jolly Grant Ridge", "kind": "junction", "lat": 30.1897, "lng": 78.1803, "elevation": "high"},
            {"id": "J4", "name": "Doiwala Valley Node", "kind": "junction", "lat": 30.1757, "lng": 78.1205, "elevation": "low"},
            {"id": "J5", "name": "Nepali Farm Causeway", "kind": "junction", "lat": 30.0566, "lng": 78.2219, "elevation": "low", "is_bridge": True},
            {"id": "S1", "name": "Doon Medical Hospital", "kind": "shelter", "lat": 30.3210, "lng": 78.0410, "elevation": "mid", "population": 1300, "critical_tag": "Mass Casualty Triage"},
            {"id": "S2", "name": "Shyampur Relief Camp", "kind": "shelter", "lat": 30.0448, "lng": 78.2485, "elevation": "low", "population": 1700, "critical_tag": "Isolated Valley Access"},
            {"id": "S3", "name": "Clement Town Shelter", "kind": "shelter", "lat": 30.2683, "lng": 78.0072, "elevation": "low", "population": 950, "critical_tag": "Structural Power Loss"},
            {"id": "S4", "name": "AIIMS Rishikesh Wing", "kind": "shelter", "lat": 30.0772, "lng": 78.2856, "elevation": "mid", "population": 1950, "critical_tag": "Regional Trauma Hub"},
            {"id": "S5", "name": "Rajpur Foothill Hub", "kind": "shelter", "lat": 30.3910, "lng": 78.0900, "elevation": "high", "population": 1100, "critical_tag": "Highland Staging Point"},
        ],
        "blocked_edges": ["E8", "E9", "E18", "E23"],
        "flooded_edges": [],
        "hazards": [
            {"id": "HZ1", "name": "Aftershock Landslide Zone (Simulated)", "lat": 30.2145, "lng": 78.1338, "radius_km": 4.5, "vx": 0.0001, "vy": 0.0001, "intensity": 0.58, "source": "simulated"},
        ],
        "depots": {
            "N1": {"water": 390, "medical": 80, "food": 310, "power": 20},
            "N2": {"water": 185, "medical": 220, "food": 145, "power": 12},
            "N3": {"water": 325, "medical": 90, "food": 430, "power": 16},
            "N4": {"water": 250, "medical": 65, "food": 195, "power": 30},
        },
        "shelters": {
            "S1": {"water": 85, "medical": 105, "food": 55, "power": 6},
            "S2": {"water": 170, "medical": 65, "food": 160, "power": 8},
            "S3": {"water": 130, "medical": 70, "food": 90, "power": 6},
            "S4": {"water": 120, "medical": 45, "food": 135, "power": 7},
            "S5": {"water": 95, "medical": 45, "food": 110, "power": 5},
        },
    },
}


def _create_fleet_rows(nodes_by_id: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    specs = [
        ("TRK-01", "Heavy Truck Alpha", "truck", 120, 58.0, "N1"),
        ("TRK-02", "Heavy Truck Bravo", "truck", 120, 58.0, "N3"),
        ("AMP-01", "Amphibious 4x4 Hydra", "amphibious", 75, 44.0, "N4"),
        ("DRN-01", "Med-Cargo Drone Eagle", "drone", 30, 105.0, "N2"),
        ("DRN-02", "Med-Cargo Drone Falcon", "drone", 30, 105.0, "N3"),
    ]
    rows = []
    for vid, name, kind, cap, spd, home in specs:
        n = nodes_by_id[home]
        rows.append(
            {
                "id": vid,
                "name": name,
                "kind": kind,
                "capacity": cap,
                "speed_kmh": spd,
                "current_node_id": home,
                "lat": n["lat"],
                "lng": n["lng"],
                "status": "IDLE",
            }
        )
    return rows


def seed_incident(
    db_path: str = DEFAULT_DB_PATH,
    scenario_key: str = "delhi_flood",
    incident_id: str | None = None,
    overwrite: bool = False,
) -> str:
    if scenario_key not in SCENARIOS:
        raise ValueError(f"Unknown scenario_key: {scenario_key}")

    sc = SCENARIOS[scenario_key]
    inc_id = incident_id or sc["default_incident_id"]
    now = utc_now_iso()
    nodes_by_id = {n["id"]: n for n in sc["nodes"]}

    conn = get_connection(db_path)
    try:
        with transaction(conn):
            exists = conn.execute("SELECT id FROM incidents WHERE id = ?", (inc_id,)).fetchone()
            if exists and not overwrite:
                return inc_id
            if exists and overwrite:
                conn.execute("DELETE FROM incidents WHERE id = ?", (inc_id,))

            conn.execute(
                """
                INSERT INTO incidents (id, title, scenario_key, region_label, status, severity, center_lat, center_lng, sim_minutes, tick, is_simulated, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, 480.0, 0, 1, ?, ?)
                """,
                (inc_id, sc["title"], scenario_key, sc["region_label"], sc["severity"], sc["center_lat"], sc["center_lng"], now, now),
            )

            for n in sc["nodes"]:
                geom_wkt = f"POINT({n['lng']:.6f} {n['lat']:.6f})"
                conn.execute(
                    """
                    INSERT INTO locations (id, incident_id, name, kind, lat, lng, geom_wkt, elevation, population, critical_tag, is_bridge, coord_source, occupancy_source)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'documented_city_landmark', 'simulated')
                    """,
                    (
                        n["id"],
                        inc_id,
                        n["name"],
                        n["kind"],
                        n["lat"],
                        n["lng"],
                        geom_wkt,
                        n["elevation"],
                        n.get("population", 0),
                        n.get("critical_tag", ""),
                        1 if n.get("is_bridge") else 0,
                    ),
                )

            for eid, u, v, elev, has_bridge in EDGE_TOPOLOGY:
                nu = nodes_by_id[u]
                nv = nodes_by_id[v]
                dist_km = round(max(0.8, haversine_km(nu["lat"], nu["lng"], nv["lat"], nv["lng"]) * ROAD_TORTUOSITY), 2)
                status = "clear"
                manual_lock = 0
                if eid in sc["blocked_edges"]:
                    status = "blocked"
                    manual_lock = 1
                elif eid in sc["flooded_edges"]:
                    status = "flooded"

                geom_json = json.dumps([[nu["lng"], nu["lat"]], [nv["lng"], nv["lat"]]])
                conn.execute(
                    """
                    INSERT INTO road_segments (id, incident_id, from_id, to_id, distance_km, base_speed_kmh, elevation, has_bridge, status, manual_lock, weather_risk, network_source, geometry_json)
                    VALUES (?, ?, ?, ?, ?, 48.0, ?, ?, ?, ?, 0.0, 'local_test_corridor', ?)
                    """,
                    (eid, inc_id, u, v, dist_km, elev, 1 if has_bridge else 0, status, manual_lock, geom_json),
                )

            for depot_id, inv in sc["depots"].items():
                for stype in SUPPLY_TYPES:
                    conn.execute(
                        """
                        INSERT INTO depot_inventory (depot_id, incident_id, supply_type, available_qty, reserved_qty, updated_at)
                        VALUES (?, ?, ?, ?, 0, ?)
                        """,
                        (depot_id, inc_id, stype, inv[stype], now),
                    )

            for shelter_id, dem in sc["shelters"].items():
                for stype in SUPPLY_TYPES:
                    conn.execute(
                        """
                        INSERT INTO shelter_demands (shelter_id, incident_id, supply_type, needed_qty, fulfilled_qty, priority_boost, demand_source)
                        VALUES (?, ?, ?, ?, 0, 0, 'simulated')
                        """,
                        (shelter_id, inc_id, stype, dem[stype]),
                    )

            for veh in _create_fleet_rows(nodes_by_id):
                conn.execute(
                    """
                    INSERT INTO vehicles (id, incident_id, name, kind, capacity, speed_kmh, current_node_id, lat, lng, status, telemetry_source)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'simulated')
                    """,
                    (
                        veh["id"],
                        inc_id,
                        veh["name"],
                        veh["kind"],
                        veh["capacity"],
                        veh["speed_kmh"],
                        veh["current_node_id"],
                        veh["lat"],
                        veh["lng"],
                        veh["status"],
                    ),
                )

            for hz in sc["hazards"]:
                conn.execute(
                    """
                    INSERT INTO hazard_zones (id, incident_id, name, lat, lng, radius_km, vx, vy, intensity, source, active)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                    """,
                    (hz["id"], inc_id, hz["name"], hz["lat"], hz["lng"], hz["radius_km"], hz["vx"], hz["vy"], hz["intensity"], hz["source"]),
                )

            append_activity_log(
                conn,
                inc_id,
                "System",
                "AllAgents",
                "SYSTEM",
                f"Incident seeded from {scenario_key} ({sc['region_label']}) with documented landmark coordinates and simulated operational inventory/demands.",
            )
    finally:
        conn.close()
    return inc_id


def ensure_default_incidents(db_path: str = DEFAULT_DB_PATH) -> list[str]:
    """Initialize schema and seed default scenarios ONLY if database has no incidents yet."""
    init_db(db_path)
    conn = get_connection(db_path)
    try:
        rows = conn.execute("SELECT id FROM incidents ORDER BY created_at ASC").fetchall()
        if rows:
            return [r["id"] for r in rows]
    finally:
        conn.close()

    seeded = []
    for key in ("delhi_flood", "chennai_cyclone", "uttarakhand_quake"):
        seeded.append(seed_incident(db_path, scenario_key=key, overwrite=False))
    return seeded
