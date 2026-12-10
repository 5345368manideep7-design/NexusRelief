"""
Google Maps Platform Integration Service (Server-Side)
- Places API (New): Hospital & facility discovery (no fabricated capacity/beds)
- Geocoding API: Address <-> Coordinate conversion
- Routes API: Real road-following geometry, distance, and duration (with offline fallback)
- Security: GOOGLE_MAPS_API_KEY stays strictly on the server; never logged or returned to clients.
"""
import os
from typing import Any

from dotenv import load_dotenv
import httpx

from backend.seed import haversine_km

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
load_dotenv(os.path.join(BASE_DIR, ".env"))


class MapsIntegrationError(Exception):
    """Raised when a Google Maps API request fails or returns an error status."""


def _get_server_key() -> str:
    load_dotenv(os.path.join(BASE_DIR, ".env"), override=False)
    return os.environ.get("GOOGLE_MAPS_API_KEY", "").strip()


def _get_browser_key() -> str:
    load_dotenv(os.path.join(BASE_DIR, ".env"), override=False)
    return os.environ.get("GOOGLE_MAPS_BROWSER_KEY", "").strip()


def get_maps_public_config() -> dict[str, Any]:
    """
    Returns safe map configuration for authenticated frontend sessions.
    Never exposes GOOGLE_MAPS_API_KEY; only shares GOOGLE_MAPS_BROWSER_KEY if configured.
    """
    browser_key = _get_browser_key()
    server_key = _get_server_key()
    return {
        "google_maps_js_enabled": bool(browser_key),
        "browser_key": browser_key if browser_key else None,
        "server_apis_configured": bool(server_key),
        "fallback_mode": "leaflet_osm_and_offline_svg",
        "attribution": "Map data © Google / © OpenStreetMap contributors",
    }


def decode_polyline(encoded: str) -> list[list[float]]:
    """Decode Google encoded polyline string into [[lat, lng], ...] coordinates."""
    coords: list[list[float]] = []
    index = 0
    lat = 0
    lng = 0
    length = len(encoded)

    while index < length:
        for is_lng in (False, True):
            shift = 0
            result = 0
            while index < length:
                b = ord(encoded[index]) - 63
                index += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            delta = ~(result >> 1) if (result & 1) else (result >> 1)
            if is_lng:
                lng += delta
            else:
                lat += delta
        coords.append([round(lat / 1e5, 6), round(lng / 1e5, 6)])
    return coords


def search_hospitals_places(
    lat: float,
    lng: float,
    radius_m: int = 6000,
    query: str = "hospital",
    max_results: int = 8,
) -> dict[str, Any]:
    """
    Queries Google Places API (New) for real hospitals/clinics near (lat, lng).
    Returns only verified API fields; never fabricates beds, doctors, or capacity.
    """
    api_key = _get_server_key()
    if not api_key:
        raise MapsIntegrationError("GOOGLE_MAPS_API_KEY is not configured in .env.")

    url = "https://places.googleapis.com/v1/places:searchText"
    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": api_key,
        "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.location,places.nationalPhoneNumber,places.internationalPhoneNumber",
    }
    body = {
        "textQuery": query.strip() or "hospital",
        "maxResultCount": max(1, min(int(max_results), 15)),
        "locationBias": {
            "circle": {
                "center": {"latitude": float(lat), "longitude": float(lng)},
                "radius": float(max(500, min(radius_m, 50000))),
            }
        },
    }

    try:
        with httpx.Client(timeout=10.0) as client:
            resp = client.post(url, headers=headers, json=body)
    except httpx.HTTPError as exc:
        raise MapsIntegrationError(f"Network error contacting Google Places API: {type(exc).__name__}") from exc

    if resp.status_code != 200:
        err_msg = ""
        try:
            err_msg = resp.json().get("error", {}).get("message", "")
        except Exception:
            pass
        raise MapsIntegrationError(
            f"Google Places API returned HTTP {resp.status_code}" + (f": {err_msg}" if err_msg else "")
        )

    raw_places = resp.json().get("places", [])
    facilities = []
    for p in raw_places:
        loc = p.get("location") or {}
        if "latitude" not in loc or "longitude" not in loc:
            continue
        facilities.append(
            {
                "place_id": p.get("id", ""),
                "name": (p.get("displayName") or {}).get("text", "Unnamed Facility"),
                "lat": float(loc["latitude"]),
                "lng": float(loc["longitude"]),
                "address": p.get("formattedAddress", "Address unavailable"),
                "phone": p.get("nationalPhoneNumber") or p.get("internationalPhoneNumber") or "Unavailable",
                "source": "google_places_api",
                "verification_status": "imported",
                "occupancy_source": "unavailable",
            }
        )

    return {
        "source": "google_places_api",
        "count": len(facilities),
        "facilities": facilities,
        "note": "Hospital beds, doctors, and live emergency capacity are not provided by Places API and are marked unavailable.",
    }


def geocode_address(address: str) -> dict[str, Any]:
    """Convert street address or landmark string into validated WGS84 coordinates."""
    api_key = _get_server_key()
    if not api_key:
        raise MapsIntegrationError("GOOGLE_MAPS_API_KEY is not configured in .env.")

    clean_addr = (address or "").strip()
    if len(clean_addr) < 3:
        raise MapsIntegrationError("Address must be at least 3 characters.")

    try:
        with httpx.Client(timeout=10.0) as client:
            resp = client.get(
                "https://maps.googleapis.com/maps/api/geocode/json",
                params={"address": clean_addr, "key": api_key},
            )
    except httpx.HTTPError as exc:
        raise MapsIntegrationError(f"Network error contacting Google Geocoding API: {type(exc).__name__}") from exc

    if resp.status_code != 200:
        raise MapsIntegrationError(f"Google Geocoding API returned HTTP {resp.status_code}")

    data = resp.json()
    status_str = data.get("status", "UNKNOWN")
    if status_str != "OK" or not data.get("results"):
        err_msg = data.get("error_message", status_str)
        raise MapsIntegrationError(f"Geocoding failed ({status_str}): {err_msg}")

    top = data["results"][0]
    loc = top["geometry"]["location"]
    return {
        "lat": float(loc["lat"]),
        "lng": float(loc["lng"]),
        "formatted_address": top.get("formatted_address", clean_addr),
        "place_id": top.get("place_id", ""),
        "source": "google_geocoding_api",
    }


def reverse_geocode(lat: float, lng: float) -> dict[str, Any]:
    """Convert WGS84 coordinates into a formatted street address."""
    api_key = _get_server_key()
    if not api_key:
        raise MapsIntegrationError("GOOGLE_MAPS_API_KEY is not configured in .env.")

    if not (-90.0 <= float(lat) <= 90.0) or not (-180.0 <= float(lng) <= 180.0):
        raise MapsIntegrationError("Latitude/longitude out of valid WGS84 bounds.")

    try:
        with httpx.Client(timeout=10.0) as client:
            resp = client.get(
                "https://maps.googleapis.com/maps/api/geocode/json",
                params={"latlng": f"{float(lat):.6f},{float(lng):.6f}", "key": api_key},
            )
    except httpx.HTTPError as exc:
        raise MapsIntegrationError(f"Network error contacting Google Geocoding API: {type(exc).__name__}") from exc

    if resp.status_code != 200:
        raise MapsIntegrationError(f"Google Geocoding API returned HTTP {resp.status_code}")

    data = resp.json()
    status_str = data.get("status", "UNKNOWN")
    if status_str != "OK" or not data.get("results"):
        err_msg = data.get("error_message", status_str)
        raise MapsIntegrationError(f"Reverse geocoding failed ({status_str}): {err_msg}")

    top = data["results"][0]
    return {
        "lat": float(lat),
        "lng": float(lng),
        "formatted_address": top.get("formatted_address", "Unknown address"),
        "place_id": top.get("place_id", ""),
        "source": "google_geocoding_api",
    }


def compute_google_route(
    origin_lat: float,
    origin_lng: float,
    dest_lat: float,
    dest_lng: float,
    travel_mode: str = "DRIVE",
    allow_fallback: bool = True,
) -> dict[str, Any]:
    """
    Calculates road-following route using Google Routes API v2.
    Explicitly states that calculated routes do NOT verify flood/hazard clearance.
    Falls back cleanly to Haversine estimate if offline/unavailable and allow_fallback=True.
    """
    api_key = _get_server_key()
    if api_key:
        url = "https://routes.googleapis.com/directions/v2:computeRoutes"
        headers = {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": api_key,
            "X-Goog-FieldMask": "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline",
        }
        body = {
            "origin": {"location": {"latLng": {"latitude": float(origin_lat), "longitude": float(origin_lng)}}},
            "destination": {"location": {"latLng": {"latitude": float(dest_lat), "longitude": float(dest_lng)}}},
            "travelMode": travel_mode,
            "computeAlternativeRoutes": False,
        }
        try:
            with httpx.Client(timeout=10.0) as client:
                resp = client.post(url, headers=headers, json=body)
            if resp.status_code == 200:
                routes = resp.json().get("routes", [])
                if routes:
                    r0 = routes[0]
                    dist_km = round(float(r0.get("distanceMeters", 0)) / 1000.0, 2)
                    dur_str = str(r0.get("duration", "0s")).rstrip("s")
                    dur_min = max(1, round(float(dur_str) / 60.0))
                    enc = (r0.get("polyline") or {}).get("encodedPolyline", "")
                    coords = decode_polyline(enc) if enc else [[origin_lat, origin_lng], [dest_lat, dest_lng]]
                    return {
                        "source": "google_routes_api",
                        "distance_km": dist_km,
                        "duration_minutes": dur_min,
                        "polyline": coords,
                        "verified_safe": False,
                        "safety_notice": "Road geometry from Google Routes API; does NOT guarantee flood or closure clearance.",
                    }
            if not allow_fallback:
                err_msg = ""
                try:
                    err_msg = resp.json().get("error", {}).get("message", "")
                except Exception:
                    pass
                raise MapsIntegrationError(
                    f"Google Routes API returned HTTP {resp.status_code}" + (f": {err_msg}" if err_msg else "")
                )
        except httpx.HTTPError as exc:
            if not allow_fallback:
                raise MapsIntegrationError(f"Network error contacting Google Routes API: {type(exc).__name__}") from exc

    if not allow_fallback:
        raise MapsIntegrationError("GOOGLE_MAPS_API_KEY is not configured.")

    # Honest offline fallback
    fallback_km = round(max(0.5, haversine_km(origin_lat, origin_lng, dest_lat, dest_lng) * 1.18), 2)
    fallback_min = max(2, round((fallback_km / 40.0) * 60.0))
    return {
        "source": "offline_fallback",
        "distance_km": fallback_km,
        "duration_minutes": fallback_min,
        "polyline": [[origin_lat, origin_lng], [dest_lat, dest_lng]],
        "verified_safe": False,
        "safety_notice": "Offline fallback straight-line corridor estimate (Google Routes API unavailable).",
    }
