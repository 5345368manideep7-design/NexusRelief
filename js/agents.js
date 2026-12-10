/**
 * Collaborative Multi-Agent Swarm Engine
 * Agents: WeatherSentinel, DemandTriage, InventoryScout, RoutePathfinder, FleetCoordinator
 */
window.SwarmAgents = (() => {
  const AGENT_DEFS = [
    { id: "WeatherSentinel", label: "Weather & Hazard Sentinel", category: "HAZARD" },
    { id: "DemandTriage", label: "Demand Triage Agent", category: "TRIAGE" },
    { id: "InventoryScout", label: "Inventory & Supplier Scout", category: "INVENTORY" },
    { id: "RoutePathfinder", label: "Route & Reroute Pathfinder", category: "ROUTE" },
    { id: "FleetCoordinator", label: "Fleet Dispatch Coordinator", category: "DISPATCH" }
  ];

  function emitBus(state, from, to, category, message) {
    const entry = {
      id: ++state.msgSeq,
      tick: state.tick,
      timeStr: formatSimClock(state.simMinutes),
      from,
      to,
      category,
      message
    };
    state.busLog.unshift(entry);
    if (state.busLog.length > 90) state.busLog.pop();

    if (state.agentStates[from]) {
      state.agentStates[from].status = "ACTIVE";
      state.agentStates[from].lastTask = message;
      state.agentStates[from].pulseUntil = state.tick + 3;
    }
  }

  function formatSimClock(totalMinutes) {
    const h = Math.floor(totalMinutes / 60) % 24;
    const m = Math.floor(totalMinutes % 60);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  // 1. Weather & Hazard Sentinel Agent
  function runWeatherSentinel(state) {
    let newHazardDetected = false;

    for (const storm of state.storms) {
      storm.x += storm.vx * 0.35;
      storm.y += storm.vy * 0.35;

      // Bounce gently within map bounds
      if (storm.x < 90 || storm.x > 910) storm.vx *= -1;
      if (storm.y < 80 || storm.y > 540) storm.vy *= -1;
    }

    for (const edge of state.edges) {
      const exp = window.SwarmRouting.edgeStormExposure(edge, state.nodesById, state.storms);
      edge.weatherRisk = exp;

      // Dynamic storm-induced flash flooding on low-elevation roads
      if (!edge.manualLock) {
        if (edge.elevation === "low" && exp > 0.56 && edge.status === "clear") {
          edge.status = "flooded";
          newHazardDetected = true;
          emitBus(
            state,
            "WeatherSentinel",
            "RoutePathfinder",
            "HAZARD",
            `Flash flood detected on ${edge.id} (${state.nodesById[edge.from].name} ↔ ${state.nodesById[edge.to].name}). Marking impassable for heavy trucks.`
          );
        } else if (edge.elevation === "low" && exp < 0.22 && edge.status === "flooded" && state.tick > 0 && state.tick % 8 === 0) {
          edge.status = "clear";
          emitBus(
            state,
            "WeatherSentinel",
            "FleetCoordinator",
            "HAZARD",
            `Floodwaters receding on ${edge.id} (${state.nodesById[edge.from].name} ↔ ${state.nodesById[edge.to].name}). Road reopened.`
          );
        }
      }
    }

    if (newHazardDetected) {
      rerouteImpactedVehicles(state);
    }
  }

  // Called immediately whenever weather OR manual user click changes road status
  function rerouteImpactedVehicles(state) {
    for (const v of state.fleet) {
      if (!v.mission || v.status === "IDLE") continue;
      const safe = window.SwarmRouting.isRemainingPathSafe(v.mission, v.kind, state);
      if (!safe) {
        const currentAnchor = v.mission.path[v.mission.segmentIndex] || v.currentNode;
        const target = v.mission.targetNode;
        const newRoute = window.SwarmRouting.findSafeRoute(currentAnchor, target, v.kind, state);

        if (newRoute.reachable) {
          v.mission.path = newRoute.path;
          v.mission.edgeIds = newRoute.edgeIds;
          v.mission.segmentIndex = 0;
          v.mission.segmentProgress = 0;
          v.mission.etaMinutes = newRoute.estimatedMinutes;
          v.mission.safetyScore = newRoute.safetyScore;
          v.status = "REROUTING";
          state.metrics.reroutesSaved += 1;

          const pathNames = newRoute.path.map((id) => state.nodesById[id].name.split(" ")[0]).join(" → ");
          emitBus(
            state,
            "RoutePathfinder",
            "FleetCoordinator",
            "ROUTE",
            `LIVE REROUTE for ${v.id} (${v.name}) avoiding hazard! New safe path: ${pathNames} (Safety ${newRoute.safetyScore}%, ETA ${newRoute.estimatedMinutes}m).`
          );
        } else {
          // Ground vehicle completely cut off -> abort & release stock so drone/amphibious can take over
          emitBus(
            state,
            "RoutePathfinder",
            "FleetCoordinator",
            "HAZARD",
            `${v.id} blocked with no ground detour to ${state.nodesById[target].name}. Returning cargo to reserve & requesting Drone/Amphibious handoff!`
          );
          const depotStock = state.depots[v.mission.depotId];
          if (depotStock) depotStock[v.mission.supplyType] += v.mission.amount;
          v.status = "IDLE";
          v.mission = null;
          v.currentNode = currentAnchor;
          v.x = state.nodesById[currentAnchor].x;
          v.y = state.nodesById[currentAnchor].y;
        }
      }
    }
  }

  // Compute pending incoming amount already en-route to a shelter for a given supplyType
  function getInTransitAmount(state, shelterId, supplyType) {
    let sum = 0;
    for (const v of state.fleet) {
      if (v.mission && v.mission.shelterId === shelterId && v.mission.supplyType === supplyType) {
        sum += v.mission.amount;
      }
    }
    return sum;
  }

  // 2. Demand Triage Agent -> 3. Inventory Scout -> 4. Route Pathfinder -> 5. Fleet Coordinator
  function coordinateSwarmDispatches(state) {
    const idleVehicles = state.fleet.filter((v) => v.status === "IDLE");
    if (idleVehicles.length === 0) return;

    // Build prioritized list of shelter-resource needs
    const needs = [];
    for (const shelterNode of state.nodes.filter((n) => n.type === "shelter")) {
      const demand = state.shelters[shelterNode.id];
      const priorityBoost = state.priorityBoosts[shelterNode.id] || 0;

      for (const type of Object.keys(window.SwarmData.SUPPLY_TYPES)) {
        const remainingNeed = demand[type] - getInTransitAmount(state, shelterNode.id, type);
        if (remainingNeed <= 0) continue;

        const typeWeight = type === "medical" ? 2.4 : type === "power" ? 2.0 : type === "water" ? 1.35 : 1.1;
        const popFactor = (shelterNode.population || 1000) / 1000;
        const urgency = Math.min(100, Math.round(remainingNeed * typeWeight * 0.42 + popFactor * 14 + priorityBoost));

        needs.push({
          shelterId: shelterNode.id,
          shelterName: shelterNode.name,
          supplyType: type,
          neededAmount: remainingNeed,
          urgency
        });
      }
    }

    needs.sort((a, b) => b.urgency - a.urgency);
    if (needs.length === 0) return;

    // Try matching top urgent needs to available vehicles & depots
    for (const need of needs) {
      const available = state.fleet.filter((v) => v.status === "IDLE");
      if (available.length === 0) break;

      // Score candidate (vehicle + depot) combinations
      let bestPlan = null;

      for (const vehicle of available) {
        // Drones prioritize critical medical/power or smaller urgent payloads
        const maxCarry = Math.min(need.neededAmount, vehicle.capacity);
        if (maxCarry <= 0) continue;

        for (const depotNode of state.nodes.filter((n) => n.type === "depot")) {
          const depotInv = state.depots[depotNode.id];
          const availStock = depotInv[need.supplyType] || 0;
          if (availStock < 4) continue;

          const dispatchQty = Math.min(maxCarry, availStock);

          // Route 1: Vehicle current position -> Depot (if not already there)
          const legToDepot = window.SwarmRouting.findSafeRoute(vehicle.currentNode, depotNode.id, vehicle.kind, state);
          if (!legToDepot.reachable) continue;

          // Route 2: Depot -> Shelter
          const legToShelter = window.SwarmRouting.findSafeRoute(depotNode.id, need.shelterId, vehicle.kind, state);
          if (!legToShelter.reachable) continue;

          const totalMinutes = legToDepot.estimatedMinutes + legToShelter.estimatedMinutes;
          const avgSafety = Math.round((legToDepot.safetyScore + legToShelter.safetyScore) / 2);

          // Suitability score: fast ETA, high safety, good capacity match, drone bonus for medical
          let score = 200 - totalMinutes * 1.4 + avgSafety * 0.5 + dispatchQty * 0.35;
          if (vehicle.kind === "drone" && (need.supplyType === "medical" || need.supplyType === "power")) {
            score += 38;
          }
          if (vehicle.kind === "truck" && (need.supplyType === "water" || need.supplyType === "food")) {
            score += 24;
          }

          if (!bestPlan || score > bestPlan.score) {
            bestPlan = {
              score,
              vehicle,
              depotId: depotNode.id,
              depotName: depotNode.name,
              dispatchQty,
              legToDepot,
              legToShelter,
              totalMinutes,
              avgSafety
            };
          }
        }
      }

      if (!bestPlan) continue;

      // Execute multi-agent consensus & dispatch
      const { vehicle, depotId, depotName, dispatchQty, legToDepot, legToShelter, totalMinutes, avgSafety } = bestPlan;

      // Lock inventory
      state.depots[depotId][need.supplyType] -= dispatchQty;

      // Emit collaborative agent dialogue
      emitBus(
        state,
        "DemandTriage",
        "InventoryScout",
        "TRIAGE",
        `SOS Priority [${need.urgency}/100]: ${need.shelterName} requires ${dispatchQty} ${window.SwarmData.SUPPLY_TYPES[need.supplyType].unit} of ${need.supplyType.toUpperCase()}.`
      );

      emitBus(
        state,
        "InventoryScout",
        "RoutePathfinder",
        "INVENTORY",
        `Reserved ${dispatchQty} ${need.supplyType} at ${depotName} (remaining: ${state.depots[depotId][need.supplyType]}). Requesting safe corridor.`
      );

      const startAtDepot = vehicle.currentNode === depotId;
      const firstLeg = startAtDepot ? legToShelter : legToDepot;
      const pathPreview = legToShelter.path.map((id) => state.nodesById[id].name.split(" ")[0]).join(" → ");

      emitBus(
        state,
        "RoutePathfinder",
        "FleetCoordinator",
        "ROUTE",
        `Safe path verified for ${vehicle.kind.toUpperCase()} (${pathPreview}) | Safety: ${avgSafety}%, Total ETA: ${totalMinutes}m.`
      );

      vehicle.status = startAtDepot ? "DELIVERING" : "TO_DEPOT";
      vehicle.mission = {
        shelterId: need.shelterId,
        shelterName: need.shelterName,
        depotId,
        depotName,
        supplyType: need.supplyType,
        amount: dispatchQty,
        phase: startAtDepot ? "TO_SHELTER" : "TO_DEPOT",
        targetNode: startAtDepot ? need.shelterId : depotId,
        path: firstLeg.path,
        edgeIds: firstLeg.edgeIds,
        segmentIndex: 0,
        segmentProgress: 0,
        etaMinutes: totalMinutes,
        safetyScore: avgSafety,
        queuedLeg: legToShelter,
        reason: `Urgency ${need.urgency}/100 · Safety ${avgSafety}% · ${vehicle.kind.toUpperCase()} optimal match`
      };

      emitBus(
        state,
        "FleetCoordinator",
        vehicle.id,
        "DISPATCH",
        `Dispatched ${vehicle.id} (${vehicle.name}) with ${dispatchQty} ${need.supplyType} → ${need.shelterName}.`
      );
    }
  }

  // Advance moving vehicles along their graph paths
  function advanceFleet(state, dtFactor) {
    for (const v of state.fleet) {
      if (!v.mission || v.status === "IDLE") continue;

      const m = v.mission;
      if (m.path.length < 2 || m.segmentIndex >= m.path.length - 1) {
        completeMissionPhase(state, v);
        continue;
      }

      const fromId = m.path[m.segmentIndex];
      const toId = m.path[m.segmentIndex + 1];
      const fromNode = state.nodesById[fromId];
      const toNode = state.nodesById[toId];

      const pixelLen = Math.max(20, window.SwarmRouting.dist(fromNode.x, fromNode.y, toNode.x, toNode.y));
      const speedPx = (v.speedKmh * 1.45) * dtFactor;
      const step = speedPx / pixelLen;

      m.segmentProgress += step;
      if (m.segmentProgress >= 1) {
        v.currentNode = toId;
        v.x = toNode.x;
        v.y = toNode.y;
        m.segmentIndex += 1;
        m.segmentProgress = 0;

        if (m.segmentIndex >= m.path.length - 1) {
          completeMissionPhase(state, v);
        }
      } else {
        v.x = fromNode.x + (toNode.x - fromNode.x) * m.segmentProgress;
        v.y = fromNode.y + (toNode.y - fromNode.y) * m.segmentProgress;
        if (v.status === "REROUTING" && (m.segmentIndex > 0 || m.segmentProgress > 0.25)) {
          v.status = m.phase === "TO_DEPOT" ? "TO_DEPOT" : "DELIVERING";
        }
      }
    }
  }

  function completeMissionPhase(state, v) {
    const m = v.mission;
    if (!m) return;

    if (m.phase === "TO_DEPOT") {
      // Arrived at depot -> load cargo and head to shelter
      const leg = window.SwarmRouting.findSafeRoute(m.depotId, m.shelterId, v.kind, state);
      if (!leg.reachable) {
        // Return stock and go idle
        state.depots[m.depotId][m.supplyType] += m.amount;
        v.status = "IDLE";
        v.mission = null;
        emitBus(
          state,
          "RoutePathfinder",
          "FleetCoordinator",
          "HAZARD",
          `${v.id} reached ${m.depotName}, but route to ${m.shelterName} is now severed. Stock returned to depot.`
        );
        return;
      }
      m.phase = "TO_SHELTER";
      m.targetNode = m.shelterId;
      m.path = leg.path;
      m.edgeIds = leg.edgeIds;
      m.segmentIndex = 0;
      m.segmentProgress = 0;
      m.etaMinutes = leg.estimatedMinutes;
      m.safetyScore = leg.safetyScore;
      v.status = "DELIVERING";
      v.currentNode = m.depotId;
      return;
    }

    // Arrived at shelter -> Deliver supplies!
    const shelterDemand = state.shelters[m.shelterId];
    const delivered = Math.min(m.amount, Math.max(0, shelterDemand[m.supplyType]));
    shelterDemand[m.supplyType] = Math.max(0, shelterDemand[m.supplyType] - m.amount);

    state.metrics.totalDeliveredUnits += m.amount;
    state.metrics.completedMissions += 1;
    state.metrics.etaSamples.push(m.etaMinutes);

    emitBus(
      state,
      "FleetCoordinator",
      "DemandTriage",
      "DISPATCH",
      `DELIVERED: ${v.id} unloaded ${m.amount} ${m.supplyType} at ${m.shelterName} (${delivered} applied to active SOS queue).`
    );

    v.currentNode = m.shelterId;
    v.x = state.nodesById[m.shelterId].x;
    v.y = state.nodesById[m.shelterId].y;
    v.status = "IDLE";
    v.mission = null;
  }

  // Natural Language AI Commander (Local Intent Engine + Optional Gemini Live Briefing)
  async function processCommanderPrompt(state, rawPrompt, apiKey) {
    const text = rawPrompt.trim();
    if (!text) return "Enter a command for the AI Swarm Commander.";

    const lower = text.toLowerCase();
    let localActionReply = "";

    // 1. Check Shelter Priority Boost
    for (const node of state.nodes.filter((n) => n.type === "shelter")) {
      const shortWord = node.name.toLowerCase().split(" ")[0];
      if (
        lower.includes("prioritize") ||
        lower.includes("urgent") ||
        lower.includes("boost") ||
        lower.includes("sos") ||
        lower.includes("send") ||
        lower.includes("dispatch") ||
        lower.includes("help")
      ) {
        if (lower.includes(shortWord) || lower.includes(node.id.toLowerCase())) {
          state.priorityBoosts[node.id] = (state.priorityBoosts[node.id] || 0) + 45;
          if (lower.includes("medical")) state.shelters[node.id].medical += 30;
          if (lower.includes("water")) state.shelters[node.id].water += 60;
          emitBus(
            state,
            "DemandTriage",
            "FleetCoordinator",
            "TRIAGE",
            `COMMANDER OVERRIDE: Elevated ${node.name} to CRITICAL priority (+45 triage weight).`
          );
          coordinateSwarmDispatches(state);
          localActionReply = `Swarm acknowledged: ${node.name} elevated to critical priority; Triage & Inventory agents are reallocating nearest units.`;
          break;
        }
      }
    }

    // 2. Check Hazard / Flood / Bridge Collapse command
    if (!localActionReply && (lower.includes("flood") || lower.includes("collapse") || lower.includes("block"))) {
      const targetEdge =
        state.edges.find((e) => lower.includes(e.id.toLowerCase())) ||
        state.edges.find((e) => e.hasBridge && e.status === "clear") ||
        state.edges.find((e) => e.status === "clear");
      if (targetEdge) {
        targetEdge.status = lower.includes("collapse") || lower.includes("block") ? "blocked" : "flooded";
        targetEdge.manualLock = true;
        emitBus(
          state,
          "WeatherSentinel",
          "RoutePathfinder",
          "HAZARD",
          `COMMANDER SIMULATION: ${targetEdge.id} (${state.nodesById[targetEdge.from].name} ↔ ${state.nodesById[targetEdge.to].name}) marked ${targetEdge.status.toUpperCase()}.`
        );
        rerouteImpactedVehicles(state);
        localActionReply = `Injected ${targetEdge.status} on ${targetEdge.id}. RoutePathfinder & FleetCoordinator checked all active convoys for immediate detours.`;
      } else {
        localActionReply = "All regional road corridors are already flooded or blocked; aerial drones remain active.";
      }
    }

    // 3. Status / Briefing query
    if (!localActionReply && (lower.includes("status") || lower.includes("report") || lower.includes("summary") || lower.includes("brief"))) {
      const activeCount = state.fleet.filter((v) => v.status !== "IDLE").length;
      const blockedCount = state.edges.filter((e) => e.status !== "clear").length;
      localActionReply = `Swarm Status: ${activeCount}/${state.fleet.length} units deployed, ${state.metrics.totalDeliveredUnits} relief units delivered, ${state.metrics.reroutesSaved} dynamic reroutes executed, ${blockedCount} road segments currently degraded.`;
    }

    // 4. Optional Gemini API Tactical Reasoning if user configured a key
    if (apiKey && apiKey.trim().length > 10) {
      try {
        const summaryState = {
          scenario: state.scenarioId,
          deliveredUnits: state.metrics.totalDeliveredUnits,
          reroutesSaved: state.metrics.reroutesSaved,
          degradedRoads: state.edges.filter((e) => e.status !== "clear").map((e) => `${e.id}:${e.status}`),
          activeMissions: state.fleet
            .filter((v) => v.mission)
            .map((v) => `${v.id}->${v.mission.shelterName}(${v.mission.amount} ${v.mission.supplyType})`),
          topNeeds: Object.entries(state.shelters).map(([id, d]) => ({
            shelter: state.nodesById[id].name,
            water: d.water,
            medical: d.medical,
            food: d.food,
            power: d.power
          }))
        };

        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey.trim())}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      text: `You are AEGIS-SWARM Tactical AI Coordinator. Respond in 2 concise sentences of actionable emergency logistics advice based on this live state:\n${JSON.stringify(summaryState)}\nCommander prompt: "${text}"`
                    }
                  ]
                }
              ]
            })
          }
        );

        if (resp.ok) {
          const data = await resp.json();
          const geminiText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (geminiText) {
            return (localActionReply ? localActionReply + " | " : "") + "Gemini Briefing: " + geminiText.trim();
          }
        }
      } catch (_err) {
        // Silently fall back to deterministic response so demo never fails
      }
    }

    if (localActionReply) return localActionReply;

    // Default helpful response
    return `Swarm parsed "${text}". Try: "Prioritize Metro General medical", "Collapse Central Bridge", or "Status report" (or add a Gemini API key in Settings for full LLM tactical briefings).`;
  }

  return {
    AGENT_DEFS,
    emitBus,
    runWeatherSentinel,
    rerouteImpactedVehicles,
    coordinateSwarmDispatches,
    advanceFleet,
    processCommanderPrompt
  };
})();
