/**
 * Regional Topology, Scenarios, Suppliers, Demand Zones, and Multi-Modal Fleet Data
 * Coordinate space: 1000 x 620 SVG viewBox
 */
window.SwarmData = (() => {
  const SUPPLY_TYPES = {
    water: { label: "Water", unit: "L", color: "#38bdf8" },
    medical: { label: "Medical", unit: "kits", color: "#f43f5e" },
    food: { label: "Food", unit: "packs", color: "#10b981" },
    power: { label: "Power", unit: "gens", color: "#f59e0b" }
  };

  const NODES = [
    { id: "N1", name: "Central Port Depot", type: "depot", x: 120, y: 120, elevation: "mid" },
    { id: "N2", name: "Highland MedHub", type: "depot", x: 470, y: 80, elevation: "high" },
    { id: "N3", name: "East Valley Agro", type: "depot", x: 860, y: 130, elevation: "high" },
    { id: "N4", name: "South Industrial Grid", type: "depot", x: 160, y: 515, elevation: "low" },

    { id: "J1", name: "North Crossway", type: "junction", x: 295, y: 185, elevation: "mid" },
    { id: "J2", name: "Central River Bridge", type: "junction", x: 495, y: 295, elevation: "low", isBridge: true },
    { id: "J3", name: "East Ridge Pass", type: "junction", x: 705, y: 225, elevation: "high" },
    { id: "J4", name: "Delta Lowland", type: "junction", x: 350, y: 420, elevation: "low" },
    { id: "J5", name: "Bayfront Causeway", type: "junction", x: 675, y: 435, elevation: "low", isBridge: true },

    { id: "S1", name: "Metro General Hospital", type: "shelter", x: 310, y: 85, population: 1200, elevation: "mid" },
    { id: "S2", name: "Riverside Relief Camp", type: "shelter", x: 525, y: 460, population: 2400, elevation: "low" },
    { id: "S3", name: "Harbor Trauma Clinic", type: "shelter", x: 115, y: 310, population: 850, elevation: "low" },
    { id: "S4", name: "Eastgate Civic Shelter", type: "shelter", x: 875, y: 365, population: 1900, elevation: "mid" },
    { id: "S5", name: "Summit School Hub", type: "shelter", x: 820, y: 535, population: 1450, elevation: "high" }
  ];

  const EDGES = [
    { id: "E1", from: "N1", to: "S1", distanceKm: 16, elevation: "mid", hasBridge: false },
    { id: "E2", from: "N1", to: "J1", distanceKm: 18, elevation: "mid", hasBridge: false },
    { id: "E3", from: "N1", to: "S3", distanceKm: 19, elevation: "low", hasBridge: false },
    { id: "E4", from: "S1", to: "N2", distanceKm: 15, elevation: "high", hasBridge: false },
    { id: "E5", from: "S1", to: "J1", distanceKm: 11, elevation: "mid", hasBridge: false },
    { id: "E6", from: "N2", to: "J1", distanceKm: 20, elevation: "mid", hasBridge: false },
    { id: "E7", from: "N2", to: "J3", distanceKm: 26, elevation: "high", hasBridge: false },
    { id: "E8", from: "N2", to: "J2", distanceKm: 21, elevation: "mid", hasBridge: true },
    { id: "E9", from: "J1", to: "J2", distanceKm: 22, elevation: "low", hasBridge: true },
    { id: "E10", from: "J1", to: "S3", distanceKm: 21, elevation: "low", hasBridge: false },
    { id: "E11", from: "S3", to: "N4", distanceKm: 22, elevation: "low", hasBridge: false },
    { id: "E12", from: "S3", to: "J4", distanceKm: 24, elevation: "low", hasBridge: false },
    { id: "E13", from: "N4", to: "J4", distanceKm: 20, elevation: "low", hasBridge: false },
    { id: "E14", from: "J4", to: "J2", distanceKm: 19, elevation: "low", hasBridge: true },
    { id: "E15", from: "J4", to: "S2", distanceKm: 18, elevation: "low", hasBridge: false },
    { id: "E16", from: "J2", to: "S2", distanceKm: 17, elevation: "low", hasBridge: false },
    { id: "E17", from: "J2", to: "J3", distanceKm: 21, elevation: "mid", hasBridge: false },
    { id: "E18", from: "J2", to: "J5", distanceKm: 23, elevation: "low", hasBridge: true },
    { id: "E19", from: "N3", to: "J3", distanceKm: 18, elevation: "high", hasBridge: false },
    { id: "E20", from: "N3", to: "S4", distanceKm: 24, elevation: "mid", hasBridge: false },
    { id: "E21", from: "J3", to: "S4", distanceKm: 21, elevation: "mid", hasBridge: false },
    { id: "E22", from: "J3", to: "J5", distanceKm: 22, elevation: "mid", hasBridge: false },
    { id: "E23", from: "S2", to: "J5", distanceKm: 15, elevation: "low", hasBridge: true },
    { id: "E24", from: "S2", to: "S5", distanceKm: 31, elevation: "mid", hasBridge: false },
    { id: "E25", from: "J5", to: "S4", distanceKm: 20, elevation: "mid", hasBridge: false },
    { id: "E26", from: "J5", to: "S5", distanceKm: 17, elevation: "high", hasBridge: false },
    { id: "E27", from: "S4", to: "S5", distanceKm: 19, elevation: "high", hasBridge: false }
  ];

  const SCENARIOS = {
    cyclone: {
      id: "cyclone",
      name: "Coastal Cyclone & Flash Flood",
      description: "Severe storm surge sweeping inland from the southwest lowlands; critical demand at Riverside Camp and Metro General.",
      initialBlockedEdges: ["E18"],
      initialFloodedEdges: ["E14", "E15"],
      storms: [
        { id: "ST1", name: "Cyclone Vayu Core", x: 375, y: 405, radius: 112, vx: 6.5, vy: -3.2, intensity: 0.88 },
        { id: "ST2", name: "Outer Squall Band", x: 640, y: 430, radius: 85, vx: -4.0, vy: -2.0, intensity: 0.62 }
      ],
      depots: {
        N1: { water: 420, medical: 60, food: 340, power: 18 },
        N2: { water: 160, medical: 190, food: 120, power: 10 },
        N3: { water: 360, medical: 70, food: 480, power: 16 },
        N4: { water: 280, medical: 55, food: 210, power: 34 }
      },
      shelters: {
        S1: { water: 90, medical: 85, food: 40, power: 4, criticalTag: "ICU Oxygen & Trauma" },
        S2: { water: 220, medical: 50, food: 180, power: 10, criticalTag: "Flooded Lowland Camp" },
        S3: { water: 110, medical: 65, food: 70, power: 5, criticalTag: "Dialysis Backup Needed" },
        S4: { water: 140, medical: 30, food: 150, power: 6, criticalTag: "Evacuee Overflow" },
        S5: { water: 60, medical: 25, food: 90, power: 4, criticalTag: "High-Ground Shelter" }
      }
    },
    earthquake: {
      id: "earthquake",
      name: "Seismic Quake & Bridge Collapse",
      description: "Major river bridges fractured across the central basin; aerial drone corridor and highland detours critical.",
      initialBlockedEdges: ["E8", "E9", "E18", "E23"],
      initialFloodedEdges: [],
      storms: [
        { id: "ST1", name: "Aftershock Dust & Rain Cell", x: 520, y: 245, radius: 82, vx: 3.0, vy: 2.5, intensity: 0.55 }
      ],
      depots: {
        N1: { water: 390, medical: 80, food: 310, power: 20 },
        N2: { water: 180, medical: 220, food: 140, power: 12 },
        N3: { water: 320, medical: 90, food: 430, power: 15 },
        N4: { water: 250, medical: 65, food: 190, power: 30 }
      },
      shelters: {
        S1: { water: 80, medical: 105, food: 50, power: 6, criticalTag: "Mass Casualty Triage" },
        S2: { water: 170, medical: 65, food: 160, power: 8, criticalTag: "Isolated South Basin" },
        S3: { water: 130, medical: 70, food: 90, power: 6, criticalTag: "Structural Power Loss" },
        S4: { water: 120, medical: 40, food: 130, power: 7, criticalTag: "Field Clinic Active" },
        S5: { water: 95, medical: 45, food: 110, power: 5, criticalTag: "Secondary Triage Hub" }
      }
    },
    monsoon: {
      id: "monsoon",
      name: "Multi-Zone Monsoon Surge",
      description: "Twin storm systems saturating lowland roads; amphibious vehicles & depot load-balancing required.",
      initialBlockedEdges: ["E14"],
      initialFloodedEdges: ["E3", "E10", "E11", "E15", "E16"],
      storms: [
        { id: "ST1", name: "West Monsoon Cell", x: 220, y: 310, radius: 115, vx: 5.2, vy: 1.5, intensity: 0.82 },
        { id: "ST2", name: "East Basin Deluge", x: 690, y: 350, radius: 100, vx: -4.8, vy: -1.8, intensity: 0.78 }
      ],
      depots: {
        N1: { water: 450, medical: 75, food: 350, power: 14 },
        N2: { water: 210, medical: 175, food: 160, power: 14 },
        N3: { water: 400, medical: 80, food: 500, power: 18 },
        N4: { water: 240, medical: 50, food: 220, power: 28 }
      },
      shelters: {
        S1: { water: 70, medical: 70, food: 60, power: 4, criticalTag: "Pediatric Ward Priority" },
        S2: { water: 240, medical: 60, food: 200, power: 9, criticalTag: "Submerged Approach Roads" },
        S3: { water: 140, medical: 75, food: 100, power: 7, criticalTag: "Cut Off By Lowland Surge" },
        S4: { water: 130, medical: 45, food: 140, power: 6, criticalTag: "Regional Staging Hub" },
        S5: { water: 85, medical: 35, food: 95, power: 5, criticalTag: "Power Grid Unstable" }
      }
    }
  };

  function createInitialFleet() {
    return [
      {
        id: "TRK-01",
        name: "Heavy Truck Alpha",
        kind: "truck",
        capacity: 120,
        speedKmh: 58,
        homeNode: "N1",
        currentNode: "N1",
        x: 120,
        y: 120,
        status: "IDLE",
        mission: null
      },
      {
        id: "TRK-02",
        name: "Heavy Truck Bravo",
        kind: "truck",
        capacity: 120,
        speedKmh: 58,
        homeNode: "N3",
        currentNode: "N3",
        x: 860,
        y: 130,
        status: "IDLE",
        mission: null
      },
      {
        id: "AMP-01",
        name: "Amphibious 4x4 Hydra",
        kind: "amphibious",
        capacity: 75,
        speedKmh: 44,
        homeNode: "N4",
        currentNode: "N4",
        x: 160,
        y: 515,
        status: "IDLE",
        mission: null
      },
      {
        id: "DRN-01",
        name: "Med-Cargo Drone Eagle",
        kind: "drone",
        capacity: 30,
        speedKmh: 105,
        homeNode: "N2",
        currentNode: "N2",
        x: 470,
        y: 80,
        status: "IDLE",
        mission: null
      },
      {
        id: "DRN-02",
        name: "Med-Cargo Drone Falcon",
        kind: "drone",
        capacity: 30,
        speedKmh: 105,
        homeNode: "N3",
        currentNode: "N3",
        x: 860,
        y: 130,
        status: "IDLE",
        mission: null
      }
    ];
  }

  return {
    SUPPLY_TYPES,
    NODES,
    EDGES,
    SCENARIOS,
    createInitialFleet
  };
})();
