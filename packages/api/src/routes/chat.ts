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

// Rate limit: max requests per IP per window (protects local Ollama from flooding).
const RATE_LIMIT_MAX = Number(process.env['CHAT_RATE_LIMIT_MAX'] ?? 20);
const RATE_LIMIT_WINDOW_MS = Number(process.env['CHAT_RATE_LIMIT_WINDOW_MS'] ?? 60_000);

// ── In-process rate limiter (no external dependencies) ───────────────────────

type RateBucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, RateBucket>();

/** Returns true if the request is within the allowed rate. */
function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
    return true;
  }
  bucket.count += 1;
  return bucket.count <= RATE_LIMIT_MAX;
}

// Prune stale buckets every 10 minutes to avoid unbounded memory growth.
setInterval(
  () => {
    const now = Date.now();
    for (const [key, bucket] of rateBuckets) {
      if (now >= bucket.resetAt) rateBuckets.delete(key);
    }
  },
  10 * 60 * 1000,
);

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
  /** Age of the original satellite/admin observation in hours. */
  ageHours: number;
  /** Age since the record was last confirmed by a sync, in hours. */
  lastSeenHours: number;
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
  /** True when Ollama was not reachable and a fallback was returned. */
  aiUnavailable?: boolean;
  /** True when FIRMS is not configured or has a placeholder key. */
  firmsUnconfigured?: boolean;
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
  /** Original satellite acquisition time (FIRMS only); equals created_at for admin zones. */
  observed_at: Date;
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
       updated_at,
       COALESCE(observed_at, created_at) AS observed_at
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

// ── FIRMS configuration probe ─────────────────────────────────────────────────

function isFirmsConfigured(): boolean {
  const key = process.env['NASA_FIRMS_API_KEY'];
  const bbox = process.env['FIRMS_BOUNDING_BOX'];
  return !!(key && key !== 'your_firms_api_key_here' && bbox && bbox.trim().length > 0);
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

  // observed_at is the original satellite acquisition time (or admin creation time).
  // updated_at is the last time the row was touched (upsert / sync confirmation).
  const observedMs = Date.now() - new Date(nearest.observed_at).getTime();
  const observedHours = observedMs / (1000 * 60 * 60);

  const syncMs = Date.now() - new Date(nearest.updated_at).getTime();
  const syncHours = syncMs / (1000 * 60 * 60);

  if (observedHours >= STALE_THRESHOLD_HOURS) {
    const h = Math.round(observedHours);
    const syncNote =
      syncHours < STALE_THRESHOLD_HOURS
        ? ' The sync system re-confirmed this zone recently.'
        : ` The sync system last confirmed this zone ${Math.round(syncHours)} hours ago.`;
    return (
      `The nearest incident was originally observed ${h} hour${h !== 1 ? 's' : ''} ago.${syncNote} ` +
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
  const observedMs = Date.now() - new Date(row.observed_at).getTime();
  const syncMs = Date.now() - new Date(row.updated_at).getTime();
  return {
    id: row.id,
    severity: row.severity,
    source: row.source,
    sourceLabel: buildSourceLabel(row.source),
    distanceM: Math.round(row.dist_m),
    ageHours: Math.round((observedMs / (1000 * 60 * 60)) * 10) / 10,
    lastSeenHours: Math.round((syncMs / (1000 * 60 * 60)) * 10) / 10,
  };
}

// ── Self-reported emergency detection ───────────────────────────────────────
//
// Detects explicit statements of immediate danger in English and Spanish,
// independently of any recorded incident proximity.
// Intentionally conservative: targets direct first-person danger reports.

const SELF_REPORT_PATTERNS: RegExp[] = [
  // English
  /\b(i(('?m| am)|'?ve been))\s+(trapped|stuck|surrounded|injured|hurt|on\s+fire|burning)\b/i,
  /\b(fire\s+is\s+(here|at\s+my|right\s+(outside|next)))\b/i,
  /\b(i\s+need\s+(help|rescue|assistance)\s+(now|immediately|urgently))\b/i,
  /\b(emergency|evacuate\s+now|help\s+me|save\s+me)\b/i,
  /\bi\s+can\s+(see|smell)\s+(the\s+)?fire\b/i,
  /\bfire\s+is\s+coming\b/i,
  // Spanish
  /\b(estoy\s+(atrapado|atrapada|herido|herida|rodeado|rodeada|en\s+llamas))\b/i,
  /\b(el\s+fuego\s+est[aá]\s+(aqu[ií]|llegando|cerca))\b/i,
  /\b(necesito\s+ayuda\s+(ahora|ya|inmediatamente))\b/i,
  /\b(emergencia|ay[uú]denme|s[oó]corr(o|an))\b/i,
  /\bveo\s+(el\s+)?fuego\b/i,
];

function detectSelfReportedEmergency(message: string): boolean {
  return SELF_REPORT_PATTERNS.some((pattern) => pattern.test(message));
}

// ── System prompt builder ────────────────────────────────────────────────────

function buildSystemPrompt(
  zones: ZoneSummary[],
  lang: 'en' | 'es',
  firmsConfigured: boolean,
  isInitialResponse: boolean,
): string {
  const langInstruction =
    lang === 'es' ? 'You MUST respond entirely in Spanish.' : 'Respond in English.';

  const zoneBlock =
    zones.length === 0
      ? 'No active incident zones are currently recorded near this location in the database.'
      : zones
          .map(
            (z, i) =>
              `Zone ${i + 1}: severity=${z.severity}, source="${z.sourceLabel}", ` +
              `distance=${z.distanceM}m, ` +
              `observation age=${z.ageHours}h, last sync confirmation=${z.lastSeenHours}h ago.`,
          )
          .join('\n');

  const firmsNote = firmsConfigured
    ? 'NASA FIRMS satellite data is configured and active for this installation.'
    : 'NASA FIRMS satellite data is NOT configured for this installation. Only manually simulated incidents are available.';

  const coverageDisclaimer =
    zones.length === 0
      ? 'IMPORTANT: The absence of recorded incidents does NOT confirm that the area is safe. ' +
        'The database only reflects incidents that have been reported or detected within the monitoring coverage area. ' +
        'Conditions outside the monitored area are unknown.'
      : '';

  return [
    'You are a calm, factual disaster assistance assistant for a local emergency coordination application.',
    langInstruction,
    '',
    'INCIDENT DATA FROM DATABASE (treat as ground truth — do not modify or extrapolate):',
    zoneBlock,
    '',
    firmsNote,
    coverageDisclaimer,
    '',
    'STRICT RULES — follow these without exception:',
    '1. Never invent, estimate, or extrapolate incident data beyond what is listed above.',
    '2. CRITICAL: Never state or imply that a transport vehicle has been dispatched, is on its way, or will arrive.',
    '   Only the application can confirm dispatch after a user explicitly requests it through the official transport button.',
    '3. Never confirm that a transport request has been submitted. Only the application can do this.',
    '4. If the user asks about their transport status, tell them to use the transport request button in the application.',
    '5. Keep responses concise — 2 to 4 sentences unless more detail is clearly needed.',
    '6. If you do not have enough information to answer safely, say so and direct the user to official emergency services.',
    '7. Always distinguish between NASA FIRMS satellite-detected incidents and simulated or manually reported incidents.',
    '8. Do not speculate about fire behavior, evacuation routes, or road conditions.',
    '9. When no incidents are recorded, never imply the area is safe — unknown does not mean clear.',
    '10. Never state that the system has confirmed the area is clear or safe.',
    ...(isInitialResponse
      ? [
          'INITIAL RESPONSE FORMATTING: Use Markdown bold (**...**) only for the essential confirmed incident fact and any immediate action the resident should take. Keep advisory guidance, proximity estimates, uncertainty, sources, and caveats in regular text. Do not bold the whole response or bold advisory information.',
        ]
      : []),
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

// ── Fallback responses (Ollama unavailable) ───────────────────────────────────

const FALLBACK: Record<'en' | 'es', string> = {
  en:
    'The AI assistant is temporarily unavailable. ' +
    'For current emergency information, contact your local emergency management office ' +
    'or **call 911 if you are in immediate danger**.',
  es:
    'El asistente de IA no está disponible en este momento. ' +
    'Para información de emergencias, contacte a su oficina local de gestión de emergencias ' +
    'o **llame al 911 si está en peligro inmediato**.',
};

// ── Deterministic emergency response (bypasses Ollama) ───────────────────────
//
// When either the database confirms imminent proximity OR the user explicitly
// reports being in danger, return a deterministic response without waiting for
// Ollama. This ensures critical safety guidance is never gated on AI availability.

const DETERMINISTIC_EMERGENCY: Record<'en' | 'es', string> = {
  en:
    '**Call 911 immediately if you or someone near you is in immediate danger.** ' +
    'Move away from the hazard if you can do so safely. ' +
    'Do not wait for further instructions — follow the directions of local emergency services. ' +
    'If you cannot evacuate, go to the highest floor or an interior room, close all doors and windows, and signal for help.',
  es:
    '**Llame al 911 de inmediato si usted o alguien cercano está en peligro inmediato.** ' +
    'Aléjese del peligro si puede hacerlo de forma segura. ' +
    'No espere más instrucciones — siga las indicaciones de los servicios de emergencia locales. ' +
    'Si no puede evacuar, vaya al piso más alto o a una habitación interior, cierre puertas y ventanas, y pida ayuda.',
};

// ── Dispatch-fabrication redaction ───────────────────────────────────────────
//
// Belt-and-suspenders check on the AI output. The system prompt already forbids
// dispatch claims; this regex catches any that slip through. It is intentionally
// conservative to avoid redacting legitimate uses of these words.

const DISPATCH_FABRICATION_PATTERNS: RegExp[] = [
  /\b(a\s+)?driver\s+(has\s+been|is|will\s+be)\s+(dispatched?|sent|assigned|en\s+route|on\s+(the\s+)?way|coming|arriving)/gi,
  /\bdispatched?\s+to\s+(your|the)\s+(location|address|home)/gi,
  /\b(transport(ation)?\s+(is|has\s+been)\s+(confirmed?|arranged?|sent|dispatched?))\b/gi,
  /\byour\s+(ride|transport|pickup)\s+(is\s+)?(on\s+(the\s+)?way|confirmed?|scheduled?|en\s+route)/gi,
];

const DISPATCH_REDACTION: Record<'en' | 'es', string> = {
  en: '[transport status unavailable — use the request button in the application]',
  es: '[estado de transporte no disponible — use el botón de solicitud en la aplicación]',
};

function redactDispatchFabrication(text: string, lang: 'en' | 'es'): string {
  let result = text;
  for (const pattern of DISPATCH_FABRICATION_PATTERNS) {
    result = result.replace(pattern, DISPATCH_REDACTION[lang]);
  }
  return result;
}

// ── Emergency escalation prefix ───────────────────────────────────────────────

const EMERGENCY_PREPEND: Record<'en' | 'es', string> = {
  en: '**⚠ Call 911 if you are in immediate danger.** ',
  es: '**⚠ Llame al 911 si está en peligro inmediato.** ',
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
  }>('/', { schema: chatBodySchema }, async (request, reply): Promise<ChatResponse> => {
    // ── Rate limiting ────────────────────────────────────────────────────────
    const clientIp =
      (request.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ??
      request.socket?.remoteAddress ??
      'unknown';

    if (!checkRateLimit(clientIp)) {
      return reply.status(429).send({ error: 'Too many requests. Please wait before trying again.' }) as never;
    }

    const { lat, lng, message, lang = 'en' } = request.body;
    // Cap history at the last 10 turns to bound token usage.
    const history = (request.body.history ?? []).slice(-10);

    // ── 1. Retrieve nearby active zones (read-only) ──────────────────────────
    let zoneRows: ZoneRow[];
    try {
      zoneRows = await fetchNearbyZones(lat, lng);
    } catch (dbErr) {
      console.error('[chat] Database query failed:', dbErr);
      // Return a safe fallback without exposing DB internals.
      const fallbackContext: ChatContext = {
        nearbyZones: [],
        emergencyEscalation: false,
        coverageNote:
          'Incident data is temporarily unavailable due to a database error. ' +
          'Contact emergency services directly for current hazard information.',
        dataFreshnessNote: null,
        aiUnavailable: false,
        firmsUnconfigured: !isFirmsConfigured(),
      };
      return {
        reply: FALLBACK[lang],
        context: fallbackContext,
        suggestedActions: buildSuggestedActions([], lang),
      };
    }

    const nearbyZones = zoneRows.map(toZoneSummary);

    // ── 2. Build deterministic context fields ────────────────────────────────
    //    These are computed before Ollama is called; emergency escalation is
    //    never gated on AI availability.
    const imminentRadiusM = getImminentRadiusM();
    const proximityEscalation = nearbyZones.some((z) => z.distanceM <= imminentRadiusM);
    const selfReportedEmergency = detectSelfReportedEmergency(message);
    const emergencyEscalation = proximityEscalation || selfReportedEmergency;

    const coverageNote = buildCoverageNote(lat, lng);
    const dataFreshnessNote = buildFreshnessNote(zoneRows);
    const firmsConfigured = isFirmsConfigured();

    const context: ChatContext = {
      nearbyZones,
      emergencyEscalation,
      coverageNote,
      dataFreshnessNote,
      firmsUnconfigured: !firmsConfigured,
    };

    // ── 3. Suggested actions (from DB state only — not from AI) ──────────────
    const suggestedActions = buildSuggestedActions(nearbyZones, lang);

    // ── 4. Deterministic emergency path — skip Ollama entirely ───────────────
    //    When the user reports immediate danger, return guidance immediately
    //    without waiting for the LLM. Prepend the 911 directive.
    if (selfReportedEmergency && !proximityEscalation) {
      const deterministicReply = EMERGENCY_PREPEND[lang] + DETERMINISTIC_EMERGENCY[lang];
      context.aiUnavailable = false;

      // Privacy-safe log: no coordinates, no message content.
      app.log.info(
        {
          lang,
          nearbyZoneCount: nearbyZones.length,
          emergencyEscalation: true,
          escalationSource: 'self_report',
          ollamaAvailable: 'bypassed',
        },
        '[chat] deterministic emergency response returned',
      );

      return { reply: deterministicReply, context, suggestedActions };
    }

    // ── 5. Build system prompt grounded in verified zone data ────────────────
    const systemPrompt = buildSystemPrompt(nearbyZones, lang, firmsConfigured, history.length === 0);

    // ── 6. Call Ollama; on any failure return the pre-written fallback ────────
    const rawReply = await callOllama(systemPrompt, history, message);
    const aiUnavailable = rawReply === null;
let aiReply = rawReply ?? FALLBACK[lang];

    // ── 7. Server-side guardrails on the AI output ───────────────────────────
aiReply = redactDispatchFabrication(aiReply, lang);

    // ── 8. Prepend emergency directive deterministically ─────────────────────
    //    Fires based on DB proximity data, not on AI response content.
    if (emergencyEscalation) {
aiReply = EMERGENCY_PREPEND[lang] + aiReply;
    }

    context.aiUnavailable = aiUnavailable;

    // ── Privacy-safe audit log ───────────────────────────────────────────────
    //    No exact coordinates. No message content. No conversation history.
    //    Only non-sensitive operational metrics.
    app.log.info(
      {
        lang,
        nearbyZoneCount: nearbyZones.length,
        emergencyEscalation,
        escalationSource: emergencyEscalation
          ? proximityEscalation
            ? 'proximity'
            : 'self_report'
          : null,
        ollamaAvailable: !aiUnavailable,
        firmsConfigured,
      },
      '[chat] request handled',
    );

return { reply: aiReply, context, suggestedActions };
  });
}
