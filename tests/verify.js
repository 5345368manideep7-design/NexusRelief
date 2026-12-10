/**
 * Automated Verification Suite for AEGIS-SWARM
 * Run: node tests/verify.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

global.window = global;
require(path.join(__dirname, "..", "js", "data.js"));
require(path.join(__dirname, "..", "js", "routing.js"));
require(path.join(__dirname, "..", "js", "agents.js"));
require(path.join(__dirname, "..", "js", "simulation.js"));

// 0. Verify index.html script tags and DOM ID bindings match js/ui.js
{
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const uiCode = fs.readFileSync(path.join(__dirname, "..", "js", "ui.js"), "utf8");

  const scripts = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 5, "Expected all modular JS scripts in index.html");
  for (const rel of scripts) {
    assert.ok(fs.existsSync(path.join(__dirname, "..", rel)), `Missing script file: ${rel}`);
  }

  const idsInUi = [...new Set([...uiCode.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1]))];
  assert.ok(idsInUi.length >= 15, "Expected UI element bindings");
  for (const id of idsInUi) {
    assert.ok(html.includes(`id="${id}"`), `Missing element id="${id}" in index.html`);
  }
}

// 1. Verify Truck cannot traverse flooded edges, whereas Amphibious can
{
  const state = window.SwarmSim.createState("cyclone");
  state.edgesById["E15"].status = "flooded";
  state.edgesById["E16"].status = "flooded";
  state.edgesById["E23"].status = "flooded";
  state.edgesById["E24"].status = "flooded";

  const truckRoute = window.SwarmRouting.findSafeRoute("N1", "S2", "truck", state);
  const ampRoute = window.SwarmRouting.findSafeRoute("N1", "S2", "amphibious", state);
  const droneRoute = window.SwarmRouting.findSafeRoute("N1", "S2", "drone", state);

  assert.strictEqual(truckRoute.reachable, false, "Truck should be blocked when all paths into S2 are flooded");
  assert.strictEqual(ampRoute.reachable, true, "Amphibious 4x4 should traverse flooded roads");
  assert.strictEqual(droneRoute.reachable, true, "Drone should reach S2 aerially");
}

// 2. Verify live mid-route rerouting triggers when active edge is blocked
{
  const state = window.SwarmSim.createState("cyclone");
  const moving = state.fleet.find((v) => v.mission && v.mission.edgeIds && v.mission.edgeIds[0] !== "AERIAL_DIRECT");
  assert.ok(moving, "Expected at least one ground vehicle dispatched initially");

  const nextEdgeId = moving.mission.edgeIds[moving.mission.segmentIndex];
  const beforeReroutes = state.metrics.reroutesSaved;

  window.SwarmSim.cycleEdgeStatus(state, nextEdgeId); // clear -> flooded
  if (moving.kind === "amphibious") {
    window.SwarmSim.cycleEdgeStatus(state, nextEdgeId); // flooded -> blocked
  }

  assert.ok(
    state.metrics.reroutesSaved > beforeReroutes || moving.status === "IDLE",
    "Expected live reroute or handoff when active road is degraded"
  );
}

// 3. Verify all scenarios deliver supplies cleanly over 60 ticks
for (const scenarioId of ["cyclone", "earthquake", "monsoon"]) {
  const state = window.SwarmSim.createState(scenarioId);
  for (let i = 0; i < 60; i++) {
    if (i === 12) window.SwarmSim.injectRandomHazard(state);
    if (i === 24) window.SwarmSim.triggerSosSurge(state);
    window.SwarmSim.stepSimulation(state);
  }
  assert.ok(state.metrics.totalDeliveredUnits > 0, `Scenario ${scenarioId} should deliver supplies`);
  assert.ok(state.metrics.completedMissions > 0, `Scenario ${scenarioId} should complete missions`);
}

// 4. Verify Commander Prompt overrides shelter priority & UI render cycle executes cleanly
{
  const state = window.SwarmSim.createState("cyclone");
  window.SwarmAgents.processCommanderPrompt(state, "Prioritize Metro General medical", "").then((reply) => {
    assert.ok(reply.includes("Metro General"), "Commander should confirm Metro General priority boost");
    assert.ok((state.priorityBoosts["S1"] || 0) >= 45, "Priority boost for S1 should increase");

    // Lightweight DOM mock to exercise SwarmUI.init() and all renderers
    const elems = {};
    const makeEl = (id) => ({
      id,
      value: "cyclone",
      textContent: "",
      innerHTML: "",
      style: {},
      dataset: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, f) { if (f === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (f) { this._set.add(c); } else { this._set.delete(c); } }
      },
      setAttribute() {},
      addEventListener() {},
      appendChild() {},
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { width: 800, height: 500, left: 0, top: 0 }; }
    });
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    for (const m of html.matchAll(/id="([^"]+)"/g)) elems[m[1]] = makeEl(m[1]);

    global.document = {
      body: makeEl("body"),
      getElementById: (id) => elems[id] || (elems[id] = makeEl(id)),
      querySelectorAll: () => [],
      createElementNS: (_ns, tag) => makeEl(tag),
      addEventListener: () => {}
    };
    global.localStorage = { getItem: () => "", setItem: () => {}, removeItem: () => {} };
    let domLoadedCb = null;
    global.addEventListener = (evt, cb) => { if (evt === "DOMContentLoaded") domLoadedCb = cb; };
    global.setInterval = () => 1;
    global.clearInterval = () => {};

    require(path.join(__dirname, "..", "js", "ui.js"));
    assert.ok(domLoadedCb, "Expected DOMContentLoaded listener in js/ui.js");
    domLoadedCb();

    assert.ok(elems.kpiPending.textContent !== "0", "Pending demand KPI should populate on init");
    assert.ok(elems.floatingInspector.innerHTML.includes("AI Route Analysis"), "Floating inspector should render");
    assert.ok(elems.deliveryTimeline.innerHTML.includes("TRK-01"), "Delivery timeline should render fleet");
    assert.ok(elems.supplyCapsuleChart.innerHTML.includes("capsule-stack"), "Capsule chart should render");
    assert.ok(elems.missionBubbles.innerHTML.includes("Delivered"), "Mission bubbles SVG should render");

    console.log("ALL AEGIS-SWARM TESTS PASSED");
  });
}
