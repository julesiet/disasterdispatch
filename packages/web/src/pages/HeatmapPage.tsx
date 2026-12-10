import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useHeatmapStream } from '../hooks/useHeatmapStream';
import AddressSearch from '../components/AddressSearch';
import { useResidentView } from '../ResidentViewContext';
import { useNavigate } from 'react-router-dom';
import { ChatPanel } from '../components/ChatPanel';
import { useChatbot, type Lang } from '../hooks/useChatbot';

const MAP_CENTER: [number, number] = [34.05, -118.24];
const IMMINENT_DISTANCE_M = 2000;
const APPROACHING_DISTANCE_M = 10000;
const RESIDENT_SESSION_KEY = 'disasterdispatch.liveResident';
const BRIEFING_SESSION_PREFIX = 'disasterdispatch.briefing.';

type Location = { lat: number; lng: number; source: 'manual' | 'device' | 'test' | 'registered' };
type ResidentProfile = { id: string; name: string; firstName: string; lastName: string; phone: string; lat: number; lng: number; created_at: string; location_label?: string | null };
type ResidentTransportSnapshot = {
  id: string;
  status: 'waiting' | 'assigned';
  dispatch_status: 'pending' | 'accepted' | 'declined' | null;
  latest_dispatch_id: string | null;
  latest_driver_id: string | null;
  driver_name: string | null;
  last_declined_dispatch_id: string | null;
  last_declined_driver_id: string | null;
  last_declined_driver_name: string | null;
};
type EntryScreen = 'landing' | 'returning' | 'signup' | 'confirm' | 'map';
type SignupLocation = { lat: number; lng: number; label: string };
type Position2D = [number, number];
type ZoneFeature = GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.MultiPolygon>;
type Incident = {
  feature: ZoneFeature;
  distanceM: number;
  id: string;
  severity: string;
  source: string;
};

function readResidentProfile(): ResidentProfile | null {
  try {
    const value = window.sessionStorage.getItem(RESIDENT_SESSION_KEY);
    if (!value) return null;
    const profile = JSON.parse(value) as ResidentProfile;
    return profile.id && profile.name && Number.isFinite(profile.lat) && Number.isFinite(profile.lng) ? profile : null;
  } catch {
    return null;
  }
}

function readSavedLocation(residentId: string): Location | null {
  try {
    const value = window.sessionStorage.getItem(`disasterdispatch.location.${residentId}`);
    if (!value) return null;
    const saved = JSON.parse(value) as Partial<Location>;
    if (
      typeof saved.lat === 'number' && Number.isFinite(saved.lat) &&
      typeof saved.lng === 'number' && Number.isFinite(saved.lng) &&
      (saved.source === 'manual' || saved.source === 'device' ||
        saved.source === 'test' || saved.source === 'registered')
    ) {
      return { lat: saved.lat, lng: saved.lng, source: saved.source };
    }
    return null;
  } catch {
    return null;
  }
}

function readAcknowledgedBriefing(residentId: string): string | null {
  try {
    return window.sessionStorage.getItem(`${BRIEFING_SESSION_PREFIX}${residentId}`);
  } catch {
    return null;
  }
}

function zoneRings(feature: ZoneFeature): Position2D[][][] {
  if (feature.geometry.type === 'Polygon') {
    return [feature.geometry.coordinates as Position2D[][]];
  }
  return feature.geometry.coordinates as Position2D[][][];
}

function pointInRing(lng: number, lat: number, ring: Position2D[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    const crosses = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

function pointToSegmentMeters(
  pointLng: number,
  pointLat: number,
  start: Position2D,
  end: Position2D,
): number {
  const metersPerDegreeY = 111_320;
  const metersPerDegreeX = metersPerDegreeY * Math.cos((pointLat * Math.PI) / 180);
  const px = 0;
  const py = 0;
  const ax = (start[0]! - pointLng) * metersPerDegreeX;
  const ay = (start[1]! - pointLat) * metersPerDegreeY;
  const bx = (end[0]! - pointLng) * metersPerDegreeX;
  const by = (end[1]! - pointLat) * metersPerDegreeY;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, (-(ax * dx + ay * dy)) / lengthSquared));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distanceToZoneMeters(lng: number, lat: number, feature: ZoneFeature): number {
  const polygons = zoneRings(feature);
  let nearest = Number.POSITIVE_INFINITY;
  for (const rings of polygons) {
    const outer = rings[0];
    if (!outer || outer.length < 3) continue;
    const insideOuter = pointInRing(lng, lat, outer);
    const insideHole = rings.slice(1).some((ring) => pointInRing(lng, lat, ring));
    if (insideOuter && !insideHole) return 0;

    for (const ring of rings) {
      for (let i = 0; i < ring.length - 1; i += 1) {
        nearest = Math.min(nearest, pointToSegmentMeters(lng, lat, ring[i]!, ring[i + 1]!));
      }
    }
  }
  return nearest;
}

function getZoneCenter(feature: ZoneFeature): [number, number] | null {
  const outer = zoneRings(feature)[0]?.[0];
  if (!outer?.length) return null;
  const points = outer.slice(0, -1).length ? outer.slice(0, -1) : outer;
  const total = points.reduce(
    (sum, point) => [sum[0] + point[0]!, sum[1] + point[1]!] as [number, number],
    [0, 0] as [number, number],
  );
  return [total[0]! / points.length, total[1]! / points.length];
}

function formatDistance(distanceM: number): string {
  return distanceM < 1000 ? `${Math.round(distanceM)} m` : `${(distanceM / 1000).toFixed(1)} km`;
}

function transportStatusKey(request: ResidentTransportSnapshot): string {
  return [
    request.id,
    request.status,
    request.dispatch_status ?? '',
    request.latest_dispatch_id ?? '',
    request.last_declined_dispatch_id ?? '',
  ].join(':');
}

function transportStatusUpdate(
  request: ResidentTransportSnapshot,
  previous: ResidentTransportSnapshot,
  lang: Lang,
): string {
  const newDecline = request.last_declined_dispatch_id !== previous.last_declined_dispatch_id;
  if (newDecline) {
    const declinedDriver = request.last_declined_driver_name ?? (lang === 'es' ? 'El conductor' : 'The driver');
    if (request.status === 'assigned' && request.driver_name) {
      return lang === 'es'
        ? `${declinedDriver} rechazó la solicitud; ${request.driver_name} la aceptó después en la simulación. La recogida no está confirmada en el mundo real.`
        : `${declinedDriver} rejected the request; ${request.driver_name} later accepted it in the simulation. No real pickup is confirmed.`;
    }
    if (request.dispatch_status === 'pending' && request.driver_name) {
      return lang === 'es'
        ? `${declinedDriver} rechazó la solicitud. Se envió una oferta de prueba a ${request.driver_name}; esperamos su respuesta.`
        : `${declinedDriver} rejected the request. A mock offer was sent to ${request.driver_name}; we’re waiting for their response.`;
    }
    return lang === 'es'
      ? `${declinedDriver} rechazó la solicitud. Sigue en la cola local mientras se busca otro conductor disponible.`
      : `${declinedDriver} rejected the request. It remains in the local queue while dispatch looks for another available driver.`;
  }

  if (request.status === 'assigned' && request.driver_name) {
    return lang === 'es'
      ? `${request.driver_name} aceptó tu solicitud de recogida de prueba. Esto no confirma un transporte real.`
      : `${request.driver_name} accepted your mock pickup request. This does not confirm real transportation.`;
  }
  if (request.dispatch_status === 'pending' && request.driver_name) {
    return lang === 'es'
      ? `Se envió una oferta de recogida de prueba a ${request.driver_name}. Esperamos su respuesta.`
      : `A mock pickup offer was sent to ${request.driver_name}. We’re waiting for their response.`;
  }
  if (request.dispatch_status === 'declined' && request.last_declined_driver_name) {
    return lang === 'es'
      ? `${request.last_declined_driver_name} rechazó la solicitud. Sigue en la cola local mientras se busca otro conductor.`
      : `${request.last_declined_driver_name} rejected the request. It remains in the local queue while dispatch looks for another driver.`;
  }
  return lang === 'es'
    ? 'Tu solicitud sigue en la cola local de transporte de prueba.'
    : 'Your request remains in the local mock transport queue.';
}

function displayZoneName(incident: Incident): string {
  return incident.source === 'firms' ? 'NASA FIRMS hotspot' : 'Reported incident';
}

function zonePopupContent(incident: Incident, hasSelectedLocation: boolean): string {
  const distanceContext = hasSelectedLocation ? 'SELECTED LOCATION' : 'MAP CENTER';
  return (
    `<strong>${displayZoneName(incident)}</strong>` +
    `<br/>SOURCE: ${incident.source.toUpperCase()}` +
    `<br/>SEVERITY: ${incident.severity.toUpperCase()}` +
    `<br/>DISTANCE FROM ${distanceContext}: ${formatDistance(incident.distanceM)}`
  );
}

export default function HeatmapPage() {
  const { data, status, revision } = useHeatmapStream();
  const { residentView, endResidentView } = useResidentView();
  const navigate = useNavigate();
  const [location, setLocation] = useState<Location | null>(() => {
    const profile = residentView?.resident ?? readResidentProfile();
    return profile
      ? readSavedLocation(profile.id) ?? { lat: profile.lat, lng: profile.lng, source: 'registered' }
      : null;
  });
  const [locationError, setLocationError] = useState('');
  const [locating, setLocating] = useState(false);
  const [chatLang, setChatLang] = useState<Lang>('en');
  const [focusedZoneId, setFocusedZoneId] = useState<string | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useState(false);
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(false);
  const [rightPanelExpanded, setRightPanelExpanded] = useState(false);
  const [acknowledgedBriefingKey, setAcknowledgedBriefingKey] = useState<string | null>(() =>
    readAcknowledgedBriefing(residentView?.resident.id ?? readResidentProfile()?.id ?? 'guest'),
  );
  const [residentProfile, setResidentProfile] = useState<ResidentProfile | null>(() => residentView?.resident ?? readResidentProfile());
  const [entryScreen, setEntryScreen] = useState<EntryScreen>(() => residentView || readResidentProfile() ? 'map' : 'landing');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [returningFirstName, setReturningFirstName] = useState('');
  const [returningLastName, setReturningLastName] = useState('');
  const [returningPhone, setReturningPhone] = useState('');
  const [signupLocation, setSignupLocation] = useState<SignupLocation | null>(null);
  const [signupLocationMode, setSignupLocationMode] = useState<'address' | 'map'>('address');
  const [signupLocationConfirmed, setSignupLocationConfirmed] = useState(false);
  const [signupError, setSignupError] = useState('');
  const [returningError, setReturningError] = useState('');
  const [submittingEntry, setSubmittingEntry] = useState(false);
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const zoneLayerRef = useRef<L.FeatureGroup | null>(null);
  const gridLayerRef = useRef<L.FeatureGroup | null>(null);
  const locationLayerRef = useRef<L.FeatureGroup | null>(null);
  const signupMarkerRef = useRef<L.CircleMarker | null>(null);
  const locationRef = useRef<Location | null>(location);
  const residentTransportSnapshotRef = useRef<{
    residentId: string;
    snapshot: ResidentTransportSnapshot;
  } | null>(null);
  const residentTransportFetchSequenceRef = useRef(0);
  const chatStorageKey = `disasterdispatch.chat.${residentProfile?.id ?? residentView?.resident.id ?? 'guest'}`;

  useEffect(() => {
    const residentId = residentProfile?.id ?? residentView?.resident.id ?? 'guest';
    setAcknowledgedBriefingKey(readAcknowledgedBriefing(residentId));
  }, [chatStorageKey]);

  // ── Page-level chatbot state (single shared conversation) ───────────────────
  const chatbot = useChatbot({
    lat: location?.lat ?? null,
    lng: location?.lng ?? null,
    lang: chatLang,
    storageKey: chatStorageKey,
  });

  useEffect(() => {
    const residentId = residentProfile?.id ?? residentView?.resident.id;
    if (!residentId || !location) return;
    try {
      window.sessionStorage.setItem(`disasterdispatch.location.${residentId}`, JSON.stringify(location));
    } catch {
      // The map keeps its in-memory location when session storage is unavailable.
    }
  }, [location, residentProfile?.id, residentView?.resident.id]);

  // Reset conversation when selected location changes
  const prevChatLatRef = useRef(location?.lat ?? null);
  const prevChatLngRef = useRef(location?.lng ?? null);
  useEffect(() => {
    const newLat = location?.lat ?? null;
    const newLng = location?.lng ?? null;
    if (prevChatLatRef.current !== newLat || prevChatLngRef.current !== newLng) {
      prevChatLatRef.current = newLat;
      prevChatLngRef.current = newLng;
      chatbot.resetConversation();
    }
  // chatbot.resetConversation is stable (useCallback with no deps)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location?.lat, location?.lng]);

  useEffect(() => {
    const residentId = residentProfile?.id;
    if (!residentId) {
      residentTransportSnapshotRef.current = null;
      residentTransportFetchSequenceRef.current += 1;
      return;
    }

    if (residentTransportSnapshotRef.current?.residentId !== residentId) {
      try {
        const cached = window.sessionStorage.getItem(`disasterdispatch.transportSnapshot.${residentId}`);
        const saved = cached ? JSON.parse(cached) as ResidentTransportSnapshot : null;
        residentTransportSnapshotRef.current = saved?.id
          ? { residentId, snapshot: saved }
          : null;
      } catch {
        residentTransportSnapshotRef.current = null;
      }
    }

    const controller = new AbortController();
    const fetchSequence = ++residentTransportFetchSequenceRef.current;

    const refreshTransportStatus = async () => {
      try {
        const response = await fetch(
          `/api/v1/residents/${encodeURIComponent(residentId)}/transport-requests/active`,
          { signal: controller.signal },
        );
        if (!response.ok) return;

        const result = await response.json() as { request: ResidentTransportSnapshot | null };
        if (fetchSequence !== residentTransportFetchSequenceRef.current) return;

        const previous = residentTransportSnapshotRef.current;
        const current = result.request;
        if (
          current &&
          previous?.residentId === residentId &&
          previous.snapshot.id === current.id &&
          transportStatusKey(previous.snapshot) !== transportStatusKey(current)
        ) {
          chatbot.appendLocalAssistantMessage(transportStatusUpdate(current, previous.snapshot, chatLang));
        }

        residentTransportSnapshotRef.current = current ? { residentId, snapshot: current } : null;
        try {
          const snapshotKey = `disasterdispatch.transportSnapshot.${residentId}`;
          if (current) window.sessionStorage.setItem(snapshotKey, JSON.stringify(current));
          else window.sessionStorage.removeItem(snapshotKey);
        } catch {
          // Chat history still persists if the status snapshot cannot be cached.
        }
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          // Keep the last known request state; the next live-feed update will retry.
        }
      }
    };

    void refreshTransportStatus();
    return () => controller.abort();
  }, [revision, residentProfile?.id, chatLang, chatbot.appendLocalAssistantMessage]);

  const reference = location ?? { lat: MAP_CENTER[0], lng: MAP_CENTER[1] };
  const incidents = useMemo<Incident[]>(() => {
    return (data?.zones.features ?? [])
      .filter(
        (feature): feature is ZoneFeature =>
          feature.geometry?.type === 'Polygon' || feature.geometry?.type === 'MultiPolygon',
      )
      .map((feature) => {
        const properties = (feature.properties ?? {}) as Record<string, unknown>;
        return {
          feature,
          distanceM: distanceToZoneMeters(reference.lng, reference.lat, feature),
          id: String(properties['id'] ?? ''),
          severity: String(properties['severity'] ?? 'approaching'),
          source: String(properties['source'] ?? 'admin'),
        };
      })
      .filter((incident) => Number.isFinite(incident.distanceM))
      .sort((left, right) => left.distanceM - right.distanceM);
  }, [data, reference.lat, reference.lng]);

  const nearestIncident = incidents[0] ?? null;
  locationRef.current = location;
  const riskTier = !location || !nearestIncident
    ? null
    : nearestIncident.distanceM <= IMMINENT_DISTANCE_M
      ? 'evacuate'
      : nearestIncident.distanceM <= APPROACHING_DISTANCE_M
        ? 'advisory'
        : null;
  const activeChatIncidentKey = riskTier && nearestIncident
    ? `${nearestIncident.id}:${riskTier}:${location?.lat ?? ''}:${location?.lng ?? ''}`
    : null;
  const previousChatIncidentKeyRef = useRef<string | null>(null);
  const chatContextResolvedRef = useRef(false);
  const restoringChatRef = useRef(chatbot.messages.length > 0);
  const previousChatStorageKeyRef = useRef(chatStorageKey);
  useEffect(() => {
    if (previousChatStorageKeyRef.current === chatStorageKey) return;
    previousChatStorageKeyRef.current = chatStorageKey;
    chatContextResolvedRef.current = false;
    restoringChatRef.current = true;
    previousChatIncidentKeyRef.current = null;
  }, [chatStorageKey]);
  useEffect(() => {
    if (!data) return;
    if (!chatContextResolvedRef.current) {
      chatContextResolvedRef.current = true;
      previousChatIncidentKeyRef.current = activeChatIncidentKey;
      if (chatbot.messages.length > 0) restoringChatRef.current = true;
      if (restoringChatRef.current) {
        restoringChatRef.current = false;
        return;
      }
    }
    if (previousChatIncidentKeyRef.current === activeChatIncidentKey) return;
    previousChatIncidentKeyRef.current = activeChatIncidentKey;
    setAcknowledgedBriefingKey(null);
    if (activeChatIncidentKey) {
      setRightPanelCollapsed(false);
      setRightPanelExpanded(false);
    }
    chatbot.resetConversation();
  }, [activeChatIncidentKey, chatbot.messages.length, chatbot.resetConversation, data]);

  const totals = useMemo(() => {
    const gridFeatures = data?.grid.features ?? [];
    const count = (feature: GeoJSON.Feature, key: string) => {
      const value = (feature.properties as Record<string, unknown> | null)?.[key];
      return typeof value === 'number' ? value : 0;
    };
    return gridFeatures.reduce(
      (result, feature) => ({
        helped: result.helped + count(feature, 'helped'),
        waiting: result.waiting + count(feature, 'waiting'),
        atRisk: result.atRisk + count(feature, 'at_risk'),
      }),
      { helped: 0, waiting: 0, atRisk: 0 },
    );
  }, [data]);

  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;
    const map = L.map(mapContainerRef.current, { zoomControl: true, preferCanvas: true })
      .setView(MAP_CENTER, 11);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);
    const zones = L.featureGroup().addTo(map);
    const grid = L.featureGroup().addTo(map);
    const selectedLocation = L.featureGroup().addTo(map);
    mapRef.current = map;
    zoneLayerRef.current = zones;
    gridLayerRef.current = grid;
    locationLayerRef.current = selectedLocation;
    setMapReady(true);

    return () => {
      map.remove();
      mapRef.current = null;
      zoneLayerRef.current = null;
      gridLayerRef.current = null;
      locationLayerRef.current = null;
      setMapReady(false);
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || entryScreen !== 'signup' || signupLocationMode !== 'map') {
      if (map) map.getContainer().style.cursor = '';
      return;
    }
    const container = map.getContainer();
    container.style.cursor = 'crosshair';
    const chooseMapLocation = (event: L.LeafletMouseEvent) => {
      const point = event.latlng;
      setSignupLocation({
        lat: point.lat,
        lng: point.lng,
        label: `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`,
      });
      setSignupLocationConfirmed(false);
      signupMarkerRef.current?.remove();
      signupMarkerRef.current = L.circleMarker(point, {
        radius: 9,
        color: '#ffffff',
        weight: 3,
        fillColor: '#2578d5',
        fillOpacity: 1,
      }).addTo(map).bindPopup('Proposed registration location');
    };
    map.on('click', chooseMapLocation);
    return () => {
      map.off('click', chooseMapLocation);
      container.style.cursor = '';
    };
  }, [entryScreen, signupLocationMode]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || entryScreen !== 'map' || location?.source !== 'registered') return;
    map.flyTo([location.lat, location.lng], Math.max(map.getZoom(), 12), {
      animate: true,
      duration: 0.8,
    });
  }, [entryScreen, location, mapReady]);

  useEffect(() => {
    const map = mapRef.current;
    const zones = zoneLayerRef.current;
    const grid = gridLayerRef.current;
    const selectedLocation = locationLayerRef.current;
    if (!map || !mapReady || !zones || !grid || !selectedLocation) return;

    zones.clearLayers();
    for (const incident of incidents) {
      const selected = focusedZoneId === incident.id;
      const feature = {
        ...incident.feature,
        properties: {
          ...(incident.feature.properties ?? {}),
          id: incident.id,
          severity: incident.severity,
          source: incident.source,
        },
      } as ZoneFeature;
      const zone = L.geoJSON(feature, {
        style: {
          color: selected ? '#171715' : incident.severity === 'imminent' ? '#d84a32' : '#c57a32',
          weight: selected ? 6 : 2,
          opacity: selected ? 1 : 0.82,
          fillColor: incident.severity === 'imminent' ? '#d84a32' : '#e58a35',
          fillOpacity: selected ? 0.22 : 0.13,
          dashArray: selected ? '7 5' : undefined,
        },
        onEachFeature: (_feature, layer) => {
          layer.bindPopup(zonePopupContent(incident, locationRef.current !== null));
          layer.on('click', () => setFocusedZoneId(incident.id));
        },
      });
      zones.addLayer(zone);
      if (selected) zone.bringToFront();
    }

    grid.clearLayers();
    for (const feature of data?.grid.features ?? []) {
      if (feature.geometry?.type !== 'Polygon') continue;
      const properties = (feature.properties ?? {}) as Record<string, unknown>;
      const helped = Number(properties['helped'] ?? 0);
      const waiting = Number(properties['waiting'] ?? 0);
      const atRisk = Number(properties['at_risk'] ?? 0);
      if (helped + waiting + atRisk === 0) continue;
      const ring = feature.geometry.coordinates[0];
      if (!ring || ring.length < 4) continue;
      const centerLng = (ring[0]![0]! + ring[2]![0]!) / 2;
      const centerLat = (ring[0]![1]! + ring[2]![1]!) / 2;
      if (incidents.some((incident) => distanceToZoneMeters(centerLng, centerLat, incident.feature) === 0)) continue;
      const fillColor = atRisk > 0 ? '#e7593d' : waiting > 0 ? '#e5ab4b' : '#4d967c';
      const cell = L.geoJSON(feature as GeoJSON.Feature<GeoJSON.Polygon>, {
        style: {
          color: fillColor,
          weight: 1,
          opacity: 0.8,
          fillColor,
          fillOpacity: atRisk > 0 ? Math.min(0.72, 0.24 + atRisk * 0.1) : 0.3,
        },
        onEachFeature: (_cellFeature, layer) => {
          layer.bindPopup(
            `<strong>Resident status</strong><br/>Helped: ${helped}<br/>Waiting: ${waiting}<br/>At risk: ${atRisk}`,
          );
        },
      });
      grid.addLayer(cell);
    }

    selectedLocation.clearLayers();
    if (location) {
      L.circle([location.lat, location.lng], {
        radius: APPROACHING_DISTANCE_M,
        color: '#e58a35',
        weight: 2,
        opacity: 0.72,
        dashArray: '7 7',
        fillColor: '#e58a35',
        fillOpacity: 0.025,
      }).addTo(selectedLocation);
      L.circle([location.lat, location.lng], {
        radius: IMMINENT_DISTANCE_M,
        color: '#d84a32',
        weight: 2,
        opacity: 0.82,
        dashArray: '5 5',
        fillColor: '#d84a32',
        fillOpacity: 0.045,
      }).addTo(selectedLocation);
      L.circleMarker([location.lat, location.lng], {
        radius: 8,
        color: '#ffffff',
        weight: 3,
        fillColor: '#2578d5',
        fillOpacity: 1,
      }).bindPopup('Selected location').addTo(selectedLocation);
    }
  }, [data, incidents, location, focusedZoneId, mapReady]);

  const applyLocation = useCallback(
    (source: Location['source'], lat: number, lng: number) => {
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        setLocationError('That search result did not have a valid map location.');
        return;
      }
      setLocationError('');
      setLocation({ lat, lng, source });
    },
    [],
  );

  const enterResidentMap = (profile: ResidentProfile) => {
    window.sessionStorage.setItem(RESIDENT_SESSION_KEY, JSON.stringify(profile));
    setResidentProfile(profile);
    setLocation({ lat: profile.lat, lng: profile.lng, source: 'registered' });
    setEntryScreen('map');
    setLeftPanelCollapsed(false);
    setSignupError('');
    setReturningError('');
  };

  const finishResidentView = () => {
    if (!residentView) return;
    const { returnTo, returnState } = residentView;
    endResidentView();
    navigate(returnTo || '/admin', { state: returnState });
  };

  const lookupReturningResident = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setReturningError('');
    setSubmittingEntry(true);
    try {
      const response = await fetch('/api/v1/residents/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          first_name: returningFirstName.trim(),
          last_name: returningLastName.trim(),
          phone: returningPhone.trim(),
        }),
      });
      const result = await response.json() as { id?: string; name?: string; phone?: string; lat?: number; lng?: number; created_at?: string; location_label?: string | null; error?: string };
      if (!response.ok || !result.id || !result.name || result.lat === undefined || result.lng === undefined) {
        throw new Error(result.error ?? 'Could not find a matching account. Check your name and phone number.');
      }
      const parts = result.name.trim().split(/\s+/);
      enterResidentMap({
        id: result.id,
        name: result.name,
        firstName: parts[0] ?? returningFirstName.trim(),
        lastName: parts.slice(1).join(' ') || returningLastName.trim(),
        phone: result.phone ?? returningPhone.trim(),
        lat: Number(result.lat),
        lng: Number(result.lng),
        created_at: result.created_at ?? '',
        location_label: result.location_label ?? null,
      });
    } catch (error) {
      setReturningError(error instanceof Error ? error.message : 'Could not look up that account.');
    } finally {
      setSubmittingEntry(false);
    }
  };

  const createResident = async () => {
    if (!signupLocation || !signupLocationConfirmed) return;
    const cleanFirstName = firstName.trim();
    const cleanLastName = lastName.trim();
    const cleanPhone = phone.trim();
    if (!cleanFirstName || !cleanLastName) {
      setSignupError('Enter both your first and last name.');
      setEntryScreen('signup');
      return;
    }
    if (!/^\+[1-9]\d{1,14}$/.test(cleanPhone)) {
      setSignupError('Enter your phone number with country code, for example +15551234567.');
      setEntryScreen('signup');
      return;
    }

    setSubmittingEntry(true);
    setSignupError('');
    const fullName = `${cleanFirstName} ${cleanLastName}`.replace(/\s+/g, ' ');
    try {
      const response = await fetch('/api/v1/residents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: fullName,
          phone: cleanPhone,
          lat: signupLocation.lat,
          lng: signupLocation.lng,
          location_label: signupLocation.label,
        }),
      });
      const result = await response.json() as { id?: string; name?: string; phone?: string; created_at?: string; location_label?: string | null; error?: string };
      if (!response.ok || !result.id) {
        throw new Error(response.status === 409 ? 'That phone number is already registered. Choose the account lookup option instead.' : result.error ?? 'Registration failed. Please try again.');
      }
      const profile: ResidentProfile = {
        id: result.id,
        name: result.name ?? fullName,
        firstName: cleanFirstName,
        lastName: cleanLastName,
        phone: result.phone ?? cleanPhone,
        lat: signupLocation.lat,
        lng: signupLocation.lng,
        created_at: result.created_at ?? new Date().toISOString(),
        location_label: result.location_label ?? signupLocation.label,
      };
      signupMarkerRef.current?.remove();
      signupMarkerRef.current = null;
      enterResidentMap(profile);
    } catch (error) {
      setSignupError(error instanceof Error ? error.message : 'Registration failed. Please try again.');
      setEntryScreen('signup');
    } finally {
      setSubmittingEntry(false);
    }
  };

  const useDeviceLocation = () => {
    if (!navigator.geolocation) {
      setLocationError('Location access is not available in this browser. Search for an address or place instead.');
      return;
    }
    setLocating(true);
    setLocationError('');
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setLocating(false);
        applyLocation('device', coords.latitude, coords.longitude);
      },
      () => {
        setLocating(false);
        setLocationError('Could not access your location. Allow location access or search for an address.');
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  };

  const testNearIncident = () => {
    const center = nearestIncident && getZoneCenter(nearestIncident.feature);
    if (!center) return;
    applyLocation('test', center[1], center[0]);
  };

  const focusIncident = (incident: Incident) => {
    setFocusedZoneId(incident.id);
    let minLng = Number.POSITIVE_INFINITY;
    let minLat = Number.POSITIVE_INFINITY;
    let maxLng = Number.NEGATIVE_INFINITY;
    let maxLat = Number.NEGATIVE_INFINITY;
    for (const polygon of zoneRings(incident.feature)) {
      for (const ring of polygon) {
        for (const [lng, lat] of ring) {
          minLng = Math.min(minLng, lng);
          minLat = Math.min(minLat, lat);
          maxLng = Math.max(maxLng, lng);
          maxLat = Math.max(maxLat, lat);
        }
      }
    }
    if (Number.isFinite(minLng)) {
      mapRef.current?.fitBounds(
        [[minLat, minLng], [maxLat, maxLng]],
        { padding: [90, 90], maxZoom: 13, animate: true, duration: 0.7 },
      );
    }
  };

  const isNear = riskTier !== null;
  const connectionLabel = status === 'connected' ? 'ZONE FEED LIVE' : status === 'reconnecting' ? 'RECONNECTING' : 'CONNECTING';
  const sourceLabel = location?.source === 'registered' ? 'REGISTERED LOCATION' : location?.source === 'device' ? 'DEVICE LOCATION' : location?.source === 'test' ? 'TEST LOCATION' : location ? 'SELECTED LOCATION' : 'LOCATION NOT SET';
  const residentCoordinates = residentProfile ? `${Number(residentProfile.lat).toFixed(5)}, ${Number(residentProfile.lng).toFixed(5)}` : '';
  const savedAddressLabel = residentProfile?.location_label?.trim() ?? '';
  const residentAddress = savedAddressLabel && savedAddressLabel !== residentCoordinates
    ? `${savedAddressLabel} · ${residentCoordinates}`
    : residentCoordinates;
  const selectedZone = nearestIncident;

  const createMockTransportRequest = useCallback(async (notes: string) => {
    if (!residentProfile?.id) {
      throw new Error(
        chatLang === 'es'
          ? 'Inicia sesión o regístrate para enviar una solicitud de transporte de prueba.'
          : 'Sign in or register before sending a mock transport request.',
      );
    }
    if (!location) {
      throw new Error(chatLang === 'es' ? 'Primero selecciona tu ubicación.' : 'Set your location first.');
    }

    const response = await fetch(`/api/v1/residents/${encodeURIComponent(residentProfile.id)}/transport-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lat: location.lat, lng: location.lng, notes }),
    });
    const result = await response.json() as {
      already_active?: boolean;
      request?: ResidentTransportSnapshot;
      error?: string;
    };
    if (!response.ok || !result.request) {
      throw new Error(result.error ?? 'Could not submit the mock transport request.');
    }

    residentTransportFetchSequenceRef.current += 1;
    const currentSnapshot = residentTransportSnapshotRef.current;
    if (
      currentSnapshot?.residentId !== residentProfile.id ||
      currentSnapshot.snapshot.id !== result.request.id
    ) {
      residentTransportSnapshotRef.current = { residentId: residentProfile.id, snapshot: result.request };
    }

    const driverMessage = result.request.driver_name
      ? result.request.dispatch_status === 'accepted'
        ? chatLang === 'es'
          ? `${result.request.driver_name} aceptó la solicitud en la simulación local. Esto no confirma una recogida real.`
          : `${result.request.driver_name} accepted the request in the local simulation. This does not confirm a real pickup.`
        : chatLang === 'es'
          ? `Se envió una oferta de recogida de prueba a ${result.request.driver_name}. La recogida no está confirmada hasta que acepte.`
          : `A mock pickup offer was sent to ${result.request.driver_name}. Pickup is not confirmed until they accept.`
      : chatLang === 'es'
        ? 'La solicitud está en la cola local de transporte de prueba. No hay un conductor disponible dentro del radio de recogida ahora.'
        : 'Your request is in the local mock dispatch queue. No available driver is within the pickup radius right now.';

    const notesMessage = chatLang === 'es'
      ? 'Adjunté tus notas para que el conductor pueda revisarlas.'
      : 'I attached your NOTES so the driver can review them.';

    if (result.already_active) {
      return chatLang === 'es'
        ? `Ya tienes una solicitud de transporte activa (estado: ${result.request.status}). ${driverMessage} ${notesMessage} Esto es una simulación; no se ha organizado un transporte real.`
        : `You already have an active transport request (status: ${result.request.status}). ${driverMessage} ${notesMessage} This is a simulation; no real transport has been arranged.`;
    }
    return chatLang === 'es'
      ? `Registré tu solicitud en la cola local de transporte de prueba. ${driverMessage} ${notesMessage} No se ha organizado un transporte real.`
      : `I logged your request in the local mock transport queue. ${driverMessage} ${notesMessage} No real transport has been arranged.`;
  }, [chatLang, location, residentProfile]);

  return (
    <main className={`incident-console${isNear ? ' has-resident-alert' : ''}${residentView ? ' is-resident-view' : ''}`}>
      {residentView && (
        <section className="resident-view-banner" aria-label="Resident view session" role="status">
          <div>
            <span className="resident-view-banner__eyebrow">ADMIN DEBUG SESSION // ACTIVE</span>
            <strong>YOU ARE VIEWING THE LIVE FEED AS {residentView.resident.name.toUpperCase()}</strong>
            <span className="resident-view-banner__details">
              PHONE · {residentView.resident.phone} &nbsp; / &nbsp; MOST RECENT ADDRESS · {residentAddress}
            </span>
          </div>
          <button className="resident-view-banner__cancel" onClick={finishResidentView} type="button">CANCEL · RETURN TO ADMIN VIEW</button>
        </section>
      )}
      {!leftPanelCollapsed ? (
      <aside className={`incident-sidebar${entryScreen === 'map' ? '' : ' incident-sidebar--welcome'}`} aria-label={entryScreen === 'map' ? 'Current incident status' : 'Resident entry'}>
        {entryScreen !== 'map' ? (
          <section className="welcome-panel resident-entry-panel" aria-labelledby="resident-entry-title">
            <p className="welcome-panel__eyebrow">DISASTERDISPATCH // COMMUNITY VIEW</p>
            {entryScreen === 'landing' && (
              <>
                <h1 id="resident-entry-title">Know what's happening near you.</h1>
                <p className="welcome-panel__intro">DisasterDispatch shows nearby incidents and helps you understand your proximity to danger.</p>
                <p className="welcome-panel__note">A simple local view to help you stay informed and find guidance.</p>
                <button className="console-button console-button--primary welcome-panel__button" onClick={() => { setSignupError(''); setEntryScreen('signup'); }} type="button">Get started</button>
                <button className="resident-debug-link" onClick={() => { setReturningError(''); setEntryScreen('returning'); }} type="button">DEBUG: already have an account?</button>
              </>
            )}

            {entryScreen === 'returning' && (
              <form className="resident-entry-form" onSubmit={(event) => void lookupReturningResident(event)}>
                <h1 id="resident-entry-title">Welcome back</h1>
                <p className="welcome-panel__intro">Enter the name and phone number on your local resident record.</p>
                <label>FIRST NAME<input autoComplete="given-name" onChange={(event) => setReturningFirstName(event.target.value)} required value={returningFirstName} /></label>
                <label>LAST NAME<input autoComplete="family-name" onChange={(event) => setReturningLastName(event.target.value)} required value={returningLastName} /></label>
                <label>PHONE NUMBER<input autoComplete="tel" onChange={(event) => setReturningPhone(event.target.value)} pattern="\+[1-9][0-9]{1,14}" placeholder="+15551234567" required title="Use international format, such as +15551234567." type="tel" value={returningPhone} /></label>
                <p className="resident-entry-hint">Use the same international phone format used when you registered.</p>
                {returningError && <p className="console-error" role="alert">{returningError}</p>}
                <button className="console-button console-button--primary" disabled={submittingEntry} type="submit">{submittingEntry ? 'Checking…' : 'Open my map'}</button>
                <button className="resident-debug-link" onClick={() => setEntryScreen('landing')} type="button">Back</button>
              </form>
            )}

            {entryScreen === 'signup' && (
              <form className="resident-entry-form" onSubmit={(event) => {
                event.preventDefault();
                if (!signupLocation || !signupLocationConfirmed) {
                  setSignupError('Choose and confirm your address or map location before continuing.');
                  return;
                }
                setSignupError('');
                setEntryScreen('confirm');
              }}>
                <h1 id="resident-entry-title">Create your resident profile</h1>
                <p className="welcome-panel__intro">Add your contact and location so the map can show nearby incident information.</p>
                <label>FIRST NAME<input autoComplete="given-name" onChange={(event) => setFirstName(event.target.value)} required value={firstName} /></label>
                <label>LAST NAME<input autoComplete="family-name" onChange={(event) => setLastName(event.target.value)} required value={lastName} /></label>
                <label>PHONE NUMBER<input autoComplete="tel" onChange={(event) => setPhone(event.target.value)} pattern="\+[1-9][0-9]{1,14}" placeholder="+15551234567" required title="Use international format, such as +15551234567." type="tel" value={phone} /></label>
                <div className="resident-location-choice" role="group" aria-label="Choose how to set your location">
                  <button className={signupLocationMode === 'address' ? 'is-selected' : ''} onClick={() => { setSignupLocationMode('address'); setSignupLocation(null); setSignupLocationConfirmed(false); signupMarkerRef.current?.remove(); }} type="button">Enter an address</button>
                  <button className={signupLocationMode === 'map' ? 'is-selected' : ''} onClick={() => { setSignupLocationMode('map'); setSignupLocation(null); setSignupLocationConfirmed(false); signupMarkerRef.current?.remove(); }} type="button">Place on map</button>
                </div>
                {signupLocationMode === 'address' ? (
                  <AddressSearch
                    id="signup-address-search"
                    label="HOME OR CURRENT ADDRESS"
                    onSelect={({ lat, lng, label }) => {
                      setSignupLocation({ lat, lng, label });
                      setSignupLocationConfirmed(false);
                      mapRef.current?.flyTo([lat, lng], Math.max(mapRef.current.getZoom(), 13), {
                        animate: true,
                        duration: 0.8,
                      });
                    }}
                    onQueryChange={() => { setSignupLocation(null); setSignupLocationConfirmed(false); }}
                  />
                ) : (
                  <p className="resident-entry-hint">Click your location on the map. A marker will appear; confirm it here before continuing.</p>
                )}
                {signupLocation && (
                  <div className="resident-location-confirmation">
                    <span>{signupLocation.label}</span>
                    <button className="console-button" onClick={() => setSignupLocationConfirmed(true)} type="button">
                      {signupLocationConfirmed ? 'Location confirmed' : signupLocationMode === 'map' ? 'Confirm pinned location' : 'Use this address'}
                    </button>
                  </div>
                )}
                {signupLocationMode === 'map' && <p className="resident-map-selection">{signupLocation ? 'PIN PLACED — CONFIRM TO CONTINUE' : 'WAITING FOR MAP PIN'}</p>}
                {signupError && <p className="console-error" role="alert">{signupError}</p>}
                <button className="console-button console-button--primary" disabled={!signupLocationConfirmed} type="submit">Review registration</button>
                <button className="resident-debug-link" onClick={() => setEntryScreen('landing')} type="button">Back</button>
              </form>
            )}

            {entryScreen === 'confirm' && (
              <section className="resident-entry-form" aria-labelledby="resident-entry-title">
                <h1 id="resident-entry-title">Confirm your details</h1>
                <p className="welcome-panel__intro">Review your information. Confirm once more to add this profile to the local database.</p>
                <div className="resident-review-card">
                  <span>NAME</span><strong>{firstName.trim()} {lastName.trim()}</strong>
                  <span>PHONE</span><strong>{phone.trim()}</strong>
                  <span>LOCATION</span><strong>{signupLocation?.label ?? 'No location selected'}</strong>
                </div>
                {signupError && <p className="console-error" role="alert">{signupError}</p>}
                <button className="console-button console-button--primary" disabled={submittingEntry || !signupLocationConfirmed} onClick={() => void createResident()} type="button">{submittingEntry ? 'Registering…' : 'Confirm & register'}</button>
                <button className="resident-debug-link" onClick={() => setEntryScreen('signup')} type="button">Back to edit details</button>
              </section>
            )}
          </section>
        ) : (
          <>
        <div className="sidebar-section-title">
          <span>{residentProfile ? `welcome, ${residentProfile.firstName}!` : 'current incident status'}</span>
          <div className="sidebar-section-title__actions">
            <span className="mono-small">N={incidents.length.toLocaleString()}</span>
            <button
              aria-label="Collapse incident panel"
              className="panel-collapse-button"
              onClick={() => setLeftPanelCollapsed(true)}
              type="button"
            >
              ‹
            </button>
          </div>
        </div>

        {selectedZone ? (
          <section className="lead-incident">
            <p className="serif-title">{displayZoneName(selectedZone)}</p>
            <p className="mono-line">SOURCE: {selectedZone.source.toUpperCase()}</p>
            <p className="mono-line">STATUS: {selectedZone.severity.toUpperCase()}</p>
            <p className="mono-line">
              DISTANCE: {location ? formatDistance(selectedZone.distanceM) : 'FROM MAP CENTER'}
            </p>
            {!location && <p className="mono-line">SET A LOCATION TO ASSESS YOUR PROXIMITY</p>}
          </section>
        ) : (
          <section className="lead-incident lead-incident--empty">
            <p className="serif-title">No active incidents</p>
            <p className="mono-line">LIVE ZONE FEED IS CLEAR</p>
          </section>
        )}

        <section className="location-control" aria-labelledby="location-title">
          <div className="section-rule-title" id="location-title">YOUR LOCATION</div>
          <AddressSearch
            id="map-address-search"
            label="ADDRESS OR PLACE"
            onSelect={({ lat, lng }) => applyLocation('manual', lat, lng)}
          />
          <div className="location-actions">
            <button className="console-button" disabled={locating} onClick={useDeviceLocation}>
              {locating ? 'Locating…' : 'Use my location'}
            </button>
            <button
              className="console-button"
              disabled={!nearestIncident}
              onClick={testNearIncident}
              title="Set a simulated location at the nearest active incident"
            >
              Test near incident
            </button>
          </div>
          <p className="location-mode">{sourceLabel}</p>
          {residentProfile && <p className="location-mode location-mode--address">MOST RECENT ADDRESS · {residentAddress}</p>}
          {locationError && <p className="console-error" role="alert">{locationError}</p>}
        </section>

        <section className="zone-list-section">
          <div className="section-rule-title">ZONES ON MAP</div>
          {incidents.length === 0 ? (
            <p className="sidebar-empty">No active zones are being reported.</p>
          ) : (
            <div className="zone-list">
              {incidents.slice(0, 8).map((incident, index) => {
                const statusLabel = !location
                  ? 'SET LOCATION'
                  : incident.distanceM <= IMMINENT_DISTANCE_M
                    ? 'IMMEDIATE PROXIMITY'
                    : incident.distanceM <= APPROACHING_DISTANCE_M
                      ? 'ADVISORY RANGE'
                      : 'OUTSIDE RISK RANGE';
                const level = incident.distanceM <= IMMINENT_DISTANCE_M ? 'imminent' : incident.distanceM <= APPROACHING_DISTANCE_M ? 'advisory' : 'safe';
                return (
                  <button
                    aria-pressed={focusedZoneId === incident.id}
                    className={`zone-card zone-card--${level}${index === 0 ? ' is-nearest' : ''}${focusedZoneId === incident.id ? ' is-selected' : ''}`}
                    key={incident.id || index}
                    onClick={() => focusIncident(incident)}
                  >
                    <span className="zone-card__main">
                      <span className="zone-card__name">Zone {incident.id.slice(0, 5).toUpperCase() || 'ACTIVE'}</span>
                      <span className="mono-small">{statusLabel}</span>
                    </span>
                    <span className="zone-card__distance">
                      {location ? formatDistance(incident.distanceM) : String(index + 1).padStart(2, '0')}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="resident-counts" aria-label="Resident counts">
          <div className="section-rule-title">RESIDENT COUNTS</div>
          <div className="count-row count-row--urgent"><span>IMMEDIATE</span><strong>{totals.atRisk.toLocaleString()}</strong></div>
          <div className="count-row count-row--advisory"><span>WAITING / ADVISORY</span><strong>{totals.waiting.toLocaleString()}</strong></div>
          <div className="count-row count-row--safe"><span>HELPED</span><strong>{totals.helped.toLocaleString()}</strong></div>
        </section>

        <p className="map-reference">
          Map bands show distance from your selected location. Proximity estimates are informational;
          follow official emergency instructions.
        </p>
          </>
        )}
      </aside>
      ) : (
        <button
          aria-label="Expand incident panel"
          className="panel-edge-tab panel-edge-tab--left"
          onClick={() => setLeftPanelCollapsed(false)}
          type="button"
        >
          <span aria-hidden="true">›</span> INCIDENTS
        </button>
      )}

      <section className="map-stage" aria-label="Live incident map">
        <div className="map-stage__map" ref={mapContainerRef} />
        <div className="map-status-pills">
          <span className={`map-status-pill${status === 'connected' ? ' is-live' : ''}`}>
            <i aria-hidden="true" /> {connectionLabel}
          </span>
          <span className="map-status-pill">{incidents.length} ACTIVE ZONES</span>
        </div>
        <div className="map-legend-console">
          <span><i className="legend-dot legend-dot--fire" /> IMMINENT</span>
          <span><i className="legend-dot legend-dot--advisory" /> APPROACHING</span>
          {location && <span><i className="legend-dot legend-dot--you" /> YOU</span>}
        </div>
      </section>

      {isNear && selectedZone && riskTier && !rightPanelCollapsed && (
        <aside
          className={`resident-desk${rightPanelExpanded ? ' is-expanded' : ''}`}
          aria-label="Resident alert and safety conversation"
        >
          <div className="resident-desk__heading">
            <span>resident alert // safety desk</span>
            <div className="resident-desk__heading-actions">
              <span className="mono-small">{riskTier === 'evacuate' ? 'IMMEDIATE' : 'ADVISORY'}</span>
              <button
                aria-label={rightPanelExpanded ? 'Reduce alert panel width' : 'Expand alert panel'}
                aria-pressed={rightPanelExpanded}
                className="panel-collapse-button resident-desk__expand-button"
                onClick={() => setRightPanelExpanded((expanded) => !expanded)}
                title={rightPanelExpanded ? 'Reduce panel width' : 'Expand panel width'}
                type="button"
              >
                {rightPanelExpanded ? '↙' : '↗'}
              </button>
              <button
                aria-label="Collapse resident alert panel"
                className="panel-collapse-button"
                onClick={() => {
                  setRightPanelCollapsed(true);
                  setRightPanelExpanded(false);
                }}
                type="button"
              >
                ›
              </button>
            </div>
          </div>
          <ChatPanel
            briefingAcknowledged={acknowledgedBriefingKey === activeChatIncidentKey}
            chatbot={chatbot}
            key={activeChatIncidentKey ?? 'resident-chat'}
            incidentDistanceM={selectedZone.distanceM}
            incidentName={displayZoneName(selectedZone)}
            incidentSeverity={selectedZone.severity}
            incidentSource={selectedZone.source}
            lang={chatLang}
            onAcknowledgeBriefing={() => {
              const briefingKey = `${selectedZone.id}:${riskTier}:${location?.lat ?? ''}:${location?.lng ?? ''}`;
              setAcknowledgedBriefingKey(briefingKey);
              const residentId = residentProfile?.id ?? residentView?.resident.id ?? 'guest';
              try {
                window.sessionStorage.setItem(`${BRIEFING_SESSION_PREFIX}${residentId}`, briefingKey);
              } catch {
                // Keep the current acknowledgement in memory if storage is unavailable.
              }
            }}
            onLangChange={setChatLang}
            onRequestTransport={createMockTransportRequest}
            onStartOver={() => {
              chatbot.resetConversation();
              setAcknowledgedBriefingKey(null);
            }}
            residentId={residentProfile?.id ?? null}
            riskTier={riskTier}
          />
        </aside>
      )}
      {isNear && rightPanelCollapsed && (
        <button
          aria-label="Expand resident alert panel"
          className="panel-edge-tab panel-edge-tab--right"
          onClick={() => setRightPanelCollapsed(false)}
          type="button"
        >
          ALERT <span aria-hidden="true">‹</span>
        </button>
      )}

    </main>
  );
}
