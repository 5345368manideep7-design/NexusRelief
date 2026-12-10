# AEGIS-SWARM — 6-Slide Hackathon Pitch Outline & Judge Q&A

## Slide 1: Title & Hook
- **Title**: AEGIS-SWARM — Autonomous Emergency Response & Supply Chain Logistics
- **One-liner**: *"When floods or earthquakes break roads mid-delivery, our 5-agent AI swarm reroutes multi-modal relief fleets in real time."*

## Slide 2: The Problem
- Disasters destroy bridges, flood roads, and shift demand every minute.
- Manual dispatch sheets double-book limited depot stock or send heavy trucks into flooded corridors.
- Result: Critical hospitals and shelters run out of medical kits, clean water, and backup power.

## Slide 3: Our Solution — 5-Agent Collaborative Swarm
1. **Weather & Hazard Sentinel** — Tracks storm cells & dynamically flags flooded low-elevation roads.
2. **Demand Triage Agent** — Scores shelters/hospitals (`0–100`) by population, medical urgency, and pending needs.
3. **Inventory & Supplier Scout** — Scans regional depots & locks exact stock to prevent double-allocation.
4. **Route & Reroute Pathfinder** — Runs hazard-weighted Dijkstra routing per vehicle type.
5. **Fleet Dispatch Coordinator** — Matches Trucks, Amphibious 4x4s, and Cargo Drones and executes **live mid-route reroutes**.

## Slide 4: Why It's Different (Tech Highlights)
- **Multi-Modal Fleet**: Heavy Trucks (bulk), Amphibious 4x4s (shallow flood corridors), Cargo Drones (bypass collapsed bridges).
- **Explainable Swarm Bus**: Every agent message (`From -> To`, safety score, ETA) is visible and auditable.
- **Zero-Failure Demo Architecture**: Works 100% offline deterministically + supports optional live Gemini tactical briefings.

## Slide 5: Live Demo (Walkthrough)
- Show active vehicles moving across the map.
- Click a road under a moving truck (or hit **⚡ Inject Road Hazard**) to trigger an instant mid-route detour.
- Switch to **Seismic Quake & Bridge Collapse** to show Drones bypassing fractured river bridges.

## Slide 6: Real-World Deployment & Next Steps
- Plug in live OpenWeatherMap alerts, OpenStreetMap/OSRM road graphs, and vehicle GPS webhooks.
- Deployable for NDMA / state disaster control rooms and NGO relief networks.

---

## Likely Judge Questions & Crisp Answers
- **Q: Is the AI actually deciding routes or is it hardcoded?**
  - *A*: Real graph routing! `js/routing.js` runs weighted Dijkstra across our 14-node, 27-edge network every time a road floods or collapses, factoring in vehicle capabilities and storm overlap.
- **Q: What happens if two shelters need medical kits from the same depot?**
  - *A*: `DemandTriage` scores urgency (`medical` weighted highest), and `InventoryScout` decrements/locks stock at dispatch time while tracking in-transit cargo so two vehicles never over-deliver or double-count stock.
- **Q: Does it need internet to work?**
  - *A*: No—the entire 5-agent swarm and command parser run locally, with an optional Gemini API key setting for natural-language executive briefings.
