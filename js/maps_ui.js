/**
 * Shared Dual-Mode Geographic Map Renderer for NexusRelief (Owner & User Dashboards)
 * - Uses Google Maps JS API if GOOGLE_MAPS_BROWSER_KEY is configured via /api/maps/config
 * - Uses Leaflet + OpenStreetMap tiles when online without a browser key
 * - Automatically falls back to crisp SVG coordinate projection when offline
 */
window.NexusMapsUI = (() => {
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  class GeoMapController {
    constructor(opts) {
      this.svgId = opts.svgId;
      this.containerId = opts.containerId;
      this.statusBadgeId = opts.statusBadgeId;
      this.onMapClick = opts.onMapClick || null;
      this.layers = {
        warehouses: true,
        hospitals: true,
        incidents: true,
        vehicles: true,
        roads: true,
        routes: true,
      };
      this.mode = "svg"; // 'google' | 'leaflet' | 'svg'
      this.leafletMap = null;
      this.leafletLayers = {};
      this.googleMap = null;
      this.googleOverlays = [];
      this.activeRoute = null;
      this.lastState = null;
    }

    async initEngine(config) {
      const badge = document.getElementById(this.statusBadgeId);
      if (config && config.google_maps_js_enabled && config.browser_key) {
        try {
          await this._loadGoogleMapsScript(config.browser_key);
          this.mode = "google";
          if (badge) badge.textContent = "Google Maps JS";
          return;
        } catch (_err) {
          // Fall through to Leaflet / SVG
        }
      }

      if (window.L) {
        try {
          this._initLeaflet();
          this.mode = "leaflet";
          if (badge) badge.textContent = "OpenStreetMap (Leaflet)";
          return;
        } catch (_err) {
          // Fall through to SVG
        }
      }

      this.mode = "svg";
      if (badge) badge.textContent = "Offline SVG Geo-Graph";
    }

    _loadGoogleMapsScript(apiKey) {
      return new Promise((resolve, reject) => {
        if (window.google && window.google.maps) return resolve();
        const s = document.createElement("script");
        s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}`;
        s.async = true;
        s.onload = () => resolve();
        s.onerror = () => reject(new Error("Google Maps JS failed to load"));
        document.head.appendChild(s);
      });
    }

    _initLeaflet() {
      const container = document.getElementById(this.containerId);
      const svgEl = document.getElementById(this.svgId);
      if (!container) throw new Error("Missing container");
      if (svgEl) svgEl.style.display = "none";

      let div = container.querySelector(".leaflet-host");
      if (!div) {
        div = document.createElement("div");
        div.className = "leaflet-host";
        div.style.cssText = "position:absolute;inset:0;z-index:1;";
        container.appendChild(div);
      }

      this.leafletMap = window.L.map(div, { zoomControl: true }).setView([28.6139, 77.209], 7);
      window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap contributors",
        maxZoom: 19,
      }).addTo(this.leafletMap);

      for (const k of Object.keys(this.layers)) {
        this.leafletLayers[k] = window.L.layerGroup().addTo(this.leafletMap);
      }

      this.leafletMap.on("click", (e) => {
        if (this.onMapClick) {
          this.onMapClick(Number(e.latlng.lat.toFixed(6)), Number(e.latlng.lng.toFixed(6)));
        }
      });
    }

    _initGoogle(centerLat, centerLng) {
      const container = document.getElementById(this.containerId);
      const svgEl = document.getElementById(this.svgId);
      if (svgEl) svgEl.style.display = "none";

      let div = container.querySelector(".gmaps-host");
      if (!div) {
        div = document.createElement("div");
        div.className = "gmaps-host";
        div.style.cssText = "position:absolute;inset:0;z-index:1;";
        container.appendChild(div);
      }

      this.googleMap = new window.google.maps.Map(div, {
        center: { lat: centerLat, lng: centerLng },
        zoom: 11,
        mapTypeControl: true,
        streetViewControl: false,
      });

      this.googleMap.addListener("click", (e) => {
        if (this.onMapClick && e.latLng) {
          this.onMapClick(Number(e.latLng.lat().toFixed(6)), Number(e.latLng.lng().toFixed(6)));
        }
      });
    }

    setLayer(layerName, visible) {
      this.layers[layerName] = Boolean(visible);
      if (this.mode === "leaflet" && this.leafletLayers[layerName]) {
        if (visible) this.leafletLayers[layerName].addTo(this.leafletMap);
        else this.leafletMap.removeLayer(this.leafletLayers[layerName]);
      } else if (this.lastState) {
        this.render(this.lastState);
      }
    }

    setRoute(routeData) {
      this.activeRoute = routeData;
      if (this.lastState) this.render(this.lastState);
    }

    recenter() {
      if (!this.lastState) return;
      const inc = this.lastState.incident;
      if (this.mode === "leaflet" && this.leafletMap) {
        this.leafletMap.setView([inc.center_lat, inc.center_lng], 7);
      } else if (this.mode === "google" && this.googleMap) {
        this.googleMap.setCenter({ lat: inc.center_lat, lng: inc.center_lng });
        this.googleMap.setZoom(7);
      }
    }

    render(state) {
      this.lastState = state;
      if (this.mode === "google") {
        this._renderGoogle(state);
      } else if (this.mode === "leaflet") {
        this._renderLeaflet(state);
      } else {
        this._renderSvg(state);
      }
    }

    _renderGoogle(state) {
      if (!this.googleMap) {
        this._initGoogle(state.incident.center_lat, state.incident.center_lng);
      }
      this.googleOverlays.forEach((o) => o.setMap(null));
      this.googleOverlays = [];
      const gm = window.google.maps;
      const byId = Object.fromEntries(state.locations.map((l) => [l.id, l]));

      if (this.layers.roads) {
        for (const r of state.roads) {
          const a = byId[r.from_id], b = byId[r.to_id];
          if (!a || !b) continue;
          const col = r.status === "blocked" ? "#ef4444" : r.status === "flooded" ? "#f59e0b" : "#94a3b8";
          const line = new gm.Polyline({
            path: [{ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng }],
            strokeColor: col,
            strokeWeight: r.status === "clear" ? 2.5 : 4,
            map: this.googleMap,
          });
          this.googleOverlays.push(line);
        }
      }

      if (this.layers.routes && this.activeRoute && Array.isArray(this.activeRoute.polyline)) {
        const poly = new gm.Polyline({
          path: this.activeRoute.polyline.map(([lat, lng]) => ({ lat, lng })),
          strokeColor: "#6a4dff",
          strokeWeight: 5,
          map: this.googleMap,
        });
        this.googleOverlays.push(poly);
      }

      if (this.layers.incidents) {
        const incMarker = new gm.Marker({
          position: { lat: state.incident.center_lat, lng: state.incident.center_lng },
          title: `Incident: ${state.incident.title}`,
          label: "!",
          map: this.googleMap,
        });
        this.googleOverlays.push(incMarker);
      }

      for (const l of state.locations) {
        if (!l.is_active) continue;
        if (l.kind === "depot" && !this.layers.warehouses) continue;
        if (l.kind === "shelter" && !this.layers.hospitals) continue;
        if (l.kind === "junction") continue;
        const m = new gm.Marker({
          position: { lat: l.lat, lng: l.lng },
          title: `${l.name} (${l.verification_status})`,
          label: l.kind === "depot" ? "W" : "H",
          map: this.googleMap,
        });
        this.googleOverlays.push(m);
      }

      if (this.layers.vehicles) {
        for (const v of state.vehicles) {
          const vm = new gm.Marker({
            position: { lat: v.lat, lng: v.lng },
            title: `${v.id}: ${v.name} (${v.status})`,
            label: "V",
            map: this.googleMap,
          });
          this.googleOverlays.push(vm);
        }
      }
    }

    _renderLeaflet(state) {
      for (const grp of Object.values(this.leafletLayers)) grp.clearLayers();
      const L = window.L;
      const byId = Object.fromEntries(state.locations.map((l) => [l.id, l]));

      for (const r of state.roads) {
        const a = byId[r.from_id], b = byId[r.to_id];
        if (!a || !b) continue;
        const color = r.status === "blocked" ? "#ef4444" : r.status === "flooded" ? "#f59e0b" : "#94a3b8";
        L.polyline([[a.lat, a.lng], [b.lat, b.lng]], {
          color,
          weight: r.status === "clear" ? 3 : 4,
          dashArray: r.status === "clear" ? null : "6 5",
        })
          .bindPopup(`<b>Road ${escapeHtml(r.id)}</b><br>Status: ${escapeHtml(r.status)}<br>Source: ${escapeHtml(r.network_source)}`)
          .addTo(this.leafletLayers.roads);
      }

      if (this.activeRoute && Array.isArray(this.activeRoute.polyline)) {
        L.polyline(this.activeRoute.polyline, { color: "#6a4dff", weight: 5 })
          .bindPopup(`<b>Calculated Route</b><br>${this.activeRoute.distance_km} km · ${this.activeRoute.duration_minutes} min<br>Source: ${escapeHtml(this.activeRoute.source)}`)
          .addTo(this.leafletLayers.routes);
      }

      L.circleMarker([state.incident.center_lat, state.incident.center_lng], {
        radius: 10,
        color: "#f97316",
        fillColor: "#f97316",
        fillOpacity: 0.45,
      })
        .bindPopup(`<b>Incident: ${escapeHtml(state.incident.title)}</b><br>Severity: ${escapeHtml(state.incident.severity)}`)
        .addTo(this.leafletLayers.incidents);

      for (const l of state.locations) {
        if (!l.is_active) continue;
        if (l.kind === "depot") {
          L.circleMarker([l.lat, l.lng], { radius: 8, color: "#059669", fillColor: "#10b981", fillOpacity: 0.9 })
            .bindPopup(`<b>Warehouse: ${escapeHtml(l.name)}</b><br>${l.lat.toFixed(4)}, ${l.lng.toFixed(4)}`)
            .addTo(this.leafletLayers.warehouses);
        } else if (l.kind === "shelter") {
          const col = l.verification_status === "owner_verified" ? "#2563eb" : "#ef4444";
          L.circleMarker([l.lat, l.lng], { radius: 8, color: col, fillColor: col, fillOpacity: 0.85 })
            .bindPopup(`<b>${escapeHtml(l.name)}</b><br>Status: ${escapeHtml(l.verification_status)}<br>Occupancy: ${escapeHtml(l.occupancy_source)}`)
            .addTo(this.leafletLayers.hospitals);
        }
      }

      for (const v of state.vehicles) {
        L.circleMarker([v.lat, v.lng], { radius: 6, color: "#6a4dff", fillColor: "#6a4dff", fillOpacity: 0.9 })
          .bindPopup(`<b>${escapeHtml(v.id)} · ${escapeHtml(v.name)}</b><br>Status: ${escapeHtml(v.status)} (${escapeHtml(v.telemetry_source)})`)
          .addTo(this.leafletLayers.vehicles);
      }
    }

    _renderSvg(state) {
      const svg = document.getElementById(this.svgId);
      if (!svg) return;
      svg.style.display = "block";
      const locs = state.locations;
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
      const byId = Object.fromEntries(locs.map((l) => [l.id, l]));
      let out = "";

      if (this.layers.roads) {
        for (const r of state.roads) {
          const a = byId[r.from_id], b = byId[r.to_id];
          if (!a || !b) continue;
          const [x1, y1] = proj(a.lat, a.lng);
          const [x2, y2] = proj(b.lat, b.lng);
          const color = r.status === "blocked" ? "#ef4444" : r.status === "flooded" ? "#f59e0b" : "#cbd5e1";
          const dash = r.status === "clear" ? "" : "6 5";
          out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="3.5" stroke-dasharray="${dash}" stroke-linecap="round"/>`;
        }
      }

      if (this.layers.routes && this.activeRoute && Array.isArray(this.activeRoute.polyline)) {
        const pts = this.activeRoute.polyline.map(([lat, lng]) => proj(lat, lng).join(",")).join(" ");
        out += `<polyline points="${pts}" fill="none" stroke="#6a4dff" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>`;
      }

      if (this.layers.incidents) {
        const [ix, iy] = proj(state.incident.center_lat, state.incident.center_lng);
        out += `<circle cx="${ix}" cy="${iy}" r="16" fill="rgba(249,115,22,0.18)" stroke="#f97316" stroke-width="2" stroke-dasharray="4 3"/>`;
      }

      for (const l of locs) {
        if (!l.is_active) continue;
        const [x, y] = proj(l.lat, l.lng);
        if (l.kind === "depot" && this.layers.warehouses) {
          out += `<g><rect x="${x - 11}" y="${y - 11}" width="22" height="22" rx="6" fill="#fff" stroke="#10b981" stroke-width="2.5"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-size="11" font-weight="800" fill="#059669">W</text><text x="${x}" y="${y - 16}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#111827">${escapeHtml(l.name)}</text></g>`;
        } else if (l.kind === "shelter" && this.layers.hospitals) {
          const col = l.verification_status === "owner_verified" ? "#2563eb" : "#ef4444";
          out += `<g><circle cx="${x}" cy="${y}" r="11" fill="${col}" stroke="#fff" stroke-width="2"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-size="13" font-weight="800" fill="#fff">+</text><text x="${x}" y="${y - 16}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#111827">${escapeHtml(l.name)}</text></g>`;
        } else if (l.kind === "junction" && this.layers.roads) {
          out += `<circle cx="${x}" cy="${y}" r="4.5" fill="#fff" stroke="#94a3b8" stroke-width="1.8"/>`;
        }
      }

      if (this.layers.vehicles) {
        for (const v of state.vehicles) {
          const [vx, vy] = proj(v.lat, v.lng);
          const fill = v.kind === "drone" ? "#7c3aed" : v.kind === "amphibious" ? "#10b981" : "#2563eb";
          out += `<g><rect x="${vx - 8}" y="${vy - 8}" width="16" height="16" rx="4" fill="${fill}" stroke="#fff" stroke-width="2"/><text x="${vx}" y="${vy + 20}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#111827">${escapeHtml(v.id)}</text></g>`;
        }
      }

      svg.innerHTML = out;
      if (!svg.dataset.clickBound) {
        svg.dataset.clickBound = "1";
        svg.addEventListener("click", (evt) => {
          if (!this.onMapClick || !this.lastState) return;
          const rect = svg.getBoundingClientRect();
          const px = ((evt.clientX - rect.left) / rect.width) * 900;
          const py = ((evt.clientY - rect.top) / rect.height) * 500;
          const lng = minLng + ((px - 80) / 740) * spanLng;
          const lat = minLat + ((440 - py) / 380) * spanLat;
          if (-90 <= lat && lat <= 90 && -180 <= lng && lng <= 180) {
            this.onMapClick(Number(lat.toFixed(6)), Number(lng.toFixed(6)));
          }
        });
      }
    }
  }

  return { GeoMapController };
})();
