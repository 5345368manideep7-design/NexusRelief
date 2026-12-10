/**
 * Simulation State & Lifecycle Controller
 */
window.SwarmSim = (() => {
  function createState(scenarioId = "cyclone") {
    const scenario = window.SwarmData.SCENARIOS[scenarioId] || window.SwarmData.SCENARIOS.cyclone;
    const nodes = window.SwarmData.NODES.map((n) => ({ ...n }));
    const nodesById = {};
    nodes.forEach((n) => (nodesById[n.id] = n));

    const edges = window.SwarmData.EDGES.map((e) => {
      let status = "clear";
      let manualLock = false;
      if (scenario.initialBlockedEdges.includes(e.id)) {
        status = "blocked";
        manualLock = true;
      } else if (scenario.initialFloodedEdges.includes(e.id)) {
        status = "flooded";
      }
      return { ...e, status, manualLock, weatherRisk: 0 };
    });

    const edgesById = {};
    edges.forEach((e) => (edgesById[e.id] = e));

    const depots = {};
    for (const [id, inv] of Object.entries(scenario.depots)) {
      depots[id] = { ...inv };
    }

    const shelters = {};
    for (const [id, dem] of Object.entries(scenario.shelters)) {
      shelters[id] = { ...dem };
    }

    const storms = scenario.storms.map((s) => ({ ...s }));
    const fleet = window.SwarmData.createInitialFleet();

    const agentStates = {};
    for (const def of window.SwarmAgents.AGENT_DEFS) {
      agentStates[def.id] = {
        ...def,
        status: "MONITORING",
        lastTask: "Scanning telemetry...",
        pulseUntil: 0
      };
    }

    const state = {
      scenarioId: scenario.id,
      scenarioName: scenario.name,
      running: true,
      speed: 1,
      tick: 0,
      simMinutes: 8 * 60, // Starts at 08:00 local emergency time
      msgSeq: 0,
      nodes,
      nodesById,
      edges,
      edgesById,
      storms,
      depots,
      shelters,
      priorityBoosts: {},
      fleet,
      agentStates,
      busLog: [],
      metrics: {
        totalDeliveredUnits: 0,
        completedMissions: 0,
        reroutesSaved: 0,
        etaSamples: []
      }
    };

    window.SwarmAgents.emitBus(
      state,
      "WeatherSentinel",
      "AllAgents",
      "HAZARD",
      `Scenario initialized: ${scenario.name}. ${scenario.storms.length} active storm system(s) tracked.`
    );

    // Run initial coordination tick immediately so map is alive on load
    window.SwarmAgents.runWeatherSentinel(state);
    window.SwarmAgents.coordinateSwarmDispatches(state);

    return state;
  }

  function stepSimulation(state) {
    if (!state.running) return;
    state.tick += 1;
    state.simMinutes += 0.5 * state.speed;

    // Reset expired active badges
    for (const ag of Object.values(state.agentStates)) {
      if (state.tick > ag.pulseUntil) {
        ag.status = "MONITORING";
      }
    }

    // Weather updates every 2 ticks
    if (state.tick % 2 === 0) {
      window.SwarmAgents.runWeatherSentinel(state);
    }

    // Move vehicles smoothly every tick
    window.SwarmAgents.advanceFleet(state, 0.08 * state.speed);

    // Swarm coordination check every 3 ticks
    if (state.tick % 3 === 0) {
      window.SwarmAgents.coordinateSwarmDispatches(state);
    }
  }

  function cycleEdgeStatus(state, edgeId) {
    const edge = state.edgesById[edgeId];
    if (!edge) return;
    const order = ["clear", "flooded", "blocked"];
    const next = order[(order.indexOf(edge.status) + 1) % order.length];
    edge.status = next;
    edge.manualLock = next !== "clear";

    const aName = state.nodesById[edge.from].name.split(" ")[0];
    const bName = state.nodesById[edge.to].name.split(" ")[0];

    window.SwarmAgents.emitBus(
      state,
      "WeatherSentinel",
      "RoutePathfinder",
      "HAZARD",
      `MANUAL OVERRIDE: Road ${edge.id} (${aName} ↔ ${bName}) set to ${next.toUpperCase()}.`
    );

    if (next !== "clear") {
      window.SwarmAgents.rerouteImpactedVehicles(state);
    } else {
      window.SwarmAgents.coordinateSwarmDispatches(state);
    }
  }

  function injectRandomHazard(state) {
    const clearEdges = state.edges.filter((e) => e.status === "clear");
    if (clearEdges.length === 0) return;

    // Prefer edges carrying active trucks first, then amphibious vehicles, so mid-route rerouting triggers reliably
    const truckEdgeIds = new Set();
    const ampEdgeIds = new Set();
    for (const v of state.fleet) {
      if (v.mission && v.mission.edgeIds && v.mission.edgeIds[0] !== "AERIAL_DIRECT") {
        for (let i = v.mission.segmentIndex; i < v.mission.edgeIds.length; i++) {
          if (v.kind === "truck") truckEdgeIds.add(v.mission.edgeIds[i]);
          else if (v.kind === "amphibious") ampEdgeIds.add(v.mission.edgeIds[i]);
        }
      }
    }

    const truckCandidates = clearEdges.filter((e) => truckEdgeIds.has(e.id));
    const ampCandidates = clearEdges.filter((e) => ampEdgeIds.has(e.id));
    const pool = truckCandidates.length > 0 ? truckCandidates : ampCandidates.length > 0 ? ampCandidates : clearEdges;
    const target = pool[Math.floor(Math.random() * pool.length)];

    // If only amphibious traffic is on this edge, simulate structural block so rerouting triggers
    const needsBlock = target.hasBridge || (truckCandidates.length === 0 && ampEdgeIds.has(target.id));
    target.status = needsBlock ? "blocked" : "flooded";
    target.manualLock = true;

    const aName = state.nodesById[target.from].name;
    const bName = state.nodesById[target.to].name;
    window.SwarmAgents.emitBus(
      state,
      "WeatherSentinel",
      "RoutePathfinder",
      "HAZARD",
      `CHAOS EVENT: ${target.status === "blocked" ? "Bridge/road structural failure" : "Sudden flash flood"} on ${target.id} (${aName} ↔ ${bName})!`
    );
    window.SwarmAgents.rerouteImpactedVehicles(state);
  }

  function triggerSosSurge(state) {
    const shelters = state.nodes.filter((n) => n.type === "shelter");
    const target = shelters[Math.floor(Math.random() * shelters.length)];
    state.shelters[target.id].medical += 45;
    state.shelters[target.id].water += 90;
    state.priorityBoosts[target.id] = (state.priorityBoosts[target.id] || 0) + 30;

    window.SwarmAgents.emitBus(
      state,
      "DemandTriage",
      "InventoryScout",
      "TRIAGE",
      `URGENT SOS SURGE at ${target.name}: +45 medical kits & +90L water requested immediately!`
    );
    window.SwarmAgents.coordinateSwarmDispatches(state);
  }

  function restockDepot(state, depotId) {
    const d = state.depots[depotId];
    if (!d) return;
    d.water += 180;
    d.medical += 60;
    d.food += 180;
    d.power += 10;

    window.SwarmAgents.emitBus(
      state,
      "InventoryScout",
      "FleetCoordinator",
      "INVENTORY",
      `Regional airlift resupplied ${state.nodesById[depotId].name} (+180 water, +60 medical, +180 food, +10 power).`
    );
    window.SwarmAgents.coordinateSwarmDispatches(state);
  }

  return {
    createState,
    stepSimulation,
    cycleEdgeStatus,
    injectRandomHazard,
    triggerSosSurge,
    restockDepot
  };
})();
