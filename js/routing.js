/**
 * Dynamic Safe-Path Routing Engine (Dijkstra + Storm-Aware Aerial Routing)
 */
window.SwarmRouting = (() => {
  function dist(ax, ay, bx, by) {
    return Math.hypot(bx - ax, by - ay);
  }

  // Minimum distance from point (px, py) to segment (ax, ay)-(bx, by)
  function pointToSegmentDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return dist(px, py, ax, ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    return dist(px, py, ax + t * dx, ay + t * dy);
  }

  function edgeStormExposure(edge, nodesById, storms) {
    const a = nodesById[edge.from];
    const b = nodesById[edge.to];
    let maxExposure = 0;
    for (const s of storms) {
      const d = pointToSegmentDist(s.x, s.y, a.x, a.y, b.x, b.y);
      if (d < s.radius) {
        const proximity = 1 - d / s.radius;
        const exp = proximity * s.intensity;
        if (exp > maxExposure) maxExposure = exp;
      }
    }
    return maxExposure;
  }

  function getEdgeCostForVehicle(edge, vehicleKind, nodesById, storms) {
    const stormRisk = edgeStormExposure(edge, nodesById, storms);

    if (vehicleKind === "drone") {
      // Drones bypass road blocks & floods, only slowed by severe storm cores
      const a = nodesById[edge.from];
      const b = nodesById[edge.to];
      const airDistKm = dist(a.x, a.y, b.x, b.y) * 0.08;
      if (stormRisk > 0.78) {
        return { passable: true, cost: airDistKm * 2.4, risk: stormRisk };
      }
      return { passable: true, cost: airDistKm * (1 + stormRisk * 0.5), risk: stormRisk };
    }

    if (edge.status === "blocked") {
      return { passable: false, cost: Infinity, risk: 1 };
    }

    if (edge.status === "flooded") {
      if (vehicleKind === "truck") {
        return { passable: false, cost: Infinity, risk: 0.95 };
      }
      if (vehicleKind === "amphibious") {
        return {
          passable: true,
          cost: edge.distanceKm * (1.45 + stormRisk * 0.6),
          risk: Math.max(0.45, stormRisk)
        };
      }
    }

    // Clear road, slight caution multiplier if storm nearby
    return {
      passable: true,
      cost: edge.distanceKm * (1 + stormRisk * 0.4),
      risk: stormRisk
    };
  }

  /**
   * Computes optimal safe route from startNodeId to targetNodeId using Dijkstra.
   */
  function findSafeRoute(startNodeId, targetNodeId, vehicleKind, state) {
    if (startNodeId === targetNodeId) {
      return {
        reachable: true,
        path: [startNodeId],
        edgeIds: [],
        totalDistanceKm: 0,
        estimatedMinutes: 0,
        safetyScore: 100
      };
    }

    const { nodesById, edges, storms } = state;

    // For drones, allow direct hop if no severe storm sits between start & target
    if (vehicleKind === "drone") {
      const a = nodesById[startNodeId];
      const b = nodesById[targetNodeId];
      const directDistKm = Math.round(dist(a.x, a.y, b.x, b.y) * 0.085 * 10) / 10;
      let maxStorm = 0;
      for (const s of storms) {
        const d = pointToSegmentDist(s.x, s.y, a.x, a.y, b.x, b.y);
        if (d < s.radius * 0.85) {
          maxStorm = Math.max(maxStorm, (1 - d / s.radius) * s.intensity);
        }
      }
      if (maxStorm < 0.72) {
        const speedKmh = 105 * (1 - maxStorm * 0.25);
        return {
          reachable: true,
          path: [startNodeId, targetNodeId],
          edgeIds: ["AERIAL_DIRECT"],
          totalDistanceKm: directDistKm,
          estimatedMinutes: Math.max(2, Math.round((directDistKm / speedKmh) * 60)),
          safetyScore: Math.round((1 - maxStorm * 0.4) * 100)
        };
      }
    }

    // Build adjacency list
    const adj = {};
    for (const id of Object.keys(nodesById)) adj[id] = [];

    for (const edge of edges) {
      const evalRes = getEdgeCostForVehicle(edge, vehicleKind, nodesById, storms);
      if (!evalRes.passable) continue;
      adj[edge.from].push({ to: edge.to, edge, ...evalRes });
      adj[edge.to].push({ to: edge.from, edge, ...evalRes });
    }

    const distMap = {};
    const prev = {};
    const prevEdge = {};
    const visited = new Set();

    for (const id of Object.keys(nodesById)) distMap[id] = Infinity;
    distMap[startNodeId] = 0;

    while (true) {
      let u = null;
      let best = Infinity;
      for (const id of Object.keys(nodesById)) {
        if (!visited.has(id) && distMap[id] < best) {
          best = distMap[id];
          u = id;
        }
      }
      if (!u || u === targetNodeId) break;
      visited.add(u);

      for (const neighbor of adj[u]) {
        if (visited.has(neighbor.to)) continue;
        const alt = distMap[u] + neighbor.cost;
        if (alt < distMap[neighbor.to]) {
          distMap[neighbor.to] = alt;
          prev[neighbor.to] = u;
          prevEdge[neighbor.to] = neighbor;
        }
      }
    }

    if (distMap[targetNodeId] === Infinity) {
      return {
        reachable: false,
        path: [],
        edgeIds: [],
        totalDistanceKm: Infinity,
        estimatedMinutes: Infinity,
        safetyScore: 0
      };
    }

    const path = [];
    const edgeIds = [];
    let totalDistanceKm = 0;
    let riskSum = 0;
    let curr = targetNodeId;

    while (curr) {
      path.unshift(curr);
      if (prevEdge[curr]) {
        edgeIds.unshift(prevEdge[curr].edge.id);
        totalDistanceKm += prevEdge[curr].edge.distanceKm;
        riskSum += prevEdge[curr].risk;
      }
      curr = prev[curr];
    }

    const baseSpeed = vehicleKind === "truck" ? 58 : vehicleKind === "amphibious" ? 44 : 105;
    const avgRisk = edgeIds.length ? riskSum / edgeIds.length : 0;
    const effectiveSpeed = baseSpeed * (1 - avgRisk * 0.3);
    const estimatedMinutes = Math.max(3, Math.round((totalDistanceKm / effectiveSpeed) * 60));
    const safetyScore = Math.max(35, Math.round((1 - avgRisk * 0.65) * 100));

    return {
      reachable: true,
      path,
      edgeIds,
      totalDistanceKm: Math.round(totalDistanceKm * 10) / 10,
      estimatedMinutes,
      safetyScore
    };
  }

  function isRemainingPathSafe(mission, vehicleKind, state) {
    if (!mission || !mission.edgeIds || mission.edgeIds[0] === "AERIAL_DIRECT") return true;
    for (let i = mission.segmentIndex; i < mission.edgeIds.length; i++) {
      const edge = state.edgesById[mission.edgeIds[i]];
      if (!edge) continue;
      const check = getEdgeCostForVehicle(edge, vehicleKind, state.nodesById, state.storms);
      if (!check.passable) return false;
    }
    return true;
  }

  return {
    dist,
    edgeStormExposure,
    findSafeRoute,
    isRemainingPathSafe
  };
})();
