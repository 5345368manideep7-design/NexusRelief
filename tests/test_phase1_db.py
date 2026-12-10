"""
Phase 1 Database, Schema, Persistence, Constraints & Transaction Tests.
Run: python -m unittest tests/test_phase1_db.py -v
"""
import json
import os
import sqlite3
import tempfile
import threading
import unittest

from backend.db import (
    ConflictError,
    InsufficientStockError,
    assign_vehicle_mission,
    cancel_mission,
    complete_mission,
    get_connection,
    release_depot_stock,
    reserve_depot_stock,
    restock_depot,
    transaction,
)
from backend.seed import ROAD_TORTUOSITY, SCENARIOS, ensure_default_incidents, haversine_km, seed_incident


class Phase1DatabaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp_dir.name, "test_nexusrelief.db")
        self.incident_ids = ensure_default_incidents(self.db_path)

    def tearDown(self):
        self.tmp_dir.cleanup()

    def test_01_schema_and_three_scenarios_seeded(self):
        conn = get_connection(self.db_path)
        try:
            tables = {
                r["name"]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            expected = {
                "incidents",
                "locations",
                "road_segments",
                "depot_inventory",
                "shelter_demands",
                "vehicles",
                "missions",
                "hazard_zones",
                "agent_runs",
                "activity_logs",
            }
            self.assertTrue(expected.issubset(tables), f"Missing tables: {expected - tables}")
            self.assertEqual(set(self.incident_ids), {"INC-DELHI-01", "INC-CHENNAI-01", "INC-QUAKE-01"})

            idx = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_one_active_mission_per_vehicle'"
            ).fetchone()
            self.assertIsNotNone(idx)
        finally:
            conn.close()

    def test_02_geographic_accuracy_and_provenance(self):
        conn = get_connection(self.db_path)
        try:
            for inc_id in self.incident_ids:
                locs = {
                    r["id"]: r
                    for r in conn.execute("SELECT * FROM locations WHERE incident_id = ?", (inc_id,)).fetchall()
                }
                self.assertEqual(len(locs), 14)
                for loc in locs.values():
                    self.assertTrue(-90.0 <= loc["lat"] <= 90.0)
                    self.assertTrue(-180.0 <= loc["lng"] <= 180.0)
                    self.assertTrue(loc["geom_wkt"].startswith("POINT("))
                    self.assertEqual(loc["coord_source"], "documented_city_landmark")
                    self.assertEqual(loc["occupancy_source"], "simulated")

                roads = conn.execute("SELECT * FROM road_segments WHERE incident_id = ?", (inc_id,)).fetchall()
                self.assertEqual(len(roads), 27)
                for rd in roads:
                    u = locs[rd["from_id"]]
                    v = locs[rd["to_id"]]
                    expected_km = round(max(0.8, haversine_km(u["lat"], u["lng"], v["lat"], v["lng"]) * ROAD_TORTUOSITY), 2)
                    self.assertAlmostEqual(rd["distance_km"], expected_km, places=2)
                    self.assertEqual(rd["network_source"], "local_test_corridor")
                    coords = json.loads(rd["geometry_json"])
                    self.assertEqual(len(coords), 2)
        finally:
            conn.close()

    def test_03_persistence_across_app_restart(self):
        inc_id = "INC-DELHI-01"
        conn1 = get_connection(self.db_path)
        try:
            with transaction(conn1):
                conn1.execute("UPDATE incidents SET tick = 42, sim_minutes = 515.5 WHERE id = ?", (inc_id,))
                restock_depot(conn1, inc_id, "N1", {"water": 111})
                msn_id = assign_vehicle_mission(
                    conn1,
                    incident_id=inc_id,
                    vehicle_id="TRK-01",
                    depot_id="N1",
                    shelter_id="S1",
                    supply_type="water",
                    quantity=50,
                    route_nodes=["N1", "S1"],
                    route_edges=["E1"],
                    route_coords=[[77.1025, 28.7041], [77.2392, 28.6384]],
                    distance_km=18.2,
                    eta_minutes=22,
                    safety_score=95,
                    reason="Restart persistence test",
                )
        finally:
            conn1.close()

        # Simulate full application restart: re-run ensure_default_incidents and open fresh connection
        reloaded_ids = ensure_default_incidents(self.db_path)
        self.assertEqual(set(reloaded_ids), {"INC-DELHI-01", "INC-CHENNAI-01", "INC-QUAKE-01"})

        conn2 = get_connection(self.db_path)
        try:
            inc = conn2.execute("SELECT tick, sim_minutes FROM incidents WHERE id = ?", (inc_id,)).fetchone()
            self.assertEqual(inc["tick"], 42)
            self.assertAlmostEqual(inc["sim_minutes"], 515.5)

            inv = conn2.execute(
                "SELECT available_qty, reserved_qty FROM depot_inventory WHERE incident_id = ? AND depot_id = 'N1' AND supply_type = 'water'",
                (inc_id,),
            ).fetchone()
            # Initial 420 + 111 restock - 50 reserved = 481 available, 50 reserved
            self.assertEqual(inv["available_qty"], 481)
            self.assertEqual(inv["reserved_qty"], 50)

            msn = conn2.execute("SELECT status, quantity FROM missions WHERE id = ?", (msn_id,)).fetchone()
            self.assertEqual(msn["status"], "ACTIVE")
            self.assertEqual(msn["quantity"], 50)
        finally:
            conn2.close()

    def test_04_check_constraints_enforced(self):
        conn = get_connection(self.db_path)
        try:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "UPDATE depot_inventory SET available_qty = -1 WHERE incident_id = 'INC-DELHI-01' AND depot_id = 'N1' AND supply_type = 'water'"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "UPDATE road_segments SET status = 'invalid_status' WHERE incident_id = 'INC-DELHI-01' AND id = 'E1'"
                )
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "INSERT INTO locations (id, incident_id, name, kind, lat, lng, geom_wkt, elevation, coord_source) VALUES ('BAD', 'INC-DELHI-01', 'Bad', 'depot', 120.0, 77.0, 'POINT(77 120)', 'mid', 'test')"
                )
        finally:
            conn.close()

    def test_05_prevent_over_allocation_and_double_booking(self):
        inc_id = "INC-DELHI-01"
        conn = get_connection(self.db_path)
        try:
            # 1) Over-allocation fails and rolls back
            with self.assertRaises(InsufficientStockError):
                with transaction(conn):
                    reserve_depot_stock(conn, inc_id, "N1", "medical", 9999)

            row = conn.execute(
                "SELECT available_qty, reserved_qty FROM depot_inventory WHERE incident_id = ? AND depot_id = 'N1' AND supply_type = 'medical'",
                (inc_id,),
            ).fetchone()
            self.assertEqual(row["available_qty"], 65)
            self.assertEqual(row["reserved_qty"], 0)

            # 2) Assign valid mission to TRK-01
            with transaction(conn):
                assign_vehicle_mission(
                    conn,
                    incident_id=inc_id,
                    vehicle_id="TRK-01",
                    depot_id="N1",
                    shelter_id="S1",
                    supply_type="medical",
                    quantity=30,
                    route_nodes=["N1", "S1"],
                    route_edges=["E1"],
                    route_coords=[[77.1025, 28.7041], [77.2392, 28.6384]],
                    distance_km=18.2,
                    eta_minutes=20,
                    safety_score=94,
                )

            # 3) Double-booking TRK-01 fails and rolls back stock reservation
            with self.assertRaises(ConflictError):
                with transaction(conn):
                    assign_vehicle_mission(
                        conn,
                        incident_id=inc_id,
                        vehicle_id="TRK-01",
                        depot_id="N1",
                        shelter_id="S3",
                        supply_type="medical",
                        quantity=20,
                        route_nodes=["N1", "S3"],
                        route_edges=["E3"],
                        route_coords=[[77.1025, 28.7041], [77.2100, 28.5672]],
                        distance_km=19.0,
                        eta_minutes=24,
                        safety_score=90,
                    )

            row_after = conn.execute(
                "SELECT available_qty, reserved_qty FROM depot_inventory WHERE incident_id = ? AND depot_id = 'N1' AND supply_type = 'medical'",
                (inc_id,),
            ).fetchone()
            self.assertEqual(row_after["available_qty"], 35)
            self.assertEqual(row_after["reserved_qty"], 30)
        finally:
            conn.close()

    def test_06_mission_cancel_and_complete_lifecycle(self):
        inc_id = "INC-DELHI-01"
        conn = get_connection(self.db_path)
        try:
            # Cancel mission releases reserved stock back to available
            with transaction(conn):
                msn1 = assign_vehicle_mission(
                    conn, inc_id, "TRK-01", "N1", "S1", "water", 80,
                    ["N1", "S1"], ["E1"], [[77.1025, 28.7041], [77.2392, 28.6384]], 18.2, 20, 95,
                )
            with transaction(conn):
                res = cancel_mission(conn, inc_id, msn1)
            self.assertEqual(res["released_qty"], 80)

            inv1 = conn.execute(
                "SELECT available_qty, reserved_qty FROM depot_inventory WHERE incident_id = ? AND depot_id = 'N1' AND supply_type = 'water'",
                (inc_id,),
            ).fetchone()
            self.assertEqual(inv1["available_qty"], 420)
            self.assertEqual(inv1["reserved_qty"], 0)

            veh1 = conn.execute("SELECT status FROM vehicles WHERE incident_id = ? AND id = 'TRK-01'", (inc_id,)).fetchone()
            self.assertEqual(veh1["status"], "IDLE")

            # Complete mission consumes reserved stock and satisfies shelter demand
            with transaction(conn):
                msn2 = assign_vehicle_mission(
                    conn, inc_id, "TRK-01", "N1", "S1", "water", 60,
                    ["N1", "S1"], ["E1"], [[77.1025, 28.7041], [77.2392, 28.6384]], 18.2, 20, 95,
                )
            with transaction(conn):
                done = complete_mission(conn, inc_id, msn2)
            self.assertEqual(done["delivered_qty"], 60)

            inv2 = conn.execute(
                "SELECT available_qty, reserved_qty FROM depot_inventory WHERE incident_id = ? AND depot_id = 'N1' AND supply_type = 'water'",
                (inc_id,),
            ).fetchone()
            self.assertEqual(inv2["available_qty"], 360)
            self.assertEqual(inv2["reserved_qty"], 0)

            dem = conn.execute(
                "SELECT needed_qty, fulfilled_qty FROM shelter_demands WHERE incident_id = ? AND shelter_id = 'S1' AND supply_type = 'water'",
                (inc_id,),
            ).fetchone()
            self.assertEqual(dem["fulfilled_qty"], 60)
            self.assertEqual(dem["needed_qty"], 35)  # 95 - 60

            logs = conn.execute(
                "SELECT COUNT(*) AS c FROM activity_logs WHERE incident_id = ?", (inc_id,)
            ).fetchone()
            self.assertGreaterEqual(logs["c"], 3)
        finally:
            conn.close()

    def test_07_concurrent_stock_reservation_race(self):
        inc_id = "INC-DELHI-01"
        # N1 medical has 65 units; launch 2 threads each trying to reserve 50 units concurrently
        results = []
        barrier = threading.Barrier(2)

        def worker():
            c = get_connection(self.db_path)
            try:
                barrier.wait()
                try:
                    with transaction(c):
                        reserve_depot_stock(c, inc_id, "N1", "medical", 50)
                    results.append("OK")
                except InsufficientStockError:
                    results.append("INSUFFICIENT")
            finally:
                c.close()

        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        self.assertEqual(sorted(results), ["INSUFFICIENT", "OK"])
        conn = get_connection(self.db_path)
        try:
            inv = conn.execute(
                "SELECT available_qty, reserved_qty FROM depot_inventory WHERE incident_id = ? AND depot_id = 'N1' AND supply_type = 'medical'",
                (inc_id,),
            ).fetchone()
            self.assertEqual(inv["available_qty"], 15)
            self.assertEqual(inv["reserved_qty"], 50)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
