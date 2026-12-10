/**
 * NexusRelief OWNER Administrative Dashboard Controller
 * Communicates strictly with FastAPI RBAC endpoints using HTTP-only session + X-CSRF-Token.
 */
(() => {
  let currentUser = null;
  let incidents = [];
  let activeIncidentId = null;
  let state = null;
  let ownerMapController = null;
  let usersList = [];

  function getCookie(name) {
    const prefix = `${name}=`;
    for (const part of document.cookie.split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) return decodeURIComponent(trimmed.slice(prefix.length));
    }
    return "";
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg, isError = false) {
    const el = document.getElementById("ownerToast");
    el.style.display = "block";
    el.textContent = msg;
    el.style.background = isError ? "#fef2f2" : "#f5f3ff";
    el.style.color = isError ? "#b91c1c" : "#4f46e5";
    el.style.borderColor = isError ? "rgba(239,68,68,0.3)" : "rgba(99,102,241,0.22)";
  }

  async function apiFetch(url, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      headers["Content-Type"] = headers["Content-Type"] || "application/json";
      headers["X-CSRF-Token"] = getCookie("nexus_csrf");
    }
    const resp = await fetch(url, { ...options, method, headers, credentials: "same-origin" });
    if (resp.status === 401) {
      window.location.href = "/login";
      throw new Error("Unauthorized");
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.detail || `Request failed (${resp.status})`);
    }
    return data;
  }

  async function initOwnerMap() {
    if (!window.NexusMapsUI || !window.NexusMapsUI.GeoMapController) {
      console.warn("NexusMapsUI is unavailable; keeping the SVG map.");
      return;
    }

    try {
      ownerMapController = new window.NexusMapsUI.GeoMapController({
        svgId: "ownerGeoMap",
        containerId: "ownerMapContainer",
        statusBadgeId: "ownerMapEngineBadge"
      });

      const config = await apiFetch("/api/maps/config");
      await ownerMapController.initEngine(config);
      console.info("Owner map engine:", ownerMapController.mode);
    } catch (err) {
      console.warn("Map engine initialization failed; keeping SVG fallback:", err);
      ownerMapController = null;
    }
  }

  async function init() {
    try {
      const me = await apiFetch("/api/auth/me");
      currentUser = me.user;
      if (currentUser.role !== "OWNER") {
        window.location.href = "/user/dashboard";
        return;
      }
      document.getElementById("ownerUserBadge").textContent = `${currentUser.full_name} (OWNER)`;
      await initOwnerMap();
      bindNavigationAndForms();
      await loadAll();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function loadAll() {
    const incData = await apiFetch("/api/incidents");
    incidents = incData.incidents || [];
    if (!activeIncidentId || !incidents.some((i) => i.id === activeIncidentId)) {
      activeIncidentId = incidents[0]?.id || null;
    }

    const sel = document.getElementById("ownerIncidentSelect");
    sel.innerHTML = incidents
      .map((i) => `<option value="${escapeHtml(i.id)}" ${i.id === activeIncidentId ? "selected" : ""}>${escapeHtml(i.title)}</option>`)
      .join("");

    if (activeIncidentId) {
      state = await apiFetch(`/api/incidents/${encodeURIComponent(activeIncidentId)}/state`);
    }
    const uData = await apiFetch("/api/owner/users");
    usersList = uData.users || [];

    renderAll();
  }

  function renderAll() {
    if (!state) return;
    const inc = state.incident;
    document.getElementById("ownerRegionChip").textContent = `${inc.region_label} · ${inc.status} (${inc.severity})`;
    document.getElementById("ownerIncidentSubtitle").textContent = `Managing incident ${inc.id} · Persistent SQLite storage`;

    const sevMap = { LOW: 25, MODERATE: 50, HIGH: 75, CRITICAL: 95 };
    document.getElementById("ownerSevFill").style.height = `${sevMap[inc.severity] || 60}%`;

    const totalAvail = state.inventory.reduce((s, r) => s + r.available_qty, 0);
    const totalRes = state.inventory.reduce((s, r) => s + r.reserved_qty, 0);
    const activeMissions = state.missions.filter((m) => m.status === "ACTIVE");
    const hospitals = state.locations.filter((l) => l.kind === "shelter");

    document.getElementById("ownerStatStock").textContent = totalAvail;
    document.getElementById("ownerStatReserved").textContent = `${totalRes} reserved`;
    document.getElementById("ownerStatMissions").textContent = activeMissions.length;
    document.getElementById("ownerStatFleet").textContent = `${state.vehicles.length} vehicles`;
    document.getElementById("ownerStatUsers").textContent = usersList.length;
    document.getElementById("ownerStatHospitals").textContent = `${hospitals.length} facilities`;

    document.getElementById("editIncStatus").value = inc.status;
    document.getElementById("editIncSeverity").value = inc.severity;

    renderGeoMap();
    renderLogs("ownerOverviewLogs");
    renderLogs("ownerFullLogs");
    renderWarehouses();
    renderHospitals();
    renderFleetAndMissions();
    renderUsers();
  }

  function refreshRouteSelectors(locs) {
    ["routeOriginSelect", "routeDestSelect"].forEach((id) => {
      const select = document.getElementById(id);
      if (!select) return;

      const previous = select.value;
      select.innerHTML = "";

      locs.forEach((loc) => {
        const option = document.createElement("option");
        option.value = String(loc.id);
        option.textContent = String(loc.name || loc.id);
        select.appendChild(option);
      });

      if (locs.some((loc) => String(loc.id) === previous)) {
        select.value = previous;
      }
    });

    const origin = document.getElementById("routeOriginSelect");
    const dest = document.getElementById("routeDestSelect");

    if (origin && dest && locs.length > 1 && origin.value === dest.value) {
      dest.selectedIndex = 1;
    }
  }

  function bindMapControls() {
    document.querySelectorAll("[data-layer-toggle]").forEach((input) => {
      input.addEventListener("change", () => {
        const layer = input.dataset.layerToggle;
        if (ownerMapController && layer) {
          ownerMapController.setLayer(layer, input.checked);
        }
      });
    });

    const recenter = document.getElementById("ownerRecenterBtn");
    if (recenter) {
      recenter.addEventListener("click", () => {
        if (ownerMapController) ownerMapController.recenter();
      });
    }

    const calculate = document.getElementById("calcRouteBtn");
    if (calculate) {
      calculate.addEventListener("click", async () => {
        try {
          const originId = document.getElementById("routeOriginSelect")?.value;
          const destId = document.getElementById("routeDestSelect")?.value;

          const origin = state?.locations?.find((loc) => String(loc.id) === originId);
          const dest = state?.locations?.find((loc) => String(loc.id) === destId);
          const summary = document.getElementById("ownerRouteSummary");

          if (!origin || !dest) {
            if (summary) summary.textContent = "Select valid origin and destination locations.";
            return;
          }

          if (origin.id === dest.id) {
            if (summary) summary.textContent = "Choose two different locations.";
            return;
          }

          calculate.disabled = true;
          if (summary) summary.textContent = "Calculating route...";

          const result = await apiFetch("/api/maps/route", {
            method: "POST",
            body: JSON.stringify({
              origin_lat: Number(origin.lat),
              origin_lng: Number(origin.lng),
              dest_lat: Number(dest.lat),
              dest_lng: Number(dest.lng),
              travel_mode: "DRIVE",
              allow_fallback: true
            })
          });

          if (ownerMapController) ownerMapController.setRoute(result);

          const source = result.source === "google_routes_api"
            ? "Google road route"
            : "Offline estimated corridor";

          if (summary) {
            summary.textContent =
              `${source} ? ${result.distance_km} km ? ${result.duration_minutes} min. ` +
              `${result.safety_notice || "Route safety is not verified."}`;
          }
        } catch (err) {
          const summary = document.getElementById("ownerRouteSummary");
          if (summary) summary.textContent = `Route failed: ${err.message}`;
        } finally {
          calculate.disabled = false;
        }
      });
    }
  }

  function renderGeoMap() {
    const svg = document.getElementById("ownerGeoMap");
    const locs = state.locations;
    document.getElementById("ownerMapCountBadge").textContent = `${locs.length} locations`;
    refreshRouteSelectors(locs);

    if (ownerMapController && ownerMapController.mode !== "svg") {
      ownerMapController.render(state);
      return;
    }
    if (locs.length === 0) {
      svg.innerHTML = "";
      return;
    }

    const lats = locs.map((l) => l.lat);
    const lngs = locs.map((l) => l.lng);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const spanLat = Math.max(0.02, maxLat - minLat);
    const spanLng = Math.max(0.02, maxLng - minLng);

    const proj = (lat, lng) => {
      const x = 80 + ((lng - minLng) / spanLng) * 740;
      const y = 440 - ((lat - minLat) / spanLat) * 380;
      return [x, y];
    };

    const byId = Object.fromEntries(locs.map((l) => [l.id, l]));
    let out = "";

    for (const r of state.roads) {
      const a = byId[r.from_id], b = byId[r.to_id];
      if (!a || !b) continue;
      const [x1, y1] = proj(a.lat, a.lng);
      const [x2, y2] = proj(b.lat, b.lng);
      const color = r.status === "blocked" ? "#ef4444" : r.status === "flooded" ? "#f59e0b" : "#cbd5e1";
      const dash = r.status === "clear" ? "" : "6 5";
      out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="3.5" stroke-dasharray="${dash}" stroke-linecap="round"/>`;
    }

    for (const l of locs) {
      const [x, y] = proj(l.lat, l.lng);
      const opacity = l.is_active ? "1" : "0.35";
      if (l.kind === "depot") {
        out += `<g opacity="${opacity}"><rect x="${x - 11}" y="${y - 11}" width="22" height="22" rx="6" fill="#fff" stroke="#10b981" stroke-width="2.5"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-size="11" font-weight="800" fill="#059669">W</text><text x="${x}" y="${y - 16}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#111827">${escapeHtml(l.name)}</text></g>`;
      } else if (l.kind === "shelter") {
        const col = l.verification_status === "owner_verified" ? "#2563eb" : "#ef4444";
        out += `<g opacity="${opacity}"><circle cx="${x}" cy="${y}" r="11" fill="${col}" stroke="#fff" stroke-width="2"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-size="13" font-weight="800" fill="#fff">+</text><text x="${x}" y="${y - 16}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#111827">${escapeHtml(l.name)}</text></g>`;
      } else {
        out += `<circle cx="${x}" cy="${y}" r="5" fill="#fff" stroke="#64748b" stroke-width="2"/>`;
      }
    }

    for (const v of state.vehicles) {
      const [vx, vy] = proj(v.lat, v.lng);
      const fill = v.kind === "drone" ? "#7c3aed" : v.kind === "amphibious" ? "#10b981" : "#2563eb";
      out += `<g><rect x="${vx - 8}" y="${vy - 8}" width="16" height="16" rx="4" fill="${fill}" stroke="#fff" stroke-width="2"/><text x="${vx}" y="${vy + 20}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#111827">${escapeHtml(v.id)}</text></g>`;
    }

    svg.innerHTML = out;
  }

  function renderLogs(targetId) {
    const el = document.getElementById(targetId);
    el.innerHTML = state.logs
      .map(
        (l) => `
        <div class="bus-item type-${escapeHtml(l.category)}">
          <div class="bus-item-head">
            <span class="bus-item-route">${escapeHtml(l.from_agent)} → ${escapeHtml(l.to_agent)}</span>
            <span>${escapeHtml(l.category)}</span>
          </div>
          <div class="bus-item-text">${escapeHtml(l.message)}</div>
        </div>`
      )
      .join("");
  }

  function renderWarehouses() {
    const depots = state.locations.filter((l) => l.kind === "depot");
    const restockSel = document.getElementById("restockDepotSelect");
    restockSel.innerHTML = depots.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`).join("");

    const listEl = document.getElementById("ownerWarehousesList");
    listEl.innerHTML = depots
      .map((d) => {
        const inv = state.inventory.filter((i) => i.depot_id === d.id);
        const stockBadges = inv
          .map((i) => `<span class="badge badge-normal">${escapeHtml(i.supply_type)}: ${i.available_qty} avail (${i.reserved_qty} res)</span>`)
          .join(" ");
        return `
          <div class="saas-card">
            <div class="saas-card-top">
              <div>
                <div class="saas-card-title">${escapeHtml(d.name)} (${escapeHtml(d.id)})</div>
                <div class="saas-card-sub">Coords: ${d.lat.toFixed(4)}, ${d.lng.toFixed(4)} · ${escapeHtml(d.coord_source)}</div>
              </div>
              <button class="btn btn-sm ${d.is_active ? "btn-danger-soft" : "btn-emerald-soft"}" data-toggle-loc="${escapeHtml(d.id)}" data-active="${d.is_active ? "0" : "1"}">
                ${d.is_active ? "Deactivate" : "Reactivate"}
              </button>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">${stockBadges}</div>
          </div>`;
      })
      .join("");

    listEl.querySelectorAll("[data-toggle-loc]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/locations/${encodeURIComponent(btn.dataset.toggleLoc)}`, {
            method: "PATCH",
            body: JSON.stringify({ is_active: btn.dataset.active === "1" }),
          });
          showToast("Warehouse status updated.");
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  }

  function renderHospitals() {
    const hospitals = state.locations.filter((l) => l.kind === "shelter");
    const listEl = document.getElementById("ownerHospitalsList");
    listEl.innerHTML = hospitals
      .map((h) => {
        const badgeCls = h.verification_status === "owner_verified" ? "badge-safe" : "badge-high";
        return `
          <div class="saas-card">
            <div class="saas-card-top">
              <div>
                <div class="saas-card-title">${escapeHtml(h.name)} (${escapeHtml(h.id)})</div>
                <div class="saas-card-sub">Coords: ${h.lat.toFixed(4)}, ${h.lng.toFixed(4)} · Occupancy: ${escapeHtml(h.occupancy_source)}</div>
              </div>
              <span class="badge ${badgeCls}">${escapeHtml(h.verification_status)}</span>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between">
              <span class="saas-card-sub">${escapeHtml(h.critical_tag || "Relief facility")} · Est Pop: ${h.population}</span>
              <div style="display:flex;gap:6px">
                <button class="btn btn-sm btn-emerald-soft" data-verify-hs="${escapeHtml(h.id)}">Verify</button>
                <button class="btn btn-sm ${h.is_active ? "btn-danger-soft" : "btn-cobalt"}" data-toggle-hs="${escapeHtml(h.id)}" data-active="${h.is_active ? "0" : "1"}">
                  ${h.is_active ? "Deactivate" : "Reactivate"}
                </button>
              </div>
            </div>
          </div>`;
      })
      .join("");

    listEl.querySelectorAll("[data-verify-hs]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/locations/${encodeURIComponent(btn.dataset.verifyHs)}`, {
            method: "PATCH",
            body: JSON.stringify({ verification_status: "owner_verified" }),
          });
          showToast("Hospital/shelter marked owner_verified.");
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    listEl.querySelectorAll("[data-toggle-hs]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/locations/${encodeURIComponent(btn.dataset.toggleHs)}`, {
            method: "PATCH",
            body: JSON.stringify({ is_active: btn.dataset.active === "1" }),
          });
          showToast("Facility status updated.");
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  }

  function renderFleetAndMissions() {
    const depots = state.locations.filter((l) => l.kind === "depot");
    const shelters = state.locations.filter((l) => l.kind === "shelter");

    document.getElementById("vehHomeSelect").innerHTML = state.locations
      .map((l) => `<option value="${escapeHtml(l.id)}">Station: ${escapeHtml(l.name)}</option>`)
      .join("");
    document.getElementById("msnVehSelect").innerHTML = state.vehicles
      .map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.id)} (${v.status}, cap ${v.capacity})</option>`)
      .join("");
    document.getElementById("msnDepotSelect").innerHTML = depots
      .map((d) => `<option value="${escapeHtml(d.id)}">From: ${escapeHtml(d.name)}</option>`)
      .join("");
    document.getElementById("msnShelterSelect").innerHTML = shelters
      .map((s) => `<option value="${escapeHtml(s.id)}">To: ${escapeHtml(s.name)}</option>`)
      .join("");

    const listEl = document.getElementById("ownerFleetMissionsList");
    const msnCards = state.missions
      .map(
        (m) => `
        <div class="saas-card">
          <div class="saas-card-top">
            <div>
              <div class="saas-card-title">${escapeHtml(m.id)} · ${escapeHtml(m.vehicle_id)}</div>
              <div class="saas-card-sub">${m.quantity} ${escapeHtml(m.supply_type)}: ${escapeHtml(m.depot_id)} → ${escapeHtml(m.shelter_id)} (${m.distance_km} km)</div>
            </div>
            <span class="badge ${m.status === "ACTIVE" ? "badge-normal" : m.status === "COMPLETED" ? "badge-safe" : "badge-critical"}">${escapeHtml(m.status)}</span>
          </div>
          ${
            m.status === "ACTIVE"
              ? `<button class="btn btn-sm btn-danger-soft" data-cancel-msn="${escapeHtml(m.id)}">Cancel &amp; Release Stock</button>`
              : ""
          }
        </div>`
      )
      .join("");

    const vehCards = state.vehicles
      .map(
        (v) => `
        <div class="saas-card">
          <div class="saas-card-top">
            <div>
              <div class="saas-card-title">${escapeHtml(v.id)} · ${escapeHtml(v.name)}</div>
              <div class="saas-card-sub">${escapeHtml(v.kind)} · Cap ${v.capacity} · ${v.speed_kmh} km/h · Telemetry: ${escapeHtml(v.telemetry_source)}</div>
            </div>
            <span class="badge badge-violet">${escapeHtml(v.status)}</span>
          </div>
        </div>`
      )
      .join("");

    listEl.innerHTML = msnCards + vehCards;
    listEl.querySelectorAll("[data-cancel-msn]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/missions/${encodeURIComponent(btn.dataset.cancelMsn)}/cancel`, {
            method: "POST",
          });
          showToast("Mission cancelled and reserved inventory released.");
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  }

  function renderUsers() {
    const el = document.getElementById("ownerUsersList");
    el.innerHTML = usersList
      .map((u) => {
        const isSelf = currentUser && u.id === currentUser.id;
        return `
          <div class="saas-card">
            <div class="saas-card-top">
              <div>
                <div class="saas-card-title">${escapeHtml(u.full_name)} ${isSelf ? "(You)" : ""}</div>
                <div class="saas-card-sub">${escapeHtml(u.email)} · ${escapeHtml(u.id)}</div>
              </div>
              <span class="badge ${u.role === "OWNER" ? "badge-violet" : "badge-normal"}">${escapeHtml(u.role)}</span>
            </div>
            <div style="display:flex;gap:8px;justify-content:space-between;align-items:center">
              <span class="badge ${u.is_active ? "badge-safe" : "badge-critical"}">${u.is_active ? "Active" : "Suspended"}</span>
              ${
                isSelf
                  ? `<span class="saas-card-sub">Current owner session</span>`
                  : `<div style="display:flex;gap:6px">
                      <button class="btn btn-sm" data-role-user="${escapeHtml(u.id)}" data-next-role="${u.role === "OWNER" ? "USER" : "OWNER"}">
                        ${u.role === "OWNER" ? "Demote to USER" : "Grant OWNER"}
                      </button>
                      <button class="btn btn-sm ${u.is_active ? "btn-danger-soft" : "btn-emerald-soft"}" data-suspend-user="${escapeHtml(u.id)}" data-next-active="${u.is_active ? "0" : "1"}">
                        ${u.is_active ? "Suspend" : "Activate"}
                      </button>
                    </div>`
              }
            </div>
          </div>`;
      })
      .join("");

    el.querySelectorAll("[data-role-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiFetch(`/api/owner/users/${encodeURIComponent(btn.dataset.roleUser)}`, {
            method: "PATCH",
            body: JSON.stringify({ role: btn.dataset.nextRole }),
          });
          showToast(`Updated user role to ${btn.dataset.nextRole}.`);
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    el.querySelectorAll("[data-suspend-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiFetch(`/api/owner/users/${encodeURIComponent(btn.dataset.suspendUser)}`, {
            method: "PATCH",
            body: JSON.stringify({ is_active: btn.dataset.nextActive === "1" }),
          });
          showToast("Updated user account status.");
          await loadAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  }

  function bindNavigationAndForms() {
    bindMapControls();
    document.querySelectorAll(".nav-pill[data-tab]").forEach((pill) => {
      pill.addEventListener("click", () => {
        document.querySelectorAll(".nav-pill[data-tab]").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        const tab = pill.dataset.tab;
        document.querySelectorAll(".owner-tab-pane").forEach((pane) => {
          pane.style.display = pane.id === `tab-${tab}` ? "flex" : "none";
        });
      });
    });

    document.getElementById("ownerIncidentSelect").addEventListener("change", async (e) => {
      activeIncidentId = e.target.value;
      await loadAll();
    });

    document.getElementById("ownerRefreshBtn").addEventListener("click", loadAll);

    document.getElementById("ownerLogoutBtn").addEventListener("click", async () => {
      await apiFetch("/api/auth/logout", { method: "POST" });
      window.location.href = "/login";
    });

    document.getElementById("ownerExportBtn").addEventListener("click", () => {
      if (!state) return;
      const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), ...state }, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `nexusrelief-${activeIncidentId}-audit.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    });

    document.getElementById("addWarehouseForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/warehouses`, {
          method: "POST",
          body: JSON.stringify({
            name: document.getElementById("whName").value,
            lat: Number(document.getElementById("whLat").value),
            lng: Number(document.getElementById("whLng").value),
            elevation: document.getElementById("whElev").value,
            water: Number(document.getElementById("whWater").value),
            medical: Number(document.getElementById("whMedical").value),
            food: Number(document.getElementById("whFood").value),
            power: Number(document.getElementById("whPower").value),
          }),
        });
        e.target.reset();
        showToast("Warehouse added to SQLite.");
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("restockForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/inventory/restock`, {
          method: "POST",
          body: JSON.stringify({
            depot_id: document.getElementById("restockDepotSelect").value,
            water: Number(document.getElementById("rsWater").value),
            medical: Number(document.getElementById("rsMedical").value),
            food: Number(document.getElementById("rsFood").value),
            power: Number(document.getElementById("rsPower").value),
          }),
        });
        showToast("Depot inventory restocked atomically.");
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("addHospitalForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/hospitals`, {
          method: "POST",
          body: JSON.stringify({
            name: document.getElementById("hsName").value,
            lat: Number(document.getElementById("hsLat").value),
            lng: Number(document.getElementById("hsLng").value),
            population: Number(document.getElementById("hsPop").value),
            verification_status: document.getElementById("hsVerify").value,
            critical_tag: document.getElementById("hsTag").value,
          }),
        });
        e.target.reset();
        showToast("Hospital/shelter record saved.");
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("createIncidentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiFetch("/api/owner/incidents", {
          method: "POST",
          body: JSON.stringify({
            title: document.getElementById("newIncTitle").value,
            scenario_key: document.getElementById("newIncScenario").value,
            severity: document.getElementById("newIncSeverity").value,
          }),
        });
        activeIncidentId = res.incident.id;
        e.target.reset();
        showToast(`Created incident ${activeIncidentId}.`);
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("updateIncidentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            status: document.getElementById("editIncStatus").value,
            severity: document.getElementById("editIncSeverity").value,
          }),
        });
        showToast("Incident status & severity updated.");
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("addVehicleForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/vehicles`, {
          method: "POST",
          body: JSON.stringify({
            name: document.getElementById("vehName").value,
            kind: document.getElementById("vehKind").value,
            capacity: Number(document.getElementById("vehCap").value),
            speed_kmh: Number(document.getElementById("vehSpeed").value),
            current_node_id: document.getElementById("vehHomeSelect").value,
          }),
        });
        e.target.reset();
        showToast("Vehicle registered.");
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("assignMissionForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiFetch(`/api/owner/incidents/${encodeURIComponent(activeIncidentId)}/missions/assign`, {
          method: "POST",
          body: JSON.stringify({
            vehicle_id: document.getElementById("msnVehSelect").value,
            depot_id: document.getElementById("msnDepotSelect").value,
            shelter_id: document.getElementById("msnShelterSelect").value,
            supply_type: document.getElementById("msnTypeSelect").value,
            quantity: Number(document.getElementById("msnQty").value),
          }),
        });
        showToast("Mission assigned and stock reserved atomically.");
        await loadAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  window.addEventListener("DOMContentLoaded", init);
})();
