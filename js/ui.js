/**
 * AEGIS-SWARM — "Atlas × Aether" Daylight SaaS UI & Spatial Renderer
 * Preserves persistent SVG DOM layers for zero-flicker clicks & smooth animations.
 */
window.SwarmUI = (() => {
  let state = null;
  let busFilter = "ALL";
  let activeDrawer = "shelters";
  let selectedVehicleId = "TRK-01";
  let timerId = null;

  const SVG_NS = "http://www.w3.org/2000/svg";
  const caches = {
    depots: "",
    shelters: "",
    fleet: "",
    agents: "",
    bus: "",
    inspector: "",
    timeline: "",
    capsules: "",
    bubbles: ""
  };

  const mapRefs = {
    stormEls: [],
    edgeEls: {},
    edgeCasingEls: {},
    edgeBlockedEls: {},
    pathsLayer: null,
    shelterRings: {},
    shelterCircles: {},
    vehicleEls: {}
  };

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    return el;
  }

  function resetCaches() {
    for (const k of Object.keys(caches)) caches[k] = "";
  }

  function formatClock(totalMinutes) {
    const h = Math.floor(totalMinutes / 60) % 24;
    const m = Math.floor(totalMinutes % 60);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  function init() {
    initSessionHeader();
    state = window.SwarmSim.createState("cyclone");
    bindControls();
    initMapDom();
    renderAll();

    if (timerId) clearInterval(timerId);
    timerId = setInterval(() => {
      window.SwarmSim.stepSimulation(state);
      renderAll();
    }, 320);
  }

  async function initSessionHeader() {
    if (window.location?.protocol === "file:") return;
    const pill = document.getElementById("authUserPill");
    const logoutBtn = document.getElementById("logoutBtn");
    if (!pill || !logoutBtn || typeof fetch !== "function") return;

    try {
      const resp = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (resp.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (!resp.ok) return;
      const data = await resp.json();
      if (data && data.user) {
        pill.textContent = data.user.full_name;
        pill.style.display = "inline-flex";
        logoutBtn.style.display = "inline-flex";
        logoutBtn.addEventListener("click", async () => {
          logoutBtn.disabled = true;
          await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
          window.location.href = "/login";
        });
      }
    } catch (_err) {
      // Non-server preview fallback
    }
  }

  function reloadScenario(scenarioId) {
    state = window.SwarmSim.createState(scenarioId);
    selectedVehicleId = "TRK-01";
    resetCaches();
    switchDrawer(activeDrawer);
    initMapDom();
    renderAll();
  }

  function switchDrawer(drawerKey) {
    activeDrawer = drawerKey;
    document.querySelectorAll(".rail-btn[data-drawer]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.drawer === drawerKey);
    });

    const stage = document.getElementById("spatialStage");
    stage.classList.remove("map-expanded");

    const titleMap = {
      shelters: { title: "Relief Shelters (SOS)", count: state.nodes.filter((n) => n.type === "shelter").length },
      depots: { title: "Regional Depots", count: state.nodes.filter((n) => n.type === "depot").length },
      fleet: { title: "Multi-Modal Fleet", count: state.fleet.length }
    };
    const meta = titleMap[drawerKey] || titleMap.shelters;
    document.getElementById("drawerTitleText").textContent = meta.title;
    document.getElementById("drawerCountPill").textContent = meta.count;

    document.getElementById("sheltersList").style.display = drawerKey === "shelters" ? "flex" : "none";
    document.getElementById("depotsList").style.display = drawerKey === "depots" ? "flex" : "none";
    document.getElementById("fleetList").style.display = drawerKey === "fleet" ? "flex" : "none";
  }

  function bindControls() {
    // Top segmented pill view switcher
    document.querySelectorAll(".nav-pill[data-view-tab]").forEach((pill) => {
      pill.addEventListener("click", () => {
        document.querySelectorAll(".nav-pill[data-view-tab]").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        document.body.setAttribute("data-view", pill.dataset.viewTab);
        if (pill.dataset.viewTab === "supply") {
          switchDrawer("depots");
        }
      });
    });

    // Left icon rail drawer switcher
    document.querySelectorAll(".rail-btn[data-drawer]").forEach((btn) => {
      btn.addEventListener("click", () => switchDrawer(btn.dataset.drawer));
    });

    document.getElementById("toggleDrawerBtn").addEventListener("click", () => {
      document.getElementById("spatialStage").classList.toggle("map-expanded");
    });

    document.getElementById("scenarioSelect").addEventListener("change", (e) => {
      reloadScenario(e.target.value);
    });

    document.getElementById("togglePlayBtn").addEventListener("click", () => {
      state.running = !state.running;
      renderTopBar();
    });

    document.querySelectorAll(".speed-btn[data-speed]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.speed = Number(btn.dataset.speed);
        renderTopBar();
      });
    });

    document.getElementById("injectHazardBtn").addEventListener("click", () => {
      window.SwarmSim.injectRandomHazard(state);
      renderAll();
    });

    document.getElementById("sosSurgeBtn").addEventListener("click", () => {
      window.SwarmSim.triggerSosSurge(state);
      renderAll();
    });

    document.getElementById("quickAirliftBtn").addEventListener("click", () => {
      // Find depot with lowest total stock and airlift it
      const depotNodes = state.nodes.filter((n) => n.type === "depot");
      let lowest = depotNodes[0];
      let minSum = Infinity;
      for (const n of depotNodes) {
        const d = state.depots[n.id];
        const sum = d.water + d.medical + d.food + d.power;
        if (sum < minSum) {
          minSum = sum;
          lowest = n;
        }
      }
      if (lowest) {
        window.SwarmSim.restockDepot(state, lowest.id);
        renderAll();
      }
    });

    document.getElementById("resetBtn").addEventListener("click", () => {
      const sc = document.getElementById("scenarioSelect").value;
      reloadScenario(sc);
    });

    document.querySelectorAll(".filter-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        busFilter = pill.dataset.filter;
        document.querySelectorAll(".filter-pill").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        caches.bus = "";
        renderMessageBus();
      });
    });

    // AI Commander Input
    const cmdInput = document.getElementById("commanderInput");
    const cmdBtn = document.getElementById("commanderSendBtn");
    const runCmd = async () => {
      const prompt = cmdInput.value.trim();
      if (!prompt) return;
      const replyEl = document.getElementById("commanderReply");
      replyEl.style.display = "block";
      replyEl.textContent = "Swarm coordinating response...";
      const key = localStorage.getItem("aegis_gemini_key") || "";
      const reply = await window.SwarmAgents.processCommanderPrompt(state, prompt, key);
      replyEl.textContent = reply;
      cmdInput.value = "";
      renderAll();
    };

    cmdBtn.addEventListener("click", runCmd);
    cmdInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") runCmd();
    });

    document.querySelectorAll(".chip[data-prompt]").forEach((chip) => {
      chip.addEventListener("click", () => {
        cmdInput.value = chip.dataset.prompt;
        runCmd();
      });
    });

    // Settings Modal
    const modal = document.getElementById("settingsModal");
    const keyInput = document.getElementById("geminiKeyInput");
    document.getElementById("openSettingsBtn").addEventListener("click", () => {
      keyInput.value = localStorage.getItem("aegis_gemini_key") || "";
      modal.classList.add("open");
    });
    document.getElementById("closeSettingsBtn").addEventListener("click", () => {
      modal.classList.remove("open");
    });
    document.getElementById("saveSettingsBtn").addEventListener("click", () => {
      const val = keyInput.value.trim();
      if (val) localStorage.setItem("aegis_gemini_key", val);
      else localStorage.removeItem("aegis_gemini_key");
      modal.classList.remove("open");
      renderTopBar();
    });
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.classList.remove("open");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && modal.classList.contains("open")) {
        modal.classList.remove("open");
      }
    });
  }

  function renderAll() {
    renderTopBar();
    renderHeroAndKpis();
    renderShelters();
    renderDepots();
    renderFleetList();
    renderFloatingInspector();
    renderDeliveryTimeline();
    renderSupplyCapsuleChart();
    renderMissionBubbles();
    renderAgents();
    renderMessageBus();
    updateMapDom();
  }

  function renderTopBar() {
    const pill = document.getElementById("liveStatusPill");
    const toggleBtn = document.getElementById("togglePlayBtn");
    if (state.running) {
      pill.classList.remove("paused");
      pill.innerHTML = `<span class="pulse-dot"></span> Live Swarm`;
      toggleBtn.textContent = "Pause";
    } else {
      pill.classList.add("paused");
      pill.innerHTML = `<span class="pulse-dot"></span> Paused`;
      toggleBtn.textContent = "Resume";
    }

    document.querySelectorAll(".speed-btn[data-speed]").forEach((btn) => {
      btn.classList.toggle("active-speed", Number(btn.dataset.speed) === state.speed);
    });

    const hasKey = Boolean(localStorage.getItem("aegis_gemini_key"));
    document.getElementById("openSettingsBtn").textContent = hasKey ? "AI: Gemini Live" : "AI: Autonomous";
  }

  function renderHeroAndKpis() {
    let pendingNeeds = 0;
    for (const s of Object.values(state.shelters)) {
      pendingNeeds += s.water + s.medical + s.food + s.power;
    }

    const activeVehicles = state.fleet.filter((v) => v.status !== "IDLE").length;
    const clearRoads = state.edges.filter((e) => e.status === "clear").length;
    const networkHealth = Math.round((clearRoads / state.edges.length) * 100);
    const disruptionPct = Math.min(100, Math.max(15, 100 - networkHealth + (pendingNeeds > 400 ? 25 : 10)));

    const avgEta = state.metrics.etaSamples.length
      ? Math.round(state.metrics.etaSamples.reduce((a, b) => a + b, 0) / state.metrics.etaSamples.length)
      : "--";

    document.getElementById("simClockChip").textContent = `🕒 ${formatClock(state.simMinutes)} · ${state.scenarioName}`;
    document.getElementById("networkHealthChip").textContent = `🛣️ ${networkHealth}% Corridors Passable`;
    document.getElementById("heroScenarioBadge").textContent =
      state.scenarioId === "earthquake"
        ? "Seismic Corridor Ops"
        : state.scenarioId === "monsoon"
        ? "Monsoon Surge Ops"
        : "Cyclone Relief Ops";

    const scenarioMeta = window.SwarmData.SCENARIOS[state.scenarioId];
    document.getElementById("heroNarrative").textContent = scenarioMeta ? scenarioMeta.description : "";

    document.getElementById("severityGaugeFill").style.height = `${disruptionPct}%`;
    document.getElementById("kpiDelivered").textContent = state.metrics.totalDeliveredUnits;
    document.getElementById("kpiMissions").textContent = `${state.metrics.completedMissions} completed`;
    document.getElementById("kpiReroutes").textContent = state.metrics.reroutesSaved;
    document.getElementById("kpiNetwork").textContent = `${networkHealth}% passable`;
    document.getElementById("kpiEta").textContent = avgEta === "--" ? "Avg ETA --" : `Avg ETA ${avgEta}m`;
    document.getElementById("kpiPending").textContent = pendingNeeds;
    document.getElementById("kpiFleet").textContent = `${activeVehicles}/${state.fleet.length} active`;
  }

  function renderShelters() {
    const container = document.getElementById("sheltersList");
    const shelterNodes = state.nodes.filter((n) => n.type === "shelter");

    const html = shelterNodes
      .map((node) => {
        const d = state.shelters[node.id];
        const totalNeed = d.water + d.medical + d.food + d.power;
        const incoming = state.fleet.filter((v) => v.mission && v.mission.shelterId === node.id);

        let badgeClass = "badge-safe";
        let badgeLabel = "Stabilized";
        if (d.medical >= 50 || totalNeed >= 260) {
          badgeClass = "badge-critical";
          badgeLabel = "Critical";
        } else if (totalNeed >= 120) {
          badgeClass = "badge-high";
          badgeLabel = "Urgent";
        } else if (totalNeed > 0) {
          badgeClass = "badge-normal";
          badgeLabel = "Active";
        }

        return `
          <div class="saas-card">
            <div class="saas-card-top">
              <div>
                <div class="saas-card-title">${escapeHtml(node.name)}</div>
                <div class="saas-card-sub">Pop ${node.population} · ${escapeHtml(d.criticalTag)}</div>
              </div>
              <span class="badge ${badgeClass}">${badgeLabel}</span>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:10px;font-size:12px;color:var(--ink-secondary);margin-bottom:9px">
              <span>💧 ${d.water}L</span>
              <span>🩺 ${d.medical}</span>
              <span>🍞 ${d.food}</span>
              <span>⚡ ${d.power}</span>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px">
              <span style="color:var(--cobalt);font-weight:600">${
                incoming.length ? `Inbound: ${incoming.map((v) => v.id).join(", ")}` : totalNeed > 0 ? "Queued for dispatch" : "All supplies fulfilled"
              }</span>
              <button class="btn btn-orange-soft btn-sm" data-sos="${node.id}">+ SOS</button>
            </div>
          </div>`;
      })
      .join("");

    if (html === caches.shelters) return;
    caches.shelters = html;
    container.innerHTML = html;

    container.querySelectorAll("[data-sos]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.sos;
        state.shelters[id].medical += 35;
        state.shelters[id].water += 75;
        state.priorityBoosts[id] = (state.priorityBoosts[id] || 0) + 25;
        window.SwarmAgents.emitBus(
          state,
          "DemandTriage",
          "InventoryScout",
          "TRIAGE",
          `Manual SOS requested at ${state.nodesById[id].name} (+35 medical, +75L water).`
        );
        window.SwarmAgents.coordinateSwarmDispatches(state);
        renderAll();
      });
    });
  }

  function renderDepots() {
    const container = document.getElementById("depotsList");
    const depotNodes = state.nodes.filter((n) => n.type === "depot");

    const html = depotNodes
      .map((node) => {
        const inv = state.depots[node.id];
        const bars = Object.entries(window.SwarmData.SUPPLY_TYPES)
          .map(([k, meta]) => {
            const maxVal = k === "power" ? 40 : k === "medical" ? 240 : 500;
            const pct = Math.min(100, Math.round((inv[k] / maxVal) * 100));
            const barColor =
              k === "water" ? "#2563eb" : k === "medical" ? "#7c3aed" : k === "food" ? "#f59e0b" : "#f97316";
            return `
              <div>
                <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--ink-secondary);margin-bottom:3px">
                  <span>${meta.label}</span><strong style="color:var(--ink-primary)">${inv[k]}</strong>
                </div>
                <div class="progress-track">
                  <div class="progress-fill" style="width:${pct}%;background:${barColor}"></div>
                </div>
              </div>`;
          })
          .join("");

        return `
          <div class="saas-card">
            <div class="saas-card-top">
              <div>
                <div class="saas-card-title">${escapeHtml(node.name)}</div>
                <div class="saas-card-sub">Hub ${node.id} · ${node.elevation} elevation</div>
              </div>
              <button class="btn btn-emerald-soft btn-sm" data-restock="${node.id}">+ Airlift</button>
            </div>
            <div class="supply-mini-grid">${bars}</div>
          </div>`;
      })
      .join("");

    if (html === caches.depots) return;
    caches.depots = html;
    container.innerHTML = html;

    container.querySelectorAll("[data-restock]").forEach((btn) => {
      btn.addEventListener("click", () => {
        window.SwarmSim.restockDepot(state, btn.dataset.restock);
        renderAll();
      });
    });
  }

  function renderFleetList() {
    const container = document.getElementById("fleetList");
    const html = state.fleet
      .map((v) => {
        const badgeCls =
          v.status === "REROUTING"
            ? "badge-critical"
            : v.status === "DELIVERING"
            ? "badge-safe"
            : v.status === "TO_DEPOT"
            ? "badge-normal"
            : "badge-violet";

        let detail = `Standby at ${state.nodesById[v.currentNode].name}`;
        let pct = 0;
        if (v.mission) {
          const m = v.mission;
          detail = `${m.amount} ${m.supplyType} → ${m.shelterName} · ETA ${m.etaMinutes}m`;
          const totalSegs = Math.max(1, m.path.length - 1);
          pct = Math.min(100, Math.round(((m.segmentIndex + m.segmentProgress) / totalSegs) * 100));
        }

        const fill = v.kind === "drone" ? "#7c3aed" : v.kind === "amphibious" ? "#10b981" : "#2563eb";

        return `
          <div class="saas-card ${selectedVehicleId === v.id ? "selected-card" : ""}" data-select-vehicle="${v.id}" style="cursor:pointer">
            <div class="saas-card-top">
              <div>
                <div class="saas-card-title">${escapeHtml(v.id)} · ${escapeHtml(v.name)}</div>
                <div class="saas-card-sub">${escapeHtml(detail)}</div>
              </div>
              <span class="badge ${badgeCls}">${v.status}</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${pct}%;background:${fill}"></div>
            </div>
          </div>`;
      })
      .join("");

    if (html === caches.fleet) return;
    caches.fleet = html;
    container.innerHTML = html;

    container.querySelectorAll("[data-select-vehicle]").forEach((card) => {
      card.addEventListener("click", () => {
        selectedVehicleId = card.dataset.selectVehicle;
        caches.fleet = "";
        renderFleetList();
        renderFloatingInspector();
        renderDeliveryTimeline();
      });
    });
  }

  // Floating Top-Right Map Card (Ref #2 AI Route Analysis Card)
  function renderFloatingInspector() {
    const el = document.getElementById("floatingInspector");
    const focused =
      state.fleet.find((v) => v.id === selectedVehicleId) ||
      state.fleet.find((v) => v.mission) ||
      state.fleet[0];

    if (!focused) return;
    const m = focused.mission;
    const avatarBg = focused.kind === "drone" ? "#7c3aed" : focused.kind === "amphibious" ? "#10b981" : "#2563eb";
    const icon = focused.kind === "drone" ? "🛸" : focused.kind === "amphibious" ? "🚙" : "🚛";

    const activeAgents = Object.values(state.agentStates).filter((a) => a.status === "ACTIVE").length;

    const html = `
      <div class="inspector-body">
        <div class="inspector-top">
          <span class="inspector-title">AI Route Analysis</span>
          <span class="badge ${focused.status === "REROUTING" ? "badge-critical" : m ? "badge-normal" : "badge-violet"}">${focused.status}</span>
        </div>
        <div class="inspector-vehicle-badge">
          <div class="vehicle-avatar" style="background:${avatarBg}">${icon}</div>
          <div>
            <div style="font-weight:700;font-size:12.5px;color:var(--ink-primary)">${escapeHtml(focused.id)} · ${escapeHtml(focused.name)}</div>
            <div style="font-size:11px;color:var(--ink-muted)">Cap ${focused.capacity}u · ${focused.speedKmh} km/h</div>
          </div>
        </div>
        <div class="inspector-rows">
          <div class="inspector-row"><span>Origin Hub</span><strong>${escapeHtml(m ? m.depotName : state.nodesById[focused.currentNode].name)}</strong></div>
          <div class="inspector-row"><span>Destination</span><strong>${escapeHtml(m ? m.shelterName : "Awaiting Triage")}</strong></div>
          <div class="inspector-row"><span>Cargo</span><strong>${m ? `${m.amount} ${m.supplyType}` : "Empty"}</strong></div>
          <div class="inspector-row"><span>Route Safety / ETA</span><strong>${m ? `${m.safetyScore}% · ${m.etaMinutes}m` : "--"}</strong></div>
        </div>
      </div>
      <div class="inspector-blue-bar">
        <span>Swarm Pulse (${activeAgents}/5 acting)</span>
        <div class="inspector-mini-pills">
          <span class="mini-pill">${state.metrics.reroutesSaved} Detours</span>
          <span class="mini-pill">${state.fleet.filter((v) => v.mission).length} En Route</span>
        </div>
      </div>
    `;

    if (html === caches.inspector) return;
    caches.inspector = html;
    el.innerHTML = html;
  }

  // Bottom Horizontal Fleet Dispatch Timeline (Ref #2 Delivery Timeline)
  function renderDeliveryTimeline() {
    const el = document.getElementById("deliveryTimeline");
    const html = state.fleet
      .map((v) => {
        const m = v.mission;
        const isSel = v.id === selectedVehicleId;
        const dotColor = v.kind === "drone" ? "#7c3aed" : v.kind === "amphibious" ? "#10b981" : "#2563eb";
        return `
          <div class="timeline-stop ${isSel ? "active-stop" : ""}" data-tl-vehicle="${v.id}">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span style="font-weight:700;font-size:12.5px;color:var(--ink-primary)">
                <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${dotColor};margin-right:5px"></span>${escapeHtml(v.id)}
              </span>
              <span class="badge ${v.status === "REROUTING" ? "badge-critical" : m ? "badge-normal" : "badge-safe"}" style="font-size:10px">${v.status}</span>
            </div>
            <div style="font-size:11.5px;color:var(--ink-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">
              ${m ? `${m.depotName.split(" ")[0]} → ${m.shelterName.split(" ")[0]} (${m.amount} ${m.supplyType})` : `Standby @ ${state.nodesById[v.currentNode].name.split(" ")[0]}`}
            </div>
          </div>`;
      })
      .join("");

    if (html === caches.timeline) return;
    caches.timeline = html;
    el.innerHTML = html;

    el.querySelectorAll("[data-tl-vehicle]").forEach((card) => {
      card.addEventListener("click", () => {
        selectedVehicleId = card.dataset.tlVehicle;
        caches.timeline = "";
        caches.fleet = "";
        renderDeliveryTimeline();
        renderFleetList();
        renderFloatingInspector();
      });
    });
  }

  // Boostboard-Inspired Rounded Stacked Capsule Chart for Regional Depots
  function renderSupplyCapsuleChart() {
    const el = document.getElementById("supplyCapsuleChart");
    const depotNodes = state.nodes.filter((n) => n.type === "depot");

    const html = depotNodes
      .map((n) => {
        const inv = state.depots[n.id];
        const total = Math.max(1, inv.water + inv.medical + inv.food + inv.power);
        const hScale = Math.min(98, Math.max(36, Math.round((total / 1100) * 98)));

        const wH = Math.max(8, Math.round((inv.water / total) * hScale));
        const mH = Math.max(8, Math.round((inv.medical / total) * hScale));
        const fH = Math.max(8, Math.round((inv.food / total) * hScale));
        const pH = Math.max(6, Math.round((inv.power / total) * hScale));

        return `
          <div class="capsule-col" title="${escapeHtml(n.name)}: ${total} total units">
            <span style="font-size:11px;font-weight:700;color:var(--ink-muted)">${total}</span>
            <div class="capsule-stack">
              <div class="capsule-seg seg-water" style="height:${wH}px"></div>
              <div class="capsule-seg seg-food" style="height:${fH}px"></div>
              <div class="capsule-seg seg-med" style="height:${mH}px"></div>
              <div class="capsule-seg seg-power" style="height:${pH}px"></div>
            </div>
            <span class="capsule-label">${escapeHtml(n.name.split(" ")[0])}</span>
          </div>`;
      })
      .join("");

    if (html === caches.capsules) return;
    caches.capsules = html;
    el.innerHTML = html;
  }

  // Boostboard-Inspired Proportional Bubbles SVG
  function renderMissionBubbles() {
    const svg = document.getElementById("missionBubbles");
    const delivered = state.metrics.completedMissions;
    const enRoute = state.fleet.filter((v) => v.mission).length;
    const reroutes = state.metrics.reroutesSaved;

    const sig = `${delivered}-${enRoute}-${reroutes}`;
    if (sig === caches.bubbles) return;
    caches.bubbles = sig;

    svg.innerHTML = `
      <circle cx="92" cy="60" r="46" fill="#fbbf24" opacity="0.92"></circle>
      <text x="92" y="57" text-anchor="middle" font-size="22" font-weight="700" fill="#111827">${delivered}</text>
      <text x="92" y="74" text-anchor="middle" font-size="10" font-weight="700" fill="#78350f">Delivered</text>

      <circle cx="52" cy="112" r="34" fill="#f97316" opacity="0.95"></circle>
      <text x="52" y="110" text-anchor="middle" font-size="18" font-weight="700" fill="#ffffff">${enRoute}</text>
      <text x="52" y="124" text-anchor="middle" font-size="9.5" font-weight="600" fill="#ffedd5">En Route</text>

      <circle cx="122" cy="118" r="27" fill="#7c3aed" opacity="0.94"></circle>
      <text x="122" y="117" text-anchor="middle" font-size="15" font-weight="700" fill="#ffffff">${reroutes}</text>
      <text x="122" y="129" text-anchor="middle" font-size="9" font-weight="600" fill="#ede9fe">Detours</text>
    `;
  }

  function renderAgents() {
    const container = document.getElementById("agentsGrid");
    const html = Object.values(state.agentStates)
      .map((ag) => {
        const isActive = ag.status === "ACTIVE";
        const badgeCls =
          ag.category === "HAZARD"
            ? "badge-critical"
            : ag.category === "TRIAGE"
            ? "badge-high"
            : ag.category === "INVENTORY"
            ? "badge-safe"
            : ag.category === "ROUTE"
            ? "badge-violet"
            : "badge-normal";
        return `
          <div class="agent-row-card ${isActive ? "active-agent" : ""}">
            <div style="min-width:0">
              <div class="agent-name">${escapeHtml(ag.id)}</div>
              <div class="agent-desc">${escapeHtml(ag.lastTask)}</div>
            </div>
            <span class="badge ${badgeCls}">${isActive ? "Acting" : "Ready"}</span>
          </div>`;
      })
      .join("");

    if (html === caches.agents) return;
    caches.agents = html;
    container.innerHTML = html;
  }

  function renderMessageBus() {
    const container = document.getElementById("busLog");
    const filtered = state.busLog.filter((m) => busFilter === "ALL" || m.category === busFilter);
    const html = filtered
      .slice(0, 35)
      .map(
        (m) => `
        <div class="bus-item type-${m.category}">
          <div class="bus-item-head">
            <span class="bus-item-route">${escapeHtml(m.from)} → ${escapeHtml(m.to)}</span>
            <span>${m.timeStr} · ${m.category}</span>
          </div>
          <div class="bus-item-text">${escapeHtml(m.message)}</div>
        </div>`
      )
      .join("");

    if (html === caches.bus) return;
    caches.bus = html;
    container.innerHTML = html;
  }

  function showTooltip(evt, html) {
    const tt = document.getElementById("mapTooltip");
    const wrap = document.getElementById("mapWrap").getBoundingClientRect();
    tt.innerHTML = html;
    tt.style.display = "block";
    tt.style.left = `${Math.min(wrap.width - 250, Math.max(10, evt.clientX - wrap.left + 14))}px`;
    tt.style.top = `${Math.min(wrap.height - 100, Math.max(10, evt.clientY - wrap.top + 14))}px`;
  }

  function hideTooltip() {
    document.getElementById("mapTooltip").style.display = "none";
  }

  function initMapDom() {
    const svg = document.getElementById("tacticalMap");
    svg.innerHTML = "";
    mapRefs.stormEls = [];
    mapRefs.edgeEls = {};
    mapRefs.edgeCasingEls = {};
    mapRefs.edgeBlockedEls = {};
    mapRefs.shelterRings = {};
    mapRefs.shelterCircles = {};
    mapRefs.vehicleEls = {};

    // Architectural daylight grid & soft topographic elevation contours
    const bgLayer = svgEl("g", { class: "non-interactive" });
    for (let x = 80; x < 1000; x += 90) {
      bgLayer.appendChild(svgEl("line", { x1: x, y1: 0, x2: x, y2: 620, stroke: "#eceff5", "stroke-width": "1" }));
    }
    for (let y = 70; y < 620; y += 90) {
      bgLayer.appendChild(svgEl("line", { x1: 0, y1: y, x2: 1000, y2: y, stroke: "#eceff5", "stroke-width": "1" }));
    }
    // Soft pale-blue river band
    bgLayer.appendChild(
      svgEl("path", {
        d: "M 0 365 Q 250 325, 495 345 T 1000 390",
        fill: "none",
        stroke: "#dbeafe",
        "stroke-width": "34",
        "stroke-linecap": "round"
      })
    );
    bgLayer.appendChild(
      svgEl("path", {
        d: "M 0 365 Q 250 325, 495 345 T 1000 390",
        fill: "none",
        stroke: "#bfdbfe",
        "stroke-width": "2",
        "stroke-dasharray": "8 6"
      })
    );
    svg.appendChild(bgLayer);

    // 1. Storm Cells Layer (Soft Coral/Amber Daylight Radar)
    const stormsLayer = svgEl("g", { class: "non-interactive" });
    for (const s of state.storms) {
      const g = svgEl("g");
      const outer = svgEl("circle", {
        cx: s.x,
        cy: s.y,
        r: s.radius,
        fill: "rgba(239, 68, 68, 0.08)",
        stroke: "rgba(239, 68, 68, 0.42)",
        "stroke-width": "1.6",
        "stroke-dasharray": "6 4"
      });
      const inner = svgEl("circle", {
        cx: s.x,
        cy: s.y,
        r: s.radius * 0.52,
        fill: "rgba(249, 115, 22, 0.1)"
      });
      const label = svgEl("text", {
        x: s.x,
        y: s.y - s.radius + 16,
        fill: "#b91c1c",
        "font-size": "10.5",
        "font-weight": "700",
        "text-anchor": "middle"
      });
      label.textContent = `${s.name} (${Math.round(s.intensity * 100)}%)`;
      g.appendChild(outer);
      g.appendChild(inner);
      g.appendChild(label);
      stormsLayer.appendChild(g);
      mapRefs.stormEls.push({ outer, inner, label });
    }
    svg.appendChild(stormsLayer);

    // 2. Road Network Edges (Crisp White Casing + Colored Corridor)
    const edgesLayer = svgEl("g");
    const blockedBadgesLayer = svgEl("g", { class: "non-interactive" });

    for (const edge of state.edges) {
      const a = state.nodesById[edge.from];
      const b = state.nodesById[edge.to];

      const casing = svgEl("line", {
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        stroke: "#ffffff",
        "stroke-width": "7",
        "stroke-linecap": "round",
        class: "non-interactive"
      });
      edgesLayer.appendChild(casing);
      mapRefs.edgeCasingEls[edge.id] = casing;

      const line = svgEl("line", {
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        "stroke-linecap": "round",
        class: "road-edge"
      });

      line.addEventListener("click", () => {
        window.SwarmSim.cycleEdgeStatus(state, edge.id);
        renderAll();
      });

      line.addEventListener("mousemove", (evt) => {
        showTooltip(
          evt,
          `<strong>Road ${edge.id}</strong> (${escapeHtml(a.name)} ↔ ${escapeHtml(b.name)})<br/>
           Status: <strong>${edge.status.toUpperCase()}</strong> · ${edge.distanceKm} km · ${edge.elevation} elev<br/>
           <span style="color:#2563eb;font-weight:600">Click road to cycle Clear → Flooded → Blocked</span>`
        );
      });
      line.addEventListener("mouseleave", hideTooltip);
      edgesLayer.appendChild(line);
      mapRefs.edgeEls[edge.id] = line;

      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const xGroup = svgEl("g", { style: "display:none" });
      xGroup.appendChild(svgEl("circle", { cx: mx, cy: my, r: 9, fill: "#ef4444", stroke: "#ffffff", "stroke-width": 2 }));
      const xTxt = svgEl("text", { x: mx, y: my + 3.5, fill: "#ffffff", "font-size": "10", "font-weight": "800", "text-anchor": "middle" });
      xTxt.textContent = "✕";
      xGroup.appendChild(xTxt);
      blockedBadgesLayer.appendChild(xGroup);
      mapRefs.edgeBlockedEls[edge.id] = xGroup;
    }

    svg.appendChild(edgesLayer);
    svg.appendChild(blockedBadgesLayer);

    // 3. Active Vehicle Paths Layer
    const pathsLayer = svgEl("g", { class: "non-interactive" });
    svg.appendChild(pathsLayer);
    mapRefs.pathsLayer = pathsLayer;

    // 4. Nodes Layer (Architectural Daylight Pins)
    const nodesLayer = svgEl("g");
    for (const node of state.nodes) {
      const g = svgEl("g", { class: "map-node" });

      if (node.type === "depot") {
        g.appendChild(
          svgEl("rect", {
            x: node.x - 13,
            y: node.y - 13,
            width: 26,
            height: 26,
            rx: 8,
            fill: "#ffffff",
            stroke: "#10b981",
            "stroke-width": "2.5"
          })
        );
        const icon = svgEl("text", { x: node.x, y: node.y + 4.5, fill: "#059669", "font-size": "12", "font-weight": "800", "text-anchor": "middle" });
        icon.textContent = "D";
        g.appendChild(icon);
      } else if (node.type === "shelter") {
        const ring = svgEl("circle", {
          cx: node.x,
          cy: node.y,
          r: 20,
          fill: "rgba(239, 68, 68, 0.12)",
          stroke: "rgba(239, 68, 68, 0.55)",
          "stroke-width": "1.6"
        });
        g.appendChild(ring);
        mapRefs.shelterRings[node.id] = ring;

        const circle = svgEl("circle", {
          cx: node.x,
          cy: node.y,
          r: 13,
          "stroke-width": "2.5"
        });
        g.appendChild(circle);
        mapRefs.shelterCircles[node.id] = circle;

        const plus = svgEl("text", { x: node.x, y: node.y + 4.5, fill: "#ffffff", "font-size": "14", "font-weight": "800", "text-anchor": "middle" });
        plus.textContent = "+";
        g.appendChild(plus);
      } else {
        g.appendChild(
          svgEl("circle", {
            cx: node.x,
            cy: node.y,
            r: 5.5,
            fill: "#ffffff",
            stroke: node.isBridge ? "#f59e0b" : "#94a3b8",
            "stroke-width": "2.2"
          })
        );
      }

      if (node.type !== "junction" || node.isBridge) {
        const lbl = svgEl("text", {
          x: node.x,
          y: node.y + (node.y < 105 ? 26 : -19),
          fill: node.type === "junction" ? "#64748b" : "#111827",
          "font-size": node.type === "junction" ? "10" : "11",
          "font-weight": node.type === "junction" ? "600" : "700",
          "text-anchor": "middle"
        });
        lbl.textContent = node.name;
        g.appendChild(lbl);
      }

      g.addEventListener("mousemove", (evt) => {
        if (node.type === "depot") {
          const inv = state.depots[node.id];
          showTooltip(
            evt,
            `<strong>${escapeHtml(node.name)}</strong> (Supplier Depot)<br/>
             Water: ${inv.water} · Medical: ${inv.medical} · Food: ${inv.food} · Power: ${inv.power}`
          );
        } else if (node.type === "shelter") {
          const d = state.shelters[node.id];
          showTooltip(
            evt,
            `<strong>${escapeHtml(node.name)}</strong> (Pop: ${node.population})<br/>
             Needs → Water: ${d.water}, Medical: ${d.medical}, Food: ${d.food}, Power: ${d.power}<br/>
             <span style="color:#dc2626;font-weight:600">${escapeHtml(d.criticalTag)}</span>`
          );
        } else {
          showTooltip(evt, `<strong>${escapeHtml(node.name)}</strong> (${node.elevation} elev)`);
        }
      });
      g.addEventListener("mouseleave", hideTooltip);
      nodesLayer.appendChild(g);
    }
    svg.appendChild(nodesLayer);

    // 5. Vehicles Layer (Smooth CSS transform translate)
    const vehiclesLayer = svgEl("g");
    for (const v of state.fleet) {
      const g = svgEl("g", {
        class: "vehicle-marker",
        transform: `translate(${v.x}, ${v.y})`
      });
      const fill = v.kind === "drone" ? "#7c3aed" : v.kind === "amphibious" ? "#10b981" : "#2563eb";

      let shape;
      if (v.kind === "drone") {
        shape = svgEl("polygon", {
          points: "0,-11 11,8 -11,8",
          fill,
          stroke: "#ffffff",
          "stroke-width": "2"
        });
      } else {
        shape = svgEl("rect", {
          x: -10,
          y: -10,
          width: 20,
          height: 20,
          rx: 6,
          fill,
          stroke: "#ffffff",
          "stroke-width": "2"
        });
      }
      g.appendChild(shape);

      const tag = svgEl("text", {
        x: 0,
        y: -15,
        fill: "#111827",
        "font-size": "10",
        "font-weight": "800",
        "text-anchor": "middle"
      });
      tag.textContent = v.id;
      g.appendChild(tag);

      g.addEventListener("click", () => {
        selectedVehicleId = v.id;
        caches.timeline = "";
        caches.fleet = "";
        caches.inspector = "";
        renderFloatingInspector();
        renderDeliveryTimeline();
        renderFleetList();
      });

      g.addEventListener("mousemove", (evt) => {
        const missionInfo = v.mission
          ? `Mission: ${v.mission.amount} ${v.mission.supplyType} → ${escapeHtml(v.mission.shelterName)}<br/>
             Reason: ${escapeHtml(v.mission.reason)}`
          : `Status: Standby at ${escapeHtml(state.nodesById[v.currentNode].name)}`;
        showTooltip(evt, `<strong>${escapeHtml(v.id)} (${escapeHtml(v.name)})</strong><br/>${missionInfo}`);
      });
      g.addEventListener("mouseleave", hideTooltip);
      vehiclesLayer.appendChild(g);
      mapRefs.vehicleEls[v.id] = { g, shape };
    }
    svg.appendChild(vehiclesLayer);
  }

  function updateMapDom() {
    // 1. Update Storms
    state.storms.forEach((s, idx) => {
      const refs = mapRefs.stormEls[idx];
      if (!refs) return;
      refs.outer.setAttribute("cx", s.x);
      refs.outer.setAttribute("cy", s.y);
      refs.inner.setAttribute("cx", s.x);
      refs.inner.setAttribute("cy", s.y);
      refs.label.setAttribute("x", s.x);
      refs.label.setAttribute("y", s.y - s.radius + 16);
    });

    // 2. Update Road Edges
    for (const edge of state.edges) {
      const line = mapRefs.edgeEls[edge.id];
      const badge = mapRefs.edgeBlockedEls[edge.id];
      if (!line) continue;

      let stroke = "#cbd5e1";
      let dash = "";
      let width = "3.5";

      if (edge.status === "flooded") {
        stroke = "#f59e0b";
        dash = "7 5";
        width = "4";
      } else if (edge.status === "blocked") {
        stroke = "#ef4444";
        dash = "4 5";
        width = "4";
      }

      line.setAttribute("stroke", stroke);
      line.setAttribute("stroke-width", width);
      line.setAttribute("stroke-dasharray", dash);
      if (badge) badge.style.display = edge.status === "blocked" ? "block" : "none";
    }

    // 3. Update Active Vehicle Paths
    const pathsLayer = mapRefs.pathsLayer;
    pathsLayer.innerHTML = "";
    for (const v of state.fleet) {
      if (!v.mission || !v.mission.path || v.mission.path.length < 2) continue;
      const pts = v.mission.path.map((id) => `${state.nodesById[id].x},${state.nodesById[id].y}`).join(" ");
      const routeColor = v.kind === "drone" ? "#7c3aed" : v.kind === "amphibious" ? "#10b981" : "#2563eb";
      pathsLayer.appendChild(
        svgEl("polyline", {
          points: pts,
          fill: "none",
          stroke: routeColor,
          "stroke-width": v.kind === "drone" ? "2.4" : "4",
          "stroke-dasharray": v.kind === "drone" ? "6 5" : "none",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          opacity: v.id === selectedVehicleId ? "0.95" : "0.68"
        })
      );
    }

    // 4. Update Shelter Critical Indicators
    for (const node of state.nodes) {
      if (node.type !== "shelter") continue;
      const d = state.shelters[node.id];
      const total = d.water + d.medical + d.food + d.power;
      const isCrit = d.medical >= 50 || total >= 260;

      const ring = mapRefs.shelterRings[node.id];
      const circle = mapRefs.shelterCircles[node.id];
      if (ring) ring.style.display = isCrit ? "block" : "none";
      if (circle) {
        circle.setAttribute("fill", isCrit ? "#ef4444" : "#2563eb");
        circle.setAttribute("stroke", "#ffffff");
      }
    }

    // 5. Update Vehicles
    for (const v of state.fleet) {
      const ref = mapRefs.vehicleEls[v.id];
      if (!ref) continue;
      ref.g.setAttribute("transform", `translate(${v.x}, ${v.y})`);
      ref.shape.setAttribute("stroke", v.status === "REROUTING" ? "#ef4444" : "#ffffff");
    }
  }

  return { init };
})();

window.addEventListener("DOMContentLoaded", () => {
  window.SwarmUI.init();
});
