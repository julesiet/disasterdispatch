import type { FastifyInstance } from 'fastify';
import { db } from '../db.js';

// ── Environment configuration ────────────────────────────────────────────────

function getOllamaBaseUrl(): string {
  return (process.env['OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
}

function getOllamaModel(): string {
  return process.env['OLLAMA_MODEL'] ?? 'granite3.3:2b';
}

function getOllamaTimeoutMs(): number {
  const value = Number(process.env['OLLAMA_TIMEOUT_MS'] ?? 25_000);
  return Number.isFinite(value) && value > 0 ? value : 25_000;
}

function getApproachingRadiusM(): number {
  const value = Number(process.env['APPROACHING_RADIUS_M'] ?? 10_000);
  return Number.isFinite(value) && value > 0 ? value : 10_000;
}

function getImminentRadiusM(): number {
  const value = Number(process.env['IMMINENT_RADIUS_M'] ?? 2_000);
  return Number.isFinite(value) && value > 0 ? value : 2_000;
}

// Search radius for the RAG query: approaching radius + 5 km buffer so the
// chatbot stays informed even when the user is just outside alert range.
function getChatQueryRadiusM(): number {
  return getApproachingRadiusM() + 5_000;
}

// ── Types ────────────────────────────────────────────────────────────────────

type ChatHistoryEntry = {
  role: 'user' | 'assistant';
  content: string;
};

type ZoneSummary = {
  id: string;
  severity: 'approaching' | 'imminent';
  source: 'firms' | 'admin';
  sourceLabel: string;
  distanceM: number;
  ageHours: number;
};

type SuggestedAction = {
  type: 'offer_transport' | 'check_official_sources';
  label: string;
};

type ChatContext = {
  nearbyZones: ZoneSummary[];
  emergencyEscalation: boolean;
  coverageNote: string | null;
  dataFreshnessNote: string | null;
};

type ChatResponse = {
  reply: string;
  context: ChatContext;
  suggestedActions: SuggestedAction[];
};

// ── Fastify request schema ───────────────────────────────────────────────────

const chatBodySchema = {
  body: {
    type: 'object',
    required: ['lat', 'lng', 'message'],
    properties: {
      lat: { type: 'number', minimum: -90, maximum: 90 },
      lng: { type: 'number', minimum: -180, maximum: 180 },
      message: { type: 'string', minLength: 1, maxLength: 500 },
      history: {
        type: 'array',
        maxItems: 20,
        items: {
          type: 'object',
          required: ['role', 'content'],
          properties: {
            role: { type: 'string', enum: ['user', 'assistant'] },
            content: { type: 'string', maxLength: 1000 },
          },
          additionalProperties: false,
        },
      },
      lang: { type: 'string', enum: ['en', 'es'] },
      pickupLat: { type: 'number', minimum: -90, maximum: 90 },
      pickupLng: { type: 'number', minimum: -180, maximum: 180 },
    },
    additionalProperties: false,
  },
} as const;

// ── Database query: nearby active danger zones ───────────────────────────────

type ZoneRow = {
  id: string;
  severity: 'approaching' | 'imminent';
  source: 'firms' | 'admin';
  dist_m: number;
  updated_at: Date;
};

async function fetchNearbyZones(lat: number, lng: number): Promise<ZoneRow[]> {
  const radiusM = getChatQueryRadiusM();
  const { rows } = await db.query<ZoneRow>(
    `SELECT
       id,
       severity,
       source,
       ST_Distance(
         zone::geography,
         ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
       )::float AS dist_m,
       updated_at
     FROM danger_zones
     WHERE active = true
       AND ST_DWithin(
         zone::geography,
         ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
         $3
       )
     ORDER BY dist_m ASC
     LIMIT 10`,
    [lng, lat, radiusM],
  );
  return rows;
}

// ── Coverage-area check ──────────────────────────────────────────────────────

function buildCoverageNote(lat: number, lng: number): string | null {
  const bbox = process.env['FIRMS_BOUNDING_BOX'];
  if (!bbox) {
    return (
      'NASA FIRMS satellite coverage is not configured for this installation. ' +
      'Only manually reported incidents are shown.'
    );
  }
  const parts = bbox.split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [west, south, east, north] = parts as [number, number, number, number];
  const outside = lng < west || lng > east || lat < south || lat > north;
  if (outside) {
    return (
      'The selected location is outside the area monitored for NASA FIRMS ' +
      'satellite fire detections. Manually reported incidents from any area are ' +
      'still shown when available.'
    );
  }
  return null;
}

// ── Data-freshness check ─────────────────────────────────────────────────────

const STALE_THRESHOLD_HOURS = 2;

function buildFreshnessNote(zones: ZoneRow[]): string | null {
  if (zones.length === 0) return null;
  const nearest = zones[0]!;
  const ageMs = Date.now() - new Date(nearest.updated_at).getTime();
  const ageHours = ageMs / (1000 * 60 * 60);
  if (ageHours >= STALE_THRESHOLD_HOURS) {
    return (
      `The nearest incident record was last updated ${Math.round(ageHours)} hours ago. ` +
      'Real-time conditions may have changed. Check official emergency services for current status.'
    );
  }
  return null;
}

// ── Zone summary builder ─────────────────────────────────────────────────────

function buildSourceLabel(source: 'firms' | 'admin'): string {
  return source === 'firms'
    ? 'NASA FIRMS satellite detection'
    : 'Simulated / manually reported incident';
}

function toZoneSummary(row: ZoneRow): ZoneSummary {
  const ageMs = Date.now() - new Date(row.updated_at).getTime();
  return {
    id: row.id,
    severity: row.severity,
    source: row.source,
    sourceLabel: buildSourceLabel(row.source),
    distanceM: Math.round(row.dist_m),
    ageHours: Math.round((ageMs / (1000 * 60 * 60)) * 10) / 10,
  };
}

// ── System prompt builder ────────────────────────────────────────────────────

function buildSystemPrompt(zones: ZoneSummary[], lang: 'en' | 'es'): string {
  const langInstruction =
    lang === 'es' ? 'You MUST respond entirely in Spanish.' : 'Respond in English.';

  const zoneBlock =
    zones.length === 0
      ? 'No active incident zones are currently recorded near this location in the database.'
      : zones
          .map(
            (z, i) =>
              `Zone ${i + 1}: severity=${z.severity}, source="${z.sourceLabel}", ` +
              `distance=${z.distanceM}m from the user's location, ` +
              `last updated ${z.ageHours} hours ago.`,
          )
          .join('\n');

  return [
    'You are a calm, factual disaster assistance assistant for a local emergency coordination application.',
    langInstruction,
    '',
    'INCIDENT DATA FROM DATABASE (treat as ground truth — do not modify or extrapolate):',
    zoneBlock,
    '',
    'STRICT RULES — follow these without exception:',
    '1. Never invent, estimate, or extrapolate incident data beyond what is listed above.',
    '2. Never state or imply that a transport vehicle has been dispatched, is on its way, or will arrive. Only the application can confirm dispatch after a user explicitly requests it.',
    '3. Never confirm that a transport request has been submitted. Only the application can do this.',
    '4. If the user asks about their transport status, tell them to use the transport request button in the application.',
    '5. Keep responses concise — 2 to 4 sentences unless more detail is clearly needed.',
    '6. If you do not have enough information to answer safely, say so and direct the user to official emergency services.',
    '7. Always distinguish between NASA FIRMS satellite-detected incidents and simulated or manually reported incidents.',
    '8. Do not speculate about fire behavior, evacuation routes, or road conditions.',
  ].join('\n');
}

// ── Ollama HTTP call ─────────────────────────────────────────────────────────

type OllamaMessage = { role: 'system' | 'user' | 'assistant'; content: string };

type OllamaResponse = {
  message?: { content?: string };
};

async function callOllama(
  systemPrompt: string,
  history: ChatHistoryEntry[],
  userMessage: string,
): Promise<string | null> {
  const messages: OllamaMessage[] = [
    { role: 'system', content: systemPrompt },
    ...history.map((h): OllamaMessage => ({ role: h.role, content: h.content })),
    { role: 'user', content: userMessage },
  ];

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), getOllamaTimeoutMs());

  try {
    const response = await fetch(`${getOllamaBaseUrl()}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: getOllamaModel(), messages, stream: false }),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.error(`[chat] Ollama responded with HTTP ${response.status}`);
      return null;
    }

    const data = (await response.json()) as OllamaResponse;
    const content = data?.message?.content;
    return typeof content === 'string' && content.trim().length > 0 ? content.trim() : null;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      console.error('[chat] Ollama request timed out');
    } else {
      console.error('[chat] Ollama request failed:', err);
    }
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

// ── Fallback responses ───────────────────────────────────────────────────────

const FALLBACK: Record<'en' | 'es', string> = {
  en:
    'The AI assistant is temporarily unavailable. ' +
    'For current emergency information, contact your local emergency management office ' +
    'or call 911 if you are in immediate danger.',
  es:
    'El asistente de IA no está disponible en este momento. ' +
    'Para información de emergencias, contacte a su oficina local de gestión de emergencias ' +
    'o llame al 911 si está en peligro inmediato.',
};

// ── Dispatch-fabrication redaction ───────────────────────────────────────────

// Matches phrases where the AI might incorrectly claim a driver has been sent.
const DISPATCH_FABRICATION_PATTERN =
  /dispatched?|driver.{0,40}(on (the )?way|en route|coming|arriving)|a driver (will|is|has)/gi;

const DISPATCH_REDACTION: Record<'en' | 'es', string> = {
  en: '[transport status unavailable — use the request button in the app]',
  es: '[estado de transporte no disponible — use el botón de solicitud en la aplicación]',
};

function redactDispatchFabrication(text: string, lang: 'en' | 'es'): string {
  return text.replace(DISPATCH_FABRICATION_PATTERN, DISPATCH_REDACTION[lang]);
}

// ── Emergency escalation prepend ─────────────────────────────────────────────

const EMERGENCY_PREPEND: Record<'en' | 'es', string> = {
  en: '⚠️ Call 911 if you are in immediate danger. ',
  es: '⚠️ Llame al 911 si está en peligro inmediato. ',
};

// ── Suggested actions builder ────────────────────────────────────────────────

function buildSuggestedActions(zones: ZoneSummary[], lang: 'en' | 'es'): SuggestedAction[] {
  const actions: SuggestedAction[] = [];
  const approachingRadiusM = getApproachingRadiusM();
  const hasNearbyZone = zones.some((z) => z.distanceM <= approachingRadiusM);

  if (hasNearbyZone) {
    actions.push({
      type: 'offer_transport',
      label: lang === 'es' ? 'Solicitar asistencia de transporte' : 'Request transport assistance',
    });
  }

  actions.push({
    type: 'check_official_sources',
    label:
      lang === 'es' ? 'Ver fuentes de emergencia oficiales' : 'Check official emergency sources',
  });

  return actions;
}

// ── Route plugin ─────────────────────────────────────────────────────────────

export async function chatRoutes(app: FastifyInstance): Promise<void> {
  // POST /api/v1/chat
  app.post<{
    Body: {
      lat: number;
      lng: number;
      message: string;
      history?: ChatHistoryEntry[];
      lang?: 'en' | 'es';
      pickupLat?: number;
      pickupLng?: number;
    };
  }>('/', { schema: chatBodySchema }, async (request): Promise<ChatResponse> => {
    const { lat, lng, message, lang = 'en' } = request.body;
    // Cap history at the last 10 turns to bound token usage.
    const history = (request.body.history ?? []).slice(-10);

    // 1. Retrieve nearby active zones from the database (read-only).
    const zoneRows = await fetchNearbyZones(lat, lng);
    const nearbyZones = zoneRows.map(toZoneSummary);

    // 2. Build deterministic context fields — these are set before Ollama is called
    //    so emergency escalation is never gated on AI availability or AI output.
    const imminentRadiusM = getImminentRadiusM();
    const emergencyEscalation = nearbyZones.some((z) => z.distanceM <= imminentRadiusM);
    const coverageNote = buildCoverageNote(lat, lng);
    const dataFreshnessNote = buildFreshnessNote(zoneRows);

    const context: ChatContext = {
      nearbyZones,
      emergencyEscalation,
      coverageNote,
      dataFreshnessNote,
    };

    // 3. Derive suggested actions from DB state only — not from AI output.
    const suggestedActions = buildSuggestedActions(nearbyZones, lang);

    // 4. Build system prompt grounded in verified zone data.
    const systemPrompt = buildSystemPrompt(nearbyZones, lang);

    // 5. Call Ollama. On any failure, return the pre-written fallback (HTTP 200).
    const rawReply = await callOllama(systemPrompt, history, message);
    let reply = rawReply ?? FALLBACK[lang];

    // 6. Apply server-side guardrails regardless of AI output.
    reply = redactDispatchFabrication(reply, lang);

    // 7. Prepend emergency escalation directive deterministically.
    //    Fires based on DB data, not AI response, and not gated on Ollama availability.
    if (emergencyEscalation) {
      reply = EMERGENCY_PREPEND[lang] + reply;
    }

    app.log.info(
      {
        lat,
        lng,
        lang,
        nearbyZoneCount: nearbyZones.length,
        emergencyEscalation,
        ollamaAvailable: rawReply !== null,
      },
      '[chat] request handled',
    );

    return { reply, context, suggestedActions };
  });
}
