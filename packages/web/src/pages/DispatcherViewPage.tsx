import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

const ADMIN_KEY_STORAGE = 'disasterdispatch.adminKey';
const MAP_CENTER: L.LatLngExpression = [34.05, -118.24];

type Person = {
  id: string;
  name: string;
  phone: string;
  lat: number;
  lng: number;
  created_at: string;
  location_label?: string | null;
};
type Point = { lat: number; lng: number };
type Driver = Person & { available: boolean };
type ZoneGeometry = GeoJSON.Polygon | GeoJSON.MultiPolygon;
type Zone = {
  id: string;
  source: string;
  severity: 'approaching' | 'imminent';
  active: boolean;
  lat: number;
  lng: number;
  geometry: string | ZoneGeometry | null;
  created_at: string;
  updated_at: string;
};
type TransportRequest = {
  id: string;
  resident_id: string;
  resident_name: string;
  resident_lat: number;
  resident_lng: number;
  tier: 'approaching' | 'imminent';
  status: 'waiting' | 'assigned';
  priority: number;
  notes: string | null;
  created_at: string;
  driver_id: string | null;
  driver_name: string | null;
  driver_lat: number | null;
  driver_lng: number | null;
  latest_driver_id: string | null;
  dispatch_status: 'pending' | 'accepted' | 'declined' | 'completed' | null;
};
type DispatcherData = {
  drivers: Driver[];
  residents: Person[];
  zones: Zone[];
  requests: TransportRequest[];
  approaching_radius_m: number;
  imminent_radius_m: number;
  driver_request_radius_m: number;
  generated_at: string;
};
type LinkStatus = 'ASSIGNED' | 'DRIVER REQUEST SENT' | 'CAN PICK UP' | 'NO DRIVER IN RANGE';
type DispatchLink = {
  request: TransportRequest;
  driver: Driver | null;
  distanceM: number | null;
  status: LinkStatus;
};
type LayerView = 'users' | 'drivers' | 'zones' | 'requests';
type SelectedObject = { kind: Exclude<LayerView, 'requests'>; id: string };

function metersBetween(a: Point, b: Point): number {
  const radians = Math.PI / 180;
  const lat1 = a.lat * radians;
  const lat2 = b.lat * radians;
  const deltaLat = (b.lat - a.lat) * radians;
  const deltaLng = (b.lng - a.lng) * radians;
  const h = Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function distanceLabel(distanceM: number | null): string {
  if (distanceM === null || !Number.isFinite(distanceM)) return '—';
  const miles = distanceM / 1609.344;
  return miles < 0.1 ? Math.round(distanceM) + ' m' : miles.toFixed(1) + ' mi';
}

function relativeLocationLabel(origin: Point, destination: Point): string {
  const distanceM = metersBetween(origin, destination);
  if (distanceM < 25) return 'AT DRIVER LOCATION';

  const radians = Math.PI / 180;
  const latitude1 = origin.lat * radians;
  const latitude2 = destination.lat * radians;
  const deltaLng = (destination.lng - origin.lng) * radians;
  const y = Math.sin(deltaLng) * Math.cos(latitude2);
  const x = Math.cos(latitude1) * Math.sin(latitude2) -
    Math.sin(latitude1) * Math.cos(latitude2) * Math.cos(deltaLng);
  const bearing = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return `${distanceLabel(distanceM)} ${directions[Math.round(bearing / 45) % directions.length]}`;
}

function selectedDriverRequestStatus(
  request: TransportRequest,
  driver: Driver,
  distanceM: number,
  radiusM: number,
): string {
  if (request.status === 'assigned') {
    return request.driver_id === driver.id ? 'ASSIGNED TO THIS DRIVER' : 'ASSIGNED TO ANOTHER DRIVER';
  }
  if (request.dispatch_status === 'pending') {
    return request.latest_driver_id === driver.id ? 'OFFERED TO THIS DRIVER' : 'OFFERED TO ANOTHER DRIVER';
  }
  if (distanceM > radiusM) return 'OUTSIDE PICKUP RADIUS';
  if (!driver.available) return 'DRIVER UNAVAILABLE';
  return 'CAN PICK UP';
}

function registrationLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'UNKNOWN'
    : date.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
}

function residentLocationLabel(resident: Person): string {
  const point = `${Number(resident.lat).toFixed(5)}, ${Number(resident.lng).toFixed(5)}`;
  const address = resident.location_label?.trim();
  return address && address !== point ? `${address} · ${point}` : point;
}

function safeGeometry(zone: Zone): ZoneGeometry | null {
  try {
    const parsed = typeof zone.geometry === 'string' ? JSON.parse(zone.geometry) as GeoJSON.Geometry : zone.geometry;
    if (parsed?.type === 'Polygon' || parsed?.type === 'MultiPolygon') return parsed as ZoneGeometry;
  } catch {
    return null;
  }
  return null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
}

function circleMarker(
  position: L.LatLngExpression,
  kind: 'resident' | 'driver',
  popup: string,
): L.CircleMarker {
  const marker = L.circleMarker(position, kind === 'resident'
    ? { radius: 7, color: '#1d4f75', weight: 2, fillColor: '#72b8e3', fillOpacity: 1 }
    : { radius: 8, color: '#f7f5ee', weight: 2, fillColor: '#45856e', fillOpacity: 1 });
  marker.bindPopup(popup);
  return marker;
}

function arrowAngle(driver: Point, resident: Point): number {
  const radians = Math.PI / 180;
  const latitude1 = driver.lat * radians;
  const latitude2 = resident.lat * radians;
  const deltaLng = (resident.lng - driver.lng) * radians;
  const y = Math.sin(deltaLng) * Math.cos(latitude2);
  const x = Math.cos(latitude1) * Math.sin(latitude2) -
    Math.sin(latitude1) * Math.cos(latitude2) * Math.cos(deltaLng);
  return Math.atan2(y, x) * 180 / Math.PI - 90;
}

export default function DispatcherViewPage() {
  const [apiKey, setApiKey] = useState(() => window.sessionStorage.getItem(ADMIN_KEY_STORAGE) ?? '');
  const [data, setData] = useState<DispatcherData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [respondingRequestId, setRespondingRequestId] = useState<string | null>(null);
  const [decisionFeedback, setDecisionFeedback] = useState<{
    requestId: string;
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [usersEnabled, setUsersEnabled] = useState(true);
  const [driversEnabled, setDriversEnabled] = useState(true);
  const [zonesEnabled, setZonesEnabled] = useState(true);
  const [layerView, setLayerView] = useState<LayerView>('users');
  const [selectedObject, setSelectedObject] = useState<SelectedObject | null>(null);
  const [radiiEnabled, setRadiiEnabled] = useState(true);
  const [hiddenUsers, setHiddenUsers] = useState<Set<string>>(() => new Set());
  const [hiddenDrivers, setHiddenDrivers] = useState<Set<string>>(() => new Set());
  const [hiddenZones, setHiddenZones] = useState<Set<string>>(() => new Set());
  const [search, setSearch] = useState('');
  const [isDrawing, setIsDrawing] = useState(false);
  const [drawVertices, setDrawVertices] = useState<L.LatLng[]>([]);
  const [zoneSeverity, setZoneSeverity] = useState<'approaching' | 'imminent'>('imminent');
  const [savingZone, setSavingZone] = useState(false);
  const [lastUpdated, setLastUpdated] = useState('');
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const dataFingerprintRef = useRef('');
  const zonesLayerRef = useRef<L.FeatureGroup | null>(null);
  const usersLayerRef = useRef<L.FeatureGroup | null>(null);
  const driversLayerRef = useRef<L.FeatureGroup | null>(null);
  const radiiLayerRef = useRef<L.FeatureGroup | null>(null);
  const linksLayerRef = useRef<L.FeatureGroup | null>(null);
  const drawingLayerRef = useRef<L.FeatureGroup | null>(null);

  const focusObject = useCallback((selection: SelectedObject, point: Point) => {
    setSelectedObject(selection);
    setRightCollapsed(false);
    mapRef.current?.flyTo(
      [point.lat, point.lng],
      Math.max(mapRef.current.getZoom(), 13),
      { animate: true, duration: 0.75, easeLinearity: 0.25 },
    );
  }, []);

  const refreshOverview = useCallback(async () => {
    const key = apiKey.trim();
    if (!key) return;
    setLoading(true);
    try {
      const response = await fetch('/api/v1/admin/overview', { headers: { 'x-api-key': key } });
      const result = await response.json() as DispatcherData & { error?: string };
      if (!response.ok) {
        throw new Error(response.status === 401 ? 'That admin key was not accepted.' : result.error ?? 'Could not load dispatcher data.');
      }
      const fingerprint = JSON.stringify({ ...result, generated_at: undefined });
      if (fingerprint !== dataFingerprintRef.current) {
        dataFingerprintRef.current = fingerprint;
        setData(result);
      }
      setError('');
      setLastUpdated(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
      window.sessionStorage.setItem(ADMIN_KEY_STORAGE, key);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Could not load dispatcher data.');
    } finally {
      setLoading(false);
    }
  }, [apiKey]);

  const respondToTransportRequest = useCallback(async (
    link: DispatchLink,
    response: 'ACCEPT' | 'DECLINE',
  ) => {
    if (!link.driver || !apiKey.trim()) return;
    setRespondingRequestId(link.request.id);
    setDecisionFeedback(null);
    try {
      const result = await fetch(
        `/api/v1/admin/overview/transport-requests/${encodeURIComponent(link.request.id)}/respond`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey.trim(),
          },
          body: JSON.stringify({ driverId: link.driver.id, response }),
        },
      );
      const body = await result.json().catch(() => ({})) as { error?: string };
      if (!result.ok) throw new Error(body.error ?? 'Could not record the driver response.');
      setDecisionFeedback({
        requestId: link.request.id,
        kind: 'success',
        message: response === 'ACCEPT'
          ? `${link.driver.name} accepted. The resident will see the update in chat.`
          : `${link.driver.name} rejected. The resident will see the update in chat.`,
      });
      await refreshOverview();
    } catch (responseError) {
      setDecisionFeedback({
        requestId: link.request.id,
        kind: 'error',
        message: responseError instanceof Error ? responseError.message : 'Could not record the driver response.',
      });
      await refreshOverview();
    } finally {
      setRespondingRequestId(null);
    }
  }, [apiKey, refreshOverview]);

  useEffect(() => {
    if (!apiKey.trim()) return;
    void refreshOverview();
    const timer = window.setInterval(() => void refreshOverview(), 5000);
    return () => window.clearInterval(timer);
  }, [apiKey, refreshOverview]);

  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;
    const map = L.map(mapContainerRef.current, { zoomControl: true, preferCanvas: true })
      .setView(MAP_CENTER, 11);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);
    const zones = L.featureGroup().addTo(map);
    const radii = L.featureGroup().addTo(map);
    const links = L.featureGroup().addTo(map);
    const users = L.featureGroup().addTo(map);
    const drivers = L.featureGroup().addTo(map);
    const drawing = L.featureGroup().addTo(map);
    mapRef.current = map;
    zonesLayerRef.current = zones;
    radiiLayerRef.current = radii;
    linksLayerRef.current = links;
    usersLayerRef.current = users;
    driversLayerRef.current = drivers;
    drawingLayerRef.current = drawing;
    return () => {
      map.remove();
      mapRef.current = null;
      zonesLayerRef.current = null;
      radiiLayerRef.current = null;
      linksLayerRef.current = null;
      usersLayerRef.current = null;
      driversLayerRef.current = null;
      drawingLayerRef.current = null;
    };
  }, []);

  const dispatchLinks = useMemo<DispatchLink[]>(() => {
    if (!data) return [];
    const reservedDriverIds = new Set(data.requests.flatMap((request) => {
      const occupied = request.status === 'assigned' ? request.driver_id :
        request.dispatch_status === 'pending' ? request.latest_driver_id : null;
      return occupied ? [occupied] : [];
    }));
    return data.requests.map((request) => {
      const resident = { lat: Number(request.resident_lat), lng: Number(request.resident_lng) };
      if (request.status === 'assigned' && request.driver_id) {
        const driver = data.drivers.find((item) => item.id === request.driver_id) ?? null;
        return {
          request,
          driver,
          distanceM: driver ? metersBetween(driver, resident) : null,
          status: 'ASSIGNED' as const,
        };
      }
      if (request.dispatch_status === 'pending' && request.latest_driver_id) {
        const driver = data.drivers.find((item) => item.id === request.latest_driver_id) ?? null;
        return {
          request,
          driver,
          distanceM: driver ? metersBetween(driver, resident) : null,
          status: 'DRIVER REQUEST SENT' as const,
        };
      }
      const candidate = data.drivers
        .filter((driver) => driver.available && !reservedDriverIds.has(driver.id) &&
          !(request.dispatch_status === 'declined' && driver.id === request.latest_driver_id))
        .map((driver) => ({ driver, distanceM: metersBetween(driver, resident) }))
        .filter((item) => item.distanceM <= data.driver_request_radius_m)
        .sort((a, b) => a.distanceM - b.distanceM)[0];
      if (!candidate) return { request, driver: null, distanceM: null, status: 'NO DRIVER IN RANGE' as const };
      reservedDriverIds.add(candidate.driver.id);
      return { request, driver: candidate.driver, distanceM: candidate.distanceM, status: 'CAN PICK UP' as const };
    });
  }, [data]);

  useEffect(() => {
    const map = mapRef.current;
    const zonesLayer = zonesLayerRef.current;
    const usersLayer = usersLayerRef.current;
    const driversLayer = driversLayerRef.current;
    const radiiLayer = radiiLayerRef.current;
    const linksLayer = linksLayerRef.current;
    if (!map || !zonesLayer || !usersLayer || !driversLayer || !radiiLayer || !linksLayer || !data) return;

    zonesLayer.clearLayers();
    if (zonesEnabled) {
      for (const zone of data.zones) {
        if (hiddenZones.has(zone.id)) continue;
        const geometry = safeGeometry(zone);
        if (!geometry) continue;
        const zoneColor = zone.active ? zone.severity === 'imminent' ? '#c84a36' : '#c57a32' : '#77766f';
        const layer = L.geoJSON(geometry, {
          style: {
            color: zoneColor,
            weight: 2,
            opacity: zone.active ? 0.88 : 0.56,
            fillColor: zoneColor,
            fillOpacity: zone.active ? 0.11 : 0.045,
            dashArray: zone.active ? undefined : '5 6',
          },
          onEachFeature: (_feature, featureLayer) => {
            featureLayer.bindPopup(
              '<strong>Zone ' + escapeHtml(zone.id.slice(0, 8)) + '</strong>' +
              '<br/>SEVERITY: ' + escapeHtml(zone.severity.toUpperCase()) +
              '<br/>SOURCE: ' + escapeHtml(zone.source.toUpperCase()) +
              '<br/>STATUS: ' + (zone.active ? 'ACTIVE' : 'INACTIVE'),
            );
            featureLayer.on('click', () => focusObject({ kind: 'zones', id: zone.id }, zone));
          },
        });
        zonesLayer.addLayer(layer);
      }
    }

    usersLayer.clearLayers();
    if (usersEnabled) {
      for (const resident of data.residents) {
        if (hiddenUsers.has(resident.id)) continue;
        const popup = '<strong>' + escapeHtml(resident.name) + '</strong>' +
          '<br/>USER // ' + escapeHtml(resident.id.slice(0, 8)) +
          '<br/>LOCATION: ' + Number(resident.lat).toFixed(5) + ', ' + Number(resident.lng).toFixed(5);
        circleMarker([resident.lat, resident.lng], 'resident', popup)
          .on('click', () => focusObject({ kind: 'users', id: resident.id }, resident))
          .addTo(usersLayer);
      }
    }

    driversLayer.clearLayers();
    if (driversEnabled) {
      for (const driver of data.drivers) {
        if (hiddenDrivers.has(driver.id)) continue;
        const popup = '<strong>' + escapeHtml(driver.name) + '</strong>' +
          '<br/>DRIVER // ' + escapeHtml(driver.id.slice(0, 8)) +
          '<br/>STATUS: ' + (driver.available ? 'AVAILABLE' : 'ON ASSIGNMENT') +
          '<br/>LOCATION: ' + Number(driver.lat).toFixed(5) + ', ' + Number(driver.lng).toFixed(5);
        circleMarker([driver.lat, driver.lng], 'driver', popup)
          .on('click', () => focusObject({ kind: 'drivers', id: driver.id }, driver))
          .addTo(driversLayer);
      }
    }

    radiiLayer.clearLayers();
    if (radiiEnabled && usersEnabled) {
      for (const resident of data.residents) {
        if (hiddenUsers.has(resident.id)) continue;
        L.circle([resident.lat, resident.lng], {
          radius: data.approaching_radius_m,
          color: '#3a83b4',
          weight: 1,
          opacity: 0.58,
          dashArray: '5 6',
          fillColor: '#72b8e3',
          fillOpacity: 0.018,
        }).addTo(radiiLayer);
        L.circle([resident.lat, resident.lng], {
          radius: data.imminent_radius_m,
          color: '#1d4f75',
          weight: 1.5,
          opacity: 0.75,
          fillColor: '#1d4f75',
          fillOpacity: 0.04,
        }).addTo(radiiLayer);
      }
    }

    linksLayer.clearLayers();
    for (const link of dispatchLinks) {
      const residentVisible = usersEnabled && !hiddenUsers.has(link.request.resident_id);
      const driverVisible = link.driver && driversEnabled && !hiddenDrivers.has(link.driver.id);
      if (!residentVisible || !driverVisible || !link.driver) continue;
      const resident = { lat: Number(link.request.resident_lat), lng: Number(link.request.resident_lng) };
      const color = link.status === 'ASSIGNED' ? '#b9412a' :
        link.status === 'DRIVER REQUEST SENT' ? '#bc7937' : '#353a34';
      const dashArray = link.status === 'CAN PICK UP' ? '3 6' : link.status === 'DRIVER REQUEST SENT' ? '8 5' : undefined;
      L.polyline([[link.driver.lat, link.driver.lng], [resident.lat, resident.lng]], {
        color,
        weight: 2.5,
        opacity: 0.88,
        dashArray,
      }).bindPopup(
        '<strong>' + link.status + '</strong><br/>' + escapeHtml(link.driver.name) + ' → ' +
        escapeHtml(link.request.resident_name) + '<br/>SEPARATION: ' + distanceLabel(link.distanceM),
      ).addTo(linksLayer);
      const angle = arrowAngle(link.driver, resident);
      L.marker([resident.lat, resident.lng], {
        interactive: false,
        icon: L.divIcon({
          className: 'dispatcher-arrow-icon',
          html: '<span style="color:' + color + ';transform:rotate(' + angle.toFixed(1) + 'deg)">➤</span>',
          iconSize: [20, 20],
          iconAnchor: [10, 10],
        }),
      }).addTo(linksLayer);
    }
  }, [data, dispatchLinks, usersEnabled, driversEnabled, zonesEnabled, radiiEnabled, hiddenUsers, hiddenDrivers, hiddenZones, focusObject]);

  useEffect(() => {
    const map = mapRef.current;
    const drawing = drawingLayerRef.current;
    if (!map || !drawing) return;
    const onMapClick = (event: L.LeafletMouseEvent) => {
      if (!isDrawing) return;
      const points = [...drawVertices, event.latlng];
      setDrawVertices(points);
      drawing.clearLayers();
      points.forEach((point) => L.circleMarker(point, {
        radius: 5, color: '#171715', weight: 2, fillColor: '#fff06a', fillOpacity: 1,
      }).addTo(drawing));
      if (points.length > 1) {
        L.polyline(points, { color: '#171715', weight: 3, dashArray: '7 5' }).addTo(drawing);
      }
    };
    map.on('click', onMapClick);
    if (isDrawing) map.doubleClickZoom.disable();
    else map.doubleClickZoom.enable();
    return () => {
      map.off('click', onMapClick);
      map.doubleClickZoom.enable();
    };
  }, [isDrawing, drawVertices]);

  const displaySearch = search.trim().toLowerCase();
  const residents = (data?.residents ?? []).filter((item) => !displaySearch || (item.name + ' ' + item.id).toLowerCase().includes(displaySearch));
  const drivers = (data?.drivers ?? []).filter((item) => !displaySearch || (item.name + ' ' + item.id).toLowerCase().includes(displaySearch));
  const zones = (data?.zones ?? []).filter((item) => !displaySearch || (item.id + ' ' + item.source + ' ' + item.severity).toLowerCase().includes(displaySearch));
  const transportRequests = (data?.requests ?? []).filter((item) =>
    !displaySearch || `${item.resident_name} ${item.resident_id} ${item.notes ?? ''}`.toLowerCase().includes(displaySearch),
  );

  const nearestDriverDistance = (resident: Person): number | null => {
    if (!data?.drivers.length) return null;
    return Math.min(...data.drivers.map((driver) => metersBetween(resident, driver)));
  };
  const nearestResidentDistance = (driver: Driver): number | null => {
    if (!data?.residents.length) return null;
    return Math.min(...data.residents.map((resident) => metersBetween(driver, resident)));
  };
  const nearestResidentToZone = (zone: Zone): number | null => {
    if (!data?.residents.length) return null;
    return Math.min(...data.residents.map((resident) => metersBetween(zone, resident)));
  };
  const selectedUser = selectedObject?.kind === 'users'
    ? data?.residents.find((resident) => resident.id === selectedObject.id)
    : undefined;
  const selectedDriver = selectedObject?.kind === 'drivers'
    ? data?.drivers.find((driver) => driver.id === selectedObject.id)
    : undefined;
  const selectedZone = selectedObject?.kind === 'zones'
    ? data?.zones.find((zone) => zone.id === selectedObject.id)
    : undefined;
  const selectedLinks = selectedUser
    ? dispatchLinks.filter((link) => link.request.resident_id === selectedUser.id)
    : selectedDriver
      ? dispatchLinks.filter((link) => link.driver?.id === selectedDriver.id)
      : [];
  const selectedDriverRequests = selectedDriver && data
    ? data.requests.map((request) => {
      const pickup = { lat: Number(request.resident_lat), lng: Number(request.resident_lng) };
      const distanceM = metersBetween(selectedDriver, pickup);
      return {
        request,
        distanceM,
        relativeLocation: relativeLocationLabel(selectedDriver, pickup),
        status: selectedDriverRequestStatus(request, selectedDriver, distanceM, data.driver_request_radius_m),
      };
    }).sort((left, right) => left.distanceM - right.distanceM)
    : [];

  const focusTransportRequest = (request: TransportRequest) => {
    setUsersEnabled(true);
    setHiddenUsers((current) => {
      if (!current.has(request.resident_id)) return current;
      const next = new Set(current);
      next.delete(request.resident_id);
      return next;
    });
    focusObject(
      { kind: 'users', id: request.resident_id },
      { lat: Number(request.resident_lat), lng: Number(request.resident_lng) },
    );
  };

  const clearDrawing = () => {
    setDrawVertices([]);
    drawingLayerRef.current?.clearLayers();
  };
  const beginDrawing = () => {
    clearDrawing();
    setIsDrawing(true);
  };
  const cancelDrawing = () => {
    setIsDrawing(false);
    clearDrawing();
  };
  const saveZone = async () => {
    if (drawVertices.length < 3 || !apiKey.trim()) return;
    setSavingZone(true);
    setError('');
    const ring = drawVertices.map((point) => [point.lng, point.lat]);
    ring.push([drawVertices[0]!.lng, drawVertices[0]!.lat]);
    try {
      const response = await fetch('/api/v1/admin/overview/zones/polygon', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.trim() },
        body: JSON.stringify({ severity: zoneSeverity, polygon: [ring] }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not save the zone.');
      setIsDrawing(false);
      clearDrawing();
      await refreshOverview();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Could not save the zone.');
    } finally {
      setSavingZone(false);
    }
  };

  const clearKey = () => {
    window.sessionStorage.removeItem(ADMIN_KEY_STORAGE);
    setApiKey('');
    setData(null);
    dataFingerprintRef.current = '';
    setError('');
  };

  return (
    <main className="incident-console dispatcher-console">
      {!leftCollapsed ? (
        <aside className="dispatcher-panel dispatcher-panel--left" aria-label="Dispatcher map layers">
          <div className="dispatcher-panel__heading">
            <span>dispatcher layers // live</span>
            <button className="panel-collapse-button" aria-label="Collapse layers panel" onClick={() => setLeftCollapsed(true)} type="button">‹</button>
          </div>
          <div className="dispatcher-panel__body">
            <div className="dispatcher-feed-state">
              <span className={data ? 'is-live' : ''} />
              {data ? 'ADMIN DATA LIVE' : loading ? 'CONNECTING' : 'ADMIN KEY REQUIRED'}
              {lastUpdated && <small>UPDATED {lastUpdated}</small>}
            </div>
            {!data && (
              <form className="dispatcher-auth" onSubmit={(event) => { event.preventDefault(); void refreshOverview(); }}>
                <p className="section-rule-title">CONNECT SECURELY</p>
                <p className="dispatcher-muted">This view contains resident and driver locations. Enter the ADMIN_API_KEY from your local .env file.</p>
                <label htmlFor="dispatcher-admin-key">ADMIN API KEY</label>
                <input id="dispatcher-admin-key" autoComplete="current-password" onChange={(event) => setApiKey(event.target.value)} type="password" value={apiKey} />
                <button className="console-button console-button--primary" disabled={!apiKey.trim() || loading} type="submit">{loading ? 'Connecting…' : 'Connect to live data'}</button>
              </form>
            )}
            {data && (
              <>
                <div className="dispatcher-key-row">
                  <span>{data.residents.length} users · {data.drivers.length} drivers · {data.zones.length} zones</span>
                  <button type="button" onClick={clearKey}>Lock view</button>
                </div>
                <label className="dispatcher-search">
                  <span>FILTER OBJECTS</span>
                  <input onChange={(event) => setSearch(event.target.value)} placeholder="Name, ID, severity…" value={search} />
                </label>
                <nav className="dispatcher-object-tabs" aria-label="Object categories">
                  <button aria-selected={layerView === 'users'} className="dispatcher-object-tab dispatcher-object-tab--users" onClick={() => setLayerView('users')} type="button">Users <b>{data.residents.length}</b></button>
                  <button aria-selected={layerView === 'drivers'} className="dispatcher-object-tab dispatcher-object-tab--drivers" onClick={() => setLayerView('drivers')} type="button">Drivers <b>{data.drivers.length}</b></button>
                  <button aria-selected={layerView === 'zones'} className="dispatcher-object-tab dispatcher-object-tab--zones" onClick={() => setLayerView('zones')} type="button">Zones <b>{data.zones.length}</b></button>
                  <button aria-selected={layerView === 'requests'} className="dispatcher-object-tab dispatcher-object-tab--requests" onClick={() => setLayerView('requests')} type="button">Transport <b>{data.requests.length}</b></button>
                </nav>

                {layerView === 'users' && (
                  <section className="dispatcher-category-view dispatcher-category-view--users">
                    <label className="dispatcher-category-enable"><input checked={usersEnabled} onChange={(event) => setUsersEnabled(event.target.checked)} type="checkbox" /> Show user markers</label>
                    <label className="dispatcher-radius-toggle"><input checked={radiiEnabled} onChange={(event) => setRadiiEnabled(event.target.checked)} type="checkbox" /> Show scan radius</label>
                    <p className="dispatcher-radius-note">ADVISORY {distanceLabel(data.approaching_radius_m)} · IMMINENT {distanceLabel(data.imminent_radius_m)}</p>
                    <div className="dispatcher-object-list">
                      {residents.map((resident) => (
                        <div className="dispatcher-object-row dispatcher-object-row--user" key={resident.id}>
                          <input checked={!hiddenUsers.has(resident.id)} onChange={() => setHiddenUsers((current) => { const next = new Set(current); next.has(resident.id) ? next.delete(resident.id) : next.add(resident.id); return next; })} type="checkbox" />
                          <button
                            aria-label={`Focus map and show details for ${resident.name}`}
                            className="dispatcher-object-row__select"
                            onClick={() => focusObject({ kind: 'users', id: resident.id }, resident)}
                            type="button"
                          >
                            <span className="dispatcher-object-row__name">{resident.name}</span>
                            <small>{distanceLabel(nearestDriverDistance(resident))}</small>
                          </button>
                        </div>
                      ))}
                      {residents.length === 0 && <p className="dispatcher-muted">No matching users.</p>}
                    </div>
                  </section>
                )}

                {layerView === 'drivers' && (
                  <section className="dispatcher-category-view dispatcher-category-view--drivers">
                    <label className="dispatcher-category-enable"><input checked={driversEnabled} onChange={(event) => setDriversEnabled(event.target.checked)} type="checkbox" /> Show driver markers</label>
                    <div className="dispatcher-object-list">
                      {drivers.map((driver) => (
                        <div className="dispatcher-object-row dispatcher-object-row--driver" key={driver.id}>
                          <input checked={!hiddenDrivers.has(driver.id)} onChange={() => setHiddenDrivers((current) => { const next = new Set(current); next.has(driver.id) ? next.delete(driver.id) : next.add(driver.id); return next; })} type="checkbox" />
                          <button
                            aria-label={`Focus map and show details for driver ${driver.name}`}
                            className="dispatcher-object-row__select"
                            onClick={() => focusObject({ kind: 'drivers', id: driver.id }, driver)}
                            type="button"
                          >
                            <span className="dispatcher-object-row__name">{driver.name}<small>{driver.available ? 'AVAILABLE' : 'ON ASSIGNMENT'}</small></span>
                            <small>{distanceLabel(nearestResidentDistance(driver))}</small>
                          </button>
                        </div>
                      ))}
                      {drivers.length === 0 && <p className="dispatcher-muted">No matching drivers.</p>}
                    </div>
                  </section>
                )}

                {layerView === 'zones' && (
                  <section className="dispatcher-category-view dispatcher-category-view--zones">
                    <label className="dispatcher-category-enable"><input checked={zonesEnabled} onChange={(event) => setZonesEnabled(event.target.checked)} type="checkbox" /> Show zone outlines</label>
                    <div className="dispatcher-object-list">
                      {zones.map((zone) => (
                        <div className="dispatcher-object-row dispatcher-object-row--zone" key={zone.id}>
                          <input checked={!hiddenZones.has(zone.id)} onChange={() => setHiddenZones((current) => { const next = new Set(current); next.has(zone.id) ? next.delete(zone.id) : next.add(zone.id); return next; })} type="checkbox" />
                          <button
                            aria-label={`Focus map and show details for zone ${zone.id.slice(0, 8)}`}
                            className="dispatcher-object-row__select"
                            onClick={() => focusObject({ kind: 'zones', id: zone.id }, zone)}
                            type="button"
                          >
                            <span className="dispatcher-object-row__name">Zone {zone.id.slice(0, 8)}<small>{zone.severity.toUpperCase()} · {zone.active ? 'ACTIVE' : 'INACTIVE'}</small></span>
                            <small>{distanceLabel(nearestResidentToZone(zone))}</small>
                          </button>
                        </div>
                      ))}
                      {zones.length === 0 && <p className="dispatcher-muted">No matching zones.</p>}
                    </div>
                    <section className="dispatcher-draw-tools">
                      <h2>DRAW A ZONE</h2>
                      <p className="dispatcher-muted">Click the map to add boundary points. Use three or more for an irregular outline.</p>
                      <label className="dispatcher-search"><span>SEVERITY</span>
                        <select onChange={(event) => setZoneSeverity(event.target.value as 'approaching' | 'imminent')} value={zoneSeverity}>
                          <option value="imminent">Imminent</option><option value="approaching">Approaching</option>
                        </select>
                      </label>
                      {!isDrawing ? (
                        <button className="console-button" onClick={beginDrawing} type="button">Start drawing</button>
                      ) : (
                        <div className="dispatcher-draw-actions">
                          <span>{drawVertices.length} boundary points</span>
                          <button className="console-button console-button--primary" disabled={drawVertices.length < 3 || savingZone} onClick={() => void saveZone()} type="button">{savingZone ? 'Saving…' : 'Save polygon zone'}</button>
                          <button className="console-button" onClick={cancelDrawing} type="button">Cancel</button>
                        </div>
                      )}
                    </section>
                  </section>
                )}

                {layerView === 'requests' && (
                  <section className="dispatcher-category-view dispatcher-category-view--requests" aria-label="Active transport request queue">
                    <p className="dispatcher-request-queue__summary">
                      ACTIVE QUEUE · {data.requests.length} REQUEST{data.requests.length === 1 ? '' : 'S'}
                    </p>
                    {transportRequests.length > 0 ? (
                      <div className="dispatcher-request-queue">
                        {transportRequests.map((request) => (
                          <article className="dispatcher-queue-request" key={request.id}>
                            <button
                              aria-label={`Focus map on transport request for ${request.resident_name}`}
                              className="dispatcher-queue-request__focus"
                              onClick={() => focusTransportRequest(request)}
                              type="button"
                            >
                              <span className="dispatcher-queue-request__topline">
                                <strong>{request.priority === 1 ? 'PRIORITY 01 · IMMINENT' : 'PRIORITY 02 · APPROACHING'}</strong>
                                <span>{request.status === 'assigned' ? 'ASSIGNED' : request.dispatch_status === 'pending' ? 'DRIVER OFFERED' : 'WAITING'}</span>
                              </span>
                              <span className="dispatcher-queue-request__name">{request.resident_name}</span>
                              <span className="dispatcher-queue-request__meta">
                                {request.tier.toUpperCase()} · {new Date(request.created_at).toLocaleString()}
                              </span>
                            </button>
                            {request.notes && (
                              <p className="dispatcher-queue-request__notes"><strong>NOTES:</strong> {request.notes}</p>
                            )}
                          </article>
                        ))}
                      </div>
                    ) : (
                      <p className="dispatcher-muted">{data.requests.length ? 'No requests match this filter.' : 'No active transport requests.'}</p>
                    )}
                  </section>
                )}
              </>
            )}
            {error && <p className="console-error" role="alert">{error}</p>}
          </div>
        </aside>
      ) : (
        <button className="panel-edge-tab panel-edge-tab--left" onClick={() => setLeftCollapsed(false)} type="button">LAYERS ›</button>
      )}

      <section className="map-stage dispatcher-map-stage" aria-label="Dispatcher map">
        <div className="map-stage__map dispatcher-map" ref={mapContainerRef} />
        <div className="map-status-pills">
          <span className={'map-status-pill' + (data ? ' is-live' : '')}><i aria-hidden="true" /> {data ? 'DISPATCH FEED LIVE' : 'MAP READY'}</span>
          <span className="map-status-pill">{data?.requests.length ?? 0} ACTIVE REQUESTS</span>
        </div>
        <div className="map-legend-console dispatcher-map-legend">
          <span><i className="dispatcher-legend-dot dispatcher-legend-dot--user" /> USER</span>
          <span><i className="dispatcher-legend-dot dispatcher-legend-dot--driver" /> DRIVER</span>
          <span><i className="dispatcher-legend-dot dispatcher-legend-dot--zone" /> ZONE</span>
          <span><i className="dispatcher-line-key dispatcher-line-key--assigned" /> ASSIGNED</span>
          <span><i className="dispatcher-line-key dispatcher-line-key--requested" /> REQUEST SENT</span>
          <span><i className="dispatcher-line-key dispatcher-line-key--candidate" /> PICKUP RANGE</span>
        </div>
        {isDrawing && <div className="dispatcher-draw-hint">CLICK MAP TO ADD ZONE BOUNDARY POINTS</div>}
      </section>

      {!rightCollapsed ? (
        <aside className="dispatcher-panel dispatcher-panel--right" aria-label="Transport requests and driver proximity">
          <div className="dispatcher-panel__heading">
            <span>dispatch links // live</span>
            <button className="panel-collapse-button" aria-label="Collapse dispatch panel" onClick={() => setRightCollapsed(true)} type="button">›</button>
          </div>
          <div className="dispatcher-panel__body">
            <p className="dispatcher-muted">Arrows point from a driver toward a user with an active request. Pickup candidates are the nearest available drivers inside the configured service radius.</p>
            {selectedUser && (
              <section className="dispatcher-selected dispatcher-selected--user" aria-label="Selected user details">
                <div className="dispatcher-selected__heading"><span>USER // SELECTED OBJECT</span><button aria-label="Clear selected object" onClick={() => setSelectedObject(null)} type="button">×</button></div>
                <h2>{selectedUser.name}</h2>
                <p>PHONE · {selectedUser.phone}</p>
                <p>REGISTERED · {registrationLabel(selectedUser.created_at)}</p>
                <p>MOST RECENT ADDRESS · {residentLocationLabel(selectedUser)}</p>
                <p>LOCATION · {Number(selectedUser.lat).toFixed(5)}, {Number(selectedUser.lng).toFixed(5)}</p>
                <p>NEAREST DRIVER · {distanceLabel(nearestDriverDistance(selectedUser))}</p>
                <p>SCAN RADII · {distanceLabel(data?.approaching_radius_m ?? null)} / {distanceLabel(data?.imminent_radius_m ?? null)}</p>
                {selectedLinks.length > 0 && <div className="dispatcher-selected__links">{selectedLinks.map((link) => <span key={link.request.id}>{link.status}{link.driver ? ' · ' + link.driver.name + ' · ' + distanceLabel(link.distanceM) : ''}</span>)}</div>}
              </section>
            )}
            {selectedDriver && (
              <section className="dispatcher-selected dispatcher-selected--driver" aria-label="Selected driver details">
                <div className="dispatcher-selected__heading"><span>DRIVER // SELECTED OBJECT</span><button aria-label="Clear selected object" onClick={() => setSelectedObject(null)} type="button">×</button></div>
                <h2>{selectedDriver.name}</h2>
                <p>PHONE · {selectedDriver.phone}</p>
                <p>REGISTERED · {registrationLabel(selectedDriver.created_at)}</p>
                <p>STATUS · {selectedDriver.available ? 'AVAILABLE' : 'ON ASSIGNMENT'}</p>
                <p>LOCATION · {Number(selectedDriver.lat).toFixed(5)}, {Number(selectedDriver.lng).toFixed(5)}</p>
                <p>NEAREST USER · {distanceLabel(nearestResidentDistance(selectedDriver))}</p>
                <div className="dispatcher-driver-requests">
                  <div className="dispatcher-driver-requests__heading">
                    ACTIVE REQUESTS <span>{selectedDriverRequests.length}</span>
                  </div>
                  {selectedDriverRequests.map(({ request, distanceM, relativeLocation, status }) => (
                    <article
                      className={'dispatcher-driver-request dispatcher-driver-request--' + status.toLowerCase().replace(/ /g, '-')}
                      key={request.id}
                    >
                      <div className="dispatcher-driver-request__top">
                        <strong>{request.resident_name}</strong>
                        <span>{relativeLocation}</span>
                      </div>
                      <p>{status} · {distanceLabel(distanceM)} FROM DRIVER</p>
                      <button
                        onClick={() => {
                          const map = mapRef.current;
                          if (!map) return;
                          map.flyTo(
                            [Number(request.resident_lat), Number(request.resident_lng)],
                            Math.max(map.getZoom(), 13),
                            { animate: true, duration: 0.75, easeLinearity: 0.25 },
                          );
                        }}
                        type="button"
                      >
                        FOCUS PICKUP LOCATION
                      </button>
                    </article>
                  ))}
                  {selectedDriverRequests.length === 0 && (
                    <p className="dispatcher-driver-requests__empty">No active transport requests are currently in the queue.</p>
                  )}
                </div>
              </section>
            )}
            {selectedZone && (
              <section className="dispatcher-selected dispatcher-selected--zone" aria-label="Selected zone details">
                <div className="dispatcher-selected__heading"><span>ZONE // SELECTED OBJECT</span><button aria-label="Clear selected object" onClick={() => setSelectedObject(null)} type="button">×</button></div>
                <h2>Zone {selectedZone.id.slice(0, 8)}</h2>
                <p>SEVERITY · {selectedZone.severity.toUpperCase()}</p>
                <p>STATUS · {selectedZone.active ? 'ACTIVE' : 'INACTIVE'}</p>
                <p>SOURCE · {selectedZone.source.toUpperCase()}</p>
                <p>NEAREST USER · {distanceLabel(nearestResidentToZone(selectedZone))}</p>
                <p>CENTER · {Number(selectedZone.lat).toFixed(5)}, {Number(selectedZone.lng).toFixed(5)}</p>
              </section>
            )}
            {data && <p className="dispatcher-radius-note">DRIVER RANGE {distanceLabel(data.driver_request_radius_m)} · REFRESHES EVERY 5 SEC</p>}
            <div className="dispatcher-request-list">
              {(dispatchLinks).map((link) => (
                <article className={'dispatcher-request-card dispatcher-request-card--' + link.status.toLowerCase().replace(/ /g, '-')} key={link.request.id}>
                  <div className="dispatcher-request-card__top">
                    <span>{link.request.priority === 1 ? 'PRIORITY 01 · IMMINENT' : 'PRIORITY 02 · APPROACHING'}</span>
                    <b>{link.status}</b>
                  </div>
                  <h2>{link.request.resident_name}</h2>
                  <p>USER REQUEST · {link.request.tier.toUpperCase()}</p>
                  {link.request.notes && (
                    <div className="dispatcher-request-card__notes">
                      <strong>NOTES:</strong>
                      <p>{link.request.notes}</p>
                    </div>
                  )}
                  {link.driver ? (
                    <div className="dispatcher-request-card__driver">
                      <span>DRIVER</span><strong>{link.driver.name}</strong>
                      <span>SEPARATION</span><strong>{distanceLabel(link.distanceM)}</strong>
                    </div>
                  ) : (
                    <div className="dispatcher-request-card__empty">No available driver inside the pickup radius.</div>
                  )}
                  <button className="dispatcher-request-card__focus" onClick={() => focusTransportRequest(link.request)} type="button">
                    FOCUS RESIDENT ON MAP
                  </button>
                  {link.request.status === 'waiting' && (
                    <>
                      <div className="dispatcher-request-card__decision-label">
                        DISPATCHER RESPONSE · AS DRIVER
                        {link.driver && <span>{link.driver.name}</span>}
                      </div>
                      <div className="dispatcher-request-card__actions">
                        <button
                          className="dispatcher-request-card__accept"
                          disabled={!link.driver || respondingRequestId === link.request.id}
                          onClick={() => void respondToTransportRequest(link, 'ACCEPT')}
                          type="button"
                        >
                          {respondingRequestId === link.request.id ? 'SENDING…' : 'ACCEPT'}
                        </button>
                        <button
                          className="dispatcher-request-card__reject"
                          disabled={!link.driver || respondingRequestId === link.request.id}
                          onClick={() => void respondToTransportRequest(link, 'DECLINE')}
                          type="button"
                        >
                          REJECT
                        </button>
                      </div>
                      {!link.driver && (
                        <p className="dispatcher-request-card__decision-hint">No eligible driver is available to respond yet.</p>
                      )}
                    </>
                  )}
                  {decisionFeedback?.requestId === link.request.id && (
                    <p className={`dispatcher-request-card__feedback dispatcher-request-card__feedback--${decisionFeedback.kind}`} role="status">
                      {decisionFeedback.message}
                    </p>
                  )}
                </article>
              ))}
              {data && dispatchLinks.length === 0 && <p className="dispatcher-empty">No active transport requests.</p>}
              {!data && <p className="dispatcher-empty">Connect with the admin key to load request and assignment details.</p>}
            </div>
          </div>
        </aside>
      ) : (
        <button className="panel-edge-tab panel-edge-tab--right" onClick={() => setRightCollapsed(false)} type="button">DISPATCH ‹</button>
      )}
    </main>
  );
}
