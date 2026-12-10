/**
 * NexusRelief USER Operational Dashboard Controller
 * Read-only operational views + personal profile management. No administrative controls.
 */
(() => {
  let currentUser = null;
  let incidents = [];
  let activeIncidentId = null;
  let state = null;
  let searchFilter = "";
  let userMapController = null;
  let nearbyUserPosition = null;
  let nearbyHospitals = [];
  let nearbyHospitalLayer = null;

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
    const el = document.getElementById("userToast");
    el.style.display = "block";
    el.textContent = msg;
    el.style.background = isError ? "#fef2f2" : "#f5f3ff";
    el.style.color = isError ? "#b91c1c" : "#4f46e5";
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
    if (!resp.ok) throw new Error(data.detail || `Request failed (${resp.status})`);
    return data;
  }

  async function init() {
    try {
      const me = await apiFetch("/api/auth/me");
      currentUser = me.user;
      document.getElementById("userAccountBadge").textContent = `${currentUser.full_name} (${currentUser.role})`;
      document.getElementById("profileFullName").value = currentUser.full_name;
      document.getElementById("profileEmail").value = currentUser.email;
      document.getElementById("profileRole").value = currentUser.role;
      bindEvents();
      await initUserMap();
      await loadAll();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function initUserMap() {
    try {
      userMapController = new window.NexusMapsUI.GeoMapController({
        svgId: "userGeoMap",
        containerId: "userMapContainer"
      });
      const config = await apiFetch("/api/maps/config");
      await userMapController.initEngine(config);
    } catch (err) {
      console.error("User map initialization failed:", err);
      showToast("Map initialization failed: " + err.message, true);
    }
  }

  async function loadAll() {
    const incData = await apiFetch("/api/incidents");
    incidents = incData.incidents || [];
    if (!activeIncidentId || !incidents.some((i) => i.id === activeIncidentId)) {
      activeIncidentId = incidents[0]?.id || null;
    }

    document.getElementById("userIncidentSelect").innerHTML = incidents
      .map((i) => `<option value="${escapeHtml(i.id)}" ${i.id === activeIncidentId ? "selected" : ""}>${escapeHtml(i.title)}</option>`)
      .join("");

    if (activeIncidentId) {
      state = await apiFetch(`/api/incidents/${encodeURIComponent(activeIncidentId)}/state`);
    }
    renderAll();
  }

  function renderAll() {
    if (!state) return;
    const inc = state.incident;
    document.getElementById("userRegionChip").textContent = `${inc.region_label} · ${inc.status} (${inc.severity})`;
    const sevMap = { LOW: 25, MODERATE: 50, HIGH: 75, CRITICAL: 95 };
    document.getElementById("userSevFill").style.height = `${sevMap[inc.severity] || 60}%`;

    const shelters = state.locations.filter((l) => l.kind === "shelter" && l.is_active);
    const depots = state.locations.filter((l) => l.kind === "depot" && l.is_active);
    const verifiedCount = shelters.filter((s) => s.verification_status === "owner_verified").length;
    const clearRoads = state.roads.filter((r) => r.status === "clear").length;
    const health = state.roads.length ? Math.round((clearRoads / state.roads.length) * 100) : 100;
    const activeMsns = state.missions.filter((m) => m.status === "ACTIVE");

    document.getElementById("userStatShelters").textContent = shelters.length;
    document.getElementById("userStatVerified").textContent = `${verifiedCount} verified`;
    document.getElementById("userStatHealth").textContent = `${health}%`;
    document.getElementById("userStatDepots").textContent = `${depots.length} depots`;
    document.getElementById("userStatMissions").textContent = activeMsns.length;

    renderGeoMap();
    renderFeed();
    renderFacilities();
    renderIncidentsAndMissions();
  }


  function distanceKm(lat1, lon1, lat2, lon2) {
    const rad = (v) => v * Math.PI / 180;
    const dLat = rad(lat2 - lat1);
    const dLon = rad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  async function findNearbyHospitals() {
    const btn = document.getElementById("nearbyHospitalsBtn");
    const status = document.getElementById("nearbyHospitalsStatus");
    const list = document.getElementById("nearbyHospitalsList");

    if (!navigator.geolocation) {
      showToast("Location access is not supported.", true);
      return;
    }

    btn.disabled = true;
    status.textContent = "Getting your location...";
    list.innerHTML = "";

    navigator.geolocation.getCurrentPosition(async (pos) => {
      try {
        nearbyUserPosition = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude
        };

        status.textContent = "Searching Google Places...";
        const result = await apiFetch("/api/maps/places/hospitals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            lat: nearbyUserPosition.lat,
            lng: nearbyUserPosition.lng,
            radius_m: 6000,
            query: "hospital"
          })
        });

        nearbyHospitals = (result.facilities || []).map(h => ({
          ...h,
          distance: distanceKm(
            nearbyUserPosition.lat,
            nearbyUserPosition.lng,
            h.lat,
            h.lng
          )
        })).sort((a, b) => a.distance - b.distance);

        renderNearbyHospitals();
        drawNearbyHospitalMarkers();
        status.textContent = nearbyHospitals.length
          ? nearbyHospitals.length + " nearby hospitals found using Google Places."
          : "No nearby hospitals found.";
      } catch (err) {
        console.error(err);
        status.textContent = "Hospital search failed.";
        showToast("Hospital search failed: " + err.message, true);
      } finally {
        btn.disabled = false;
      }
    }, (err) => {
      btn.disabled = false;
      status.textContent = "Location permission is needed.";
      showToast("Location unavailable: " + err.message, true);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  function renderNearbyHospitals() {
    const list = document.getElementById("nearbyHospitalsList");
    if (!nearbyHospitals.length) {
      list.innerHTML = '<div class="saas-card-sub">No nearby hospitals were found.</div>';
      return;
    }

    list.innerHTML = nearbyHospitals.map((hospital, index) => `
      <div class="saas-card">
        <div class="saas-card-top">
          <div>
            <div class="saas-card-title">${escapeHtml(hospital.name)}</div>
            <div class="saas-card-sub">${hospital.distance.toFixed(2)} km away</div>
          </div>
          <button class="btn btn-primary nearby-route-btn" type="button" data-hospital-index="${index}">Check Route</button>
        </div>
      </div>
    `).join("");

    list.querySelectorAll(".nearby-route-btn").forEach((button) => {
      button.addEventListener("click", () => {
        const hospital = nearbyHospitals[Number(button.dataset.hospitalIndex)];
        if (hospital) routeToNearbyHospital(hospital);
      });
    });
  }

  function drawNearbyHospitalMarkers() {
    if (!userMapController || userMapController.mode !== "leaflet" ||
        !userMapController.leafletMap || !window.L) return;

    if (nearbyHospitalLayer) nearbyHospitalLayer.remove();
    nearbyHospitalLayer = window.L.layerGroup().addTo(userMapController.leafletMap);

    nearbyHospitals.forEach((hospital) => {
      window.L.marker([hospital.lat, hospital.lng])
        .bindPopup(`<b>${escapeHtml(hospital.name)}</b><br>${hospital.distance.toFixed(2)} km away`)
        .addTo(nearbyHospitalLayer);
    });

    if (nearbyUserPosition) {
      userMapController.leafletMap.setView(
        [nearbyUserPosition.lat, nearbyUserPosition.lng], 13
      );
    }
  }

  async function routeToNearbyHospital(hospital) {
    if (!nearbyUserPosition) {
      showToast("Find nearby hospitals first to get your location.", true);
      return;
    }

    try {
      showToast("Calculating route to " + hospital.name + "...");
      const result = await apiFetch("/api/maps/route", {
        method: "POST",
        body: JSON.stringify({
          origin_lat: nearbyUserPosition.lat,
          origin_lng: nearbyUserPosition.lng,
          dest_lat: hospital.lat,
          dest_lng: hospital.lng,
          travel_mode: "DRIVE",
          allow_fallback: true
        })
      });

      if (userMapController) {
        userMapController.setRoute(result);
        if (userMapController.mode === "leaflet" && userMapController.leafletMap) {
          const bounds = window.L.latLngBounds([
            [nearbyUserPosition.lat, nearbyUserPosition.lng],
            [hospital.lat, hospital.lng]
          ]);
          userMapController.leafletMap.fitBounds(bounds, { padding: [35, 35] });
          drawNearbyHospitalMarkers();
        }
      }

      const source = result.source || "route service";
      const distance = result.distance_km;
      const duration = result.duration_minutes;
      const notice = result.safety_notice || "";
      showToast(
        `Route: ${distance ?? "?"} km, ${duration ?? "?"} min (${source}). ${notice}`,
        source !== "google_routes_api"
      );
    } catch (err) {
      console.error("Hospital route failed:", err);
      showToast("Could not calculate route: " + err.message, true);
    }
  }

  function renderGeoMap() {
    if (userMapController && userMapController.mode !== "svg") {
      userMapController.render(state);
      return;
    }
    const svg = document.getElementById("userGeoMap");
    const locs = state.locations.filter((l) => l.is_active);
    if (!locs.length) {
      svg.innerHTML = "";
      return;
    }
    const lats = locs.map((l) => l.lat), lngs = locs.map((l) => l.lng);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const spanLat = Math.max(0.02, maxLat - minLat);
    const spanLng = Math.max(0.02, maxLng - minLng);

    const proj = (lat, lng) => [80 + ((lng - minLng) / spanLng) * 740, 440 - ((lat - minLat) / spanLat) * 380];
    const byId = Object.fromEntries(state.locations.map((l) => [l.id, l]));
    let out = "";

    for (const r of state.roads) {
      const a = byId[r.from_id], b = byId[r.to_id];
      if (!a || !b) continue;
      const [x1, y1] = proj(a.lat, a.lng);
      const [x2, y2] = proj(b.lat, b.lng);
      const color = r.status === "blocked" ? "#ef4444" : r.status === "flooded" ? "#f59e0b" : "#cbd5e1";
      out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="3.5" stroke-dasharray="${r.status === "clear" ? "" : "6 5"}" stroke-linecap="round"/>`;
    }

    for (const l of locs) {
      const [x, y] = proj(l.lat, l.lng);
      if (l.kind === "depot") {
        out += `<g><rect x="${x - 10}" y="${y - 10}" width="20" height="20" rx="6" fill="#fff" stroke="#10b981" stroke-width="2.2"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-size="10.5" font-weight="800" fill="#059669">W</text><text x="${x}" y="${y - 15}" text-anchor="middle" font-size="10" font-weight="700" fill="#111827">${escapeHtml(l.name)}</text></g>`;
      } else if (l.kind === "shelter") {
        const col = l.verification_status === "owner_verified" ? "#2563eb" : "#ef4444";
        out += `<g><circle cx="${x}" cy="${y}" r="10.5" fill="${col}" stroke="#fff" stroke-width="2"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-size="13" font-weight="800" fill="#fff">+</text><text x="${x}" y="${y - 15}" text-anchor="middle" font-size="10" font-weight="700" fill="#111827">${escapeHtml(l.name)}</text></g>`;
      } else {
        out += `<circle cx="${x}" cy="${y}" r="4.5" fill="#fff" stroke="#94a3b8" stroke-width="1.8"/>`;
      }
    }
    svg.innerHTML = out;
  }

  function renderFeed() {
    document.getElementById("userActivityFeed").innerHTML = state.logs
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

  function renderFacilities() {
    const q = searchFilter.toLowerCase();
    const shelters = state.locations.filter((l) => l.kind === "shelter" && l.is_active && l.name.toLowerCase().includes(q));
    document.getElementById("userHospitalsList").innerHTML = shelters
      .map(
        (h) => `
        <div class="saas-card">
          <div class="saas-card-top">
            <div>
              <div class="saas-card-title">${escapeHtml(h.name)}</div>
              <div class="saas-card-sub">Coords: ${h.lat.toFixed(4)}, ${h.lng.toFixed(4)} · Occupancy: ${escapeHtml(h.occupancy_source)}</div>
            </div>
            <span class="badge ${h.verification_status === "owner_verified" ? "badge-safe" : "badge-high"}">${escapeHtml(h.verification_status)}</span>
          </div>
          <div class="saas-card-sub">${escapeHtml(h.critical_tag || "Relief center")}</div>
        </div>`
      )
      .join("");

    const depots = state.locations.filter((l) => l.kind === "depot" && l.is_active);
    document.getElementById("userWarehousesList").innerHTML = depots
      .map((d) => {
        const inv = state.inventory.filter((i) => i.depot_id === d.id);
        const badges = inv.map((i) => `<span class="badge badge-normal">${escapeHtml(i.supply_type)}: ${i.available_qty}</span>`).join(" ");
        return `
          <div class="saas-card">
            <div class="saas-card-top">
              <div>
                <div class="saas-card-title">${escapeHtml(d.name)}</div>
                <div class="saas-card-sub">Coords: ${d.lat.toFixed(4)}, ${d.lng.toFixed(4)}</div>
              </div>
              <span class="badge badge-safe">Active</span>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">${badges}</div>
          </div>`;
      })
      .join("");
  }

  function renderIncidentsAndMissions() {
    document.getElementById("userIncidentsList").innerHTML = incidents
      .map(
        (i) => `
        <div class="saas-card">
          <div class="saas-card-top">
            <div>
              <div class="saas-card-title">${escapeHtml(i.title)}</div>
              <div class="saas-card-sub">${escapeHtml(i.region_label)} · ${escapeHtml(i.id)}</div>
            </div>
            <span class="badge ${i.severity === "CRITICAL" ? "badge-critical" : "badge-high"}">${escapeHtml(i.status)}</span>
          </div>
        </div>`
      )
      .join("");

    const el = document.getElementById("userMissionsList");
    if (!state.missions.length) {
      el.innerHTML = `<div class="saas-card"><div class="saas-card-sub">No dispatches recorded for this incident yet.</div></div>`;
      return;
    }
    el.innerHTML = state.missions
      .map(
        (m) => `
        <div class="saas-card">
          <div class="saas-card-top">
            <div>
              <div class="saas-card-title">${escapeHtml(m.id)} · ${escapeHtml(m.vehicle_id)}</div>
              <div class="saas-card-sub">${m.quantity} ${escapeHtml(m.supply_type)} → ${escapeHtml(m.shelter_id)} (${m.distance_km} km, ETA ${m.eta_minutes}m)</div>
            </div>
            <span class="badge ${m.status === "ACTIVE" ? "badge-normal" : "badge-safe"}">${escapeHtml(m.status)}</span>
          </div>
        </div>`
      )
      .join("");
  }

  function bindEvents() {
    document.querySelectorAll(".nav-pill[data-utab]").forEach((pill) => {
      pill.addEventListener("click", () => {
        document.querySelectorAll(".nav-pill[data-utab]").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        const tab = pill.dataset.utab;
        document.querySelectorAll(".user-tab-pane").forEach((pane) => {
          pane.style.display = pane.id === `utab-${tab}` ? "flex" : "none";
        });
      });
    });

    document.getElementById("nearbyHospitalsBtn").addEventListener("click", findNearbyHospitals);

    document.getElementById("userIncidentSelect").addEventListener("change", async (e) => {
      activeIncidentId = e.target.value;
      await loadAll();
    });

    document.getElementById("userRefreshBtn").addEventListener("click", loadAll);

    document.getElementById("userFacilitySearch").addEventListener("input", (e) => {
      searchFilter = e.target.value;
      if (state) renderFacilities();
    });

    document.getElementById("userLogoutBtn").addEventListener("click", async () => {
      await apiFetch("/api/auth/logout", { method: "POST" });
      window.location.href = "/login";
    });

    document.getElementById("userProfileForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiFetch("/api/user/profile", {
          method: "PATCH",
          body: JSON.stringify({ full_name: document.getElementById("profileFullName").value }),
        });
        currentUser = res.user;
        document.getElementById("userAccountBadge").textContent = `${currentUser.full_name} (${currentUser.role})`;
        showToast("Profile name updated.");
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  window.addEventListener("DOMContentLoaded", init);

  async function searchHospitalsByCity() {
    const input = document.getElementById("hospitalCityInput");
    const status = document.getElementById("hospitalCitySearchStatus");
    const results = document.getElementById("hospitalCityResults");
    const btn = document.getElementById("hospitalCitySearchBtn");
    const city = input?.value.trim();
    const state = document.getElementById("hospitalStateSelect")?.value;

    if (!city) {
      status.textContent = "Please enter a city name.";
      return;
    }

    btn.disabled = true;
    status.textContent = "Finding city coordinates...";
    results.innerHTML = "";

    try {
      const location = await apiFetch("/api/maps/geocode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: city + (state ? ", " + state : "") + ", India" })
      });

      if (!location || !Number.isFinite(Number(location.lat)) ||
          !Number.isFinite(Number(location.lng))) {
        throw new Error("Could not locate that city. Try another city name.");
      }

      status.textContent = "Searching real hospitals in " + city + "...";

      const data = await apiFetch("/api/maps/places/hospitals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lat: Number(location.lat),
          lng: Number(location.lng),
          radius_m: 50000,
          query: "hospitals in " + city + (state ? ", " + state : "") + ", India"
        })
      });

      const hospitals = data.facilities || [];

      if (!hospitals.length) {
        status.textContent = "No hospitals found for " + city + ". Try a nearby city.";
        return;
      }

      const safe = value => String(value || "").replace(/[&<>"']/g, ch => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;",
        '"': "&quot;", "'": "&#39;"
      })[ch]);

      results.innerHTML = hospitals.map(h => `
        <div class="saas-card" style="margin:10px 0;padding:14px;">
          <strong>${safe(h.name || "Hospital")}</strong>
          <p>${safe(h.address || "Address unavailable")}</p>
          ${h.phone ? `<p>Phone: ${safe(h.phone)}</p>` : ""}
          ${h.lat && h.lng ? `<a target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(h.lat + "," + h.lng)}">View on Google Maps</a>` : ""}
        </div>
      `).join("");

      status.textContent = hospitals.length + " hospitals found near " + city + ".";
    } catch (error) {
      status.textContent = error.message || "Hospital search failed. Please try again.";
    } finally {
      btn.disabled = false;
    }
  }

  document.getElementById("hospitalCitySearchBtn")?.addEventListener(
    "click", searchHospitalsByCity
  );

  document.getElementById("hospitalCityInput")?.addEventListener("keydown", event => {
    if (event.key === "Enter") searchHospitalsByCity();
  });

})();
