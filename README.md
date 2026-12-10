# AEGIS-SWARM — Autonomous Emergency Response & Supply Chain Logistics

An AI-powered emergency response and supply chain coordination platform built for rapid disaster relief using a **collaborative 5-agent swarm**, **dynamic hazard-aware Dijkstra routing**, and a **multi-modal fleet** (Heavy Trucks, Amphibious 4x4s, and Aerial Cargo Drones).

## Quick Start (Zero Dependencies)

Option 1 — **Instant Open**:
- Double-click `index.html` in your file explorer to launch directly in Chrome/Edge.

Option 2 — **Local Web Server** (recommended for live demos):
```powershell
python -m http.server 8080
```
Then open `http://localhost:8080` in your browser.

---

## Core Architecture (5-Agent Swarm)

1. **Weather & Hazard Sentinel (`WeatherSentinel`)**
   - Tracks moving storm cells across the region (`storms`) and evaluates storm intensity overlap with every road segment.
   - Automatically marks low-elevation flooded roads as impassable to standard trucks and emits `[HAZARD]` alerts.
2. **Demand Triage Agent (`DemandTriage`)**
   - Scores every shelter and hospital by population, medical criticality, and remaining unfulfilled demand (`[TRIAGE]`).
3. **Inventory & Supplier Scout (`InventoryScout`)**
   - Scans regional depots (`N1`–`N4`) for Water, Medical Kits, Food Rations, and Power Generators, reserving exact quantities to prevent double-allocation (`[INVENTORY]`).
4. **Route & Reroute Pathfinder (`RoutePathfinder`)**
   - Runs weighted Dijkstra pathfinding per vehicle class (`truck`, `amphibious`, `drone`) around blocked bridges, floods, and severe storm cores (`[ROUTE]`).
   - Automatically detects mid-transit hazards and computes live detours!
5. **Fleet Dispatch Coordinator (`FleetCoordinator`)**
   - Matches urgent payloads to optimal vehicles (e.g., Drones for urgent medical kits over broken bridges, Amphibious 4x4s for flooded lowlands, Heavy Trucks for bulk water/food) (`[DISPATCH]`).

---

## Project Files

- `index.html` — Command-center dashboard UI & layout
- `styles.css` — Dark tactical theme, responsive grid, KPI strip, modal
- `js/data.js` — Regional map graph (`14` nodes, `27` roads), multi-modal fleet, and 3 disaster scenarios (`cyclone`, `earthquake`, `monsoon`)
- `js/routing.js` — Real Dijkstra shortest-safe-path algorithm & storm exposure geometry
- `js/agents.js` — 5 autonomous agents, live mid-route rerouting, and AI Commander parser (+ optional Gemini API briefing)
- `js/simulation.js` — Tick engine, hazard injection, SOS surge, and depot restocking
- `js/ui.js` — Interactive SVG map renderer, tooltips, live telemetry, and event bindings

---

## 3-Minute Hackathon Demo Script

1. **Hook (20s)**: "During floods and earthquakes, static spreadsheets fail because roads collapse *while* trucks are already driving. AEGIS-SWARM solves this with 5 specialized AI agents that negotiate supplies and reroute vehicles live."
2. **Live Swarm Walkthrough (45s)**: Show the left panel (Depots & Shelters), center SVG map (storms moving, trucks/drones moving along glowing routes), and right panel (the 5 agents talking on the Swarm Consensus Bus).
3. **The "Wow" Moment — Mid-Route Chaos (60s)**:
   - Click **⚡ Inject Road Hazard** (or click directly on a road under a moving truck on the map!).
   - Point out the `[HAZARD]` alert -> `[ROUTE]` live detour -> `Dynamic Reroutes` KPI ticking up -> the vehicle visibly switching paths without crashing!
   - Switch to **Seismic Quake & Bridge Collapse** to show Aerial Drones bypassing fractured river bridges for hospital medical kits.
4. **AI Commander & Close (30s)**: Click **"Prioritize Metro General Medical"** in the AI Commander bar to show human-in-the-loop override, and summarize impact (zero API fragility, real graph optimization, multi-modal resilience).
