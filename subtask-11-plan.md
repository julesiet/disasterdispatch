# Sub-Task 11 — AI-Powered Location-Aware Disaster Assistance Chatbot

## Top-Level Overview

Replace the stub "LIVE CHAT // SITUATION DESK" panel in the existing Resident View with
a fully functional, RAG-powered conversational assistant. The chatbot retrieves live
disaster data from PostgreSQL/PostGIS, generates grounded conversational responses
through IBM Granite 3.3 2B running locally via Ollama, and integrates with the existing
transport-request workflow. It is accessible at all times from the Resident View,
regardless of whether a nearby disaster has been reported. All processing is local and
simulated.

**Revised design requirements:**
- Users must be able to request assistance at a selected pickup location that may differ
  from their registered home address.
- Emergency escalation must not depend solely on proximity to a reported zone or on the
  AI model — it is always shown deterministically when the nearest active zone is within
  the configured `IMMINENT_RADIUS_M` threshold.
- Verified disaster facts (zone count, distance, severity, source label, freshness) and
  transport status are returned as structured fields separate from AI-generated text.
  The frontend must present them independently from the conversational reply.
- A resident UUID alone is not treated as authentication. Resident-specific transport
  status is not returned from the chat endpoint based solely on a UUID. Transport
  requests are submitted via a separate endpoint (Phase B) which enforces its own checks.
- The chatbot handles stale incident data (zone `updated_at` age), unavailable NASA
  FIRMS data, missing or unset locations, and locations outside the monitored bounding
  box.
- All existing application functionality and UI styling is preserved.

**Scope:** Local development only. No cloud hosting, no paid AI services.

**Stack additions:**
- Ollama HTTP API (`http://127.0.0.1:11434/api/chat`) — called from the API server only
- IBM Granite 3.3 2B (`granite3.3:2b`) — model must be pulled before first use

---

## Architecture Overview

```
Browser (HeatmapPage / ChatPanel — Phase C)
  └─► POST /api/v1/chat
        Body: { lat, lng, message, history, lang?, pickupLat?, pickupLng? }
        Response: {
          reply: string,              // AI-generated conversational text
          context: {                  // deterministic DB-sourced facts
            nearbyZones: ZoneSummary[],
            emergencyEscalation: boolean,
            coverageNote: string | null,
            dataFreshnessNote: string | null,
          },
          suggestedActions: SuggestedAction[],
        }

API (Fastify — packages/api/src/routes/chat.ts)
  ├─ validate input (coordinates, message length, history depth)
  ├─ RAG: PostGIS query for nearby active zones (uses APPROACHING_RADIUS_M + 5 km buffer)
  ├─ build system prompt grounding AI in zone facts
  ├─ call Ollama (IBM Granite 3.3 2B) with AbortController timeout
  ├─ apply server-side guardrails (dispatch fabrication redaction)
  ├─ prepend emergency escalation if nearest zone within IMMINENT_RADIUS_M (deterministic)
  └─ return structured { reply, context, suggestedActions }

Ollama (local, http://127.0.0.1:11434)
  └─► model: granite3.3:2b (non-streaming)
```

---

## Phases

### Phase A — Backend RAG Chat Endpoint ← current
Build `POST /api/v1/chat` with PostGIS retrieval, Ollama integration, guardrails, and
structured response.

### Phase B — Backend: Transport-Request-via-Chat Endpoint
Add `POST /api/v1/chat/request-transport` accepting `{ residentId, pickupLat, pickupLng }`.
Pickup location may differ from registered home address. Enforces its own auth/duplicate
checks. NOT part of Phase A — this endpoint is read-only.

### Phase C — Frontend: ChatPanel Component
Replace the stub `sendChatMessage` in `HeatmapPage.tsx` with a real `ChatPanel`
component, always visible in map mode, wired to both Phase A and Phase B endpoints.
Presents `context` facts separately from the AI `reply`. Language toggle (EN/ES).

### Phase D — Hardened Fallbacks and Edge Cases
Spanish server-side translations for all deterministic strings, staleness warnings,
coverage-area notes for locations outside the monitored bounding box, and additional
UI refinements.

---

## Sub-Tasks

---

### Sub-Task 11-A — Backend: RAG Chat Endpoint

**Status:** [ ] pending

**Intent:**
Create `POST /api/v1/chat`. The handler validates coordinates and input, queries the
database for nearby active zones using configured risk thresholds, assembles a grounded
context block for the AI prompt, calls the Ollama HTTP API (IBM Granite 3.3 2B), applies
deterministic post-processing guardrails, and returns a structured response separating
AI-generated text from verified data. The endpoint is entirely read-only.

**Expected Outcomes:**
- `POST /api/v1/chat` accepts and validates:
  `{ lat, lng, message (≤500 chars), history (≤10 turns), lang?: 'en'|'es',
     pickupLat?: number, pickupLng?: number }`
- Returns `{ reply, context: { nearbyZones, emergencyEscalation, coverageNote,
  dataFreshnessNote }, suggestedActions }`.
- `nearbyZones` is sourced entirely from the DB — never from AI output. Each entry
  carries `id`, `severity`, `source`, human-readable `sourceLabel`, `distanceM`,
  `ageHours` (derived from `updated_at`).
- `emergencyEscalation` is `true` when any zone's `distanceM <= IMMINENT_RADIUS_M`
  (read from env var). This flag is set before Ollama is called and is unaffected by
  the AI response.
- `suggestedActions` is derived from DB state only: if at least one active zone exists
  within `APPROACHING_RADIUS_M`, action `{ type: 'offer_transport' }` is included.
- When Ollama is unreachable or times out, `reply` is a pre-written fallback string;
  HTTP status is still 200.
- The system prompt forbids the model from: fabricating zone facts, confirming dispatch,
  or inventing transport status.
- Server-side redaction replaces any AI phrase matching dispatch confirmation patterns.
- `coverageNote` is non-null when the supplied coordinates are outside the configured
  `FIRMS_BOUNDING_BOX` (or when the env var is not set), alerting the frontend that
  FIRMS data may not cover this location.
- `dataFreshnessNote` is non-null when the nearest zone's `updated_at` is older than
  2 hours, indicating the data may be stale.
- No DB writes. No transport requests created. No resident data returned.
- Registered in `app.ts` under `/api/v1/chat`.
- `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_TIMEOUT_MS` added to `.env.example`.

**Todo List:**
- [x] Verify all column names and types against the actual migration SQL before writing queries.
- [ ] Create `packages/api/src/routes/chat.ts`.
- [ ] Register `chatRoutes` in `packages/api/src/app.ts` under `/api/v1/chat`.
- [ ] Add `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_TIMEOUT_MS` to `.env.example`.
- [ ] Run `npm.cmd run build` and `npm.cmd run lint`; report pre-existing vs new errors.

**Relevant Context:**
- `danger_zones` columns: `id`, `source` ('firms'|'admin'), `zone` (GEOGRAPHY POLYGON),
  `severity` ('approaching'|'imminent'), `active` (BOOLEAN), `created_at`, `updated_at`.
  No `frp` column — freshness comes from `updated_at`.
- Risk threshold env vars: `APPROACHING_RADIUS_M` (default 10000 m),
  `IMMINENT_RADIUS_M` (default 2000 m). Read via `process.env` in the route handler,
  same pattern as `dispatch-engine.ts`.
- PostGIS distance pattern: `ST_DWithin(zone::geography, ST_SetSRID(ST_MakePoint($lng,$lat),4326)::geography, $radiusM)`.
  Distance retrieval: `ST_Distance(zone::geography, ST_SetSRID(ST_MakePoint($lng,$lat),4326)::geography)`.
- Ollama chat API: `POST /api/chat` body `{ model, messages: [{role,content}], stream: false }`.
  Response shape: `{ message: { content: string } }`.
- Use native `fetch` (Node 18+ — no additional dependency needed).
- Wrap Ollama call with `AbortController` + `signal` for the timeout.
- All API imports must use `.js` extensions (ESM Node16). Schemas inline as `const … as const`.
- Source label: `source === 'firms'` → "NASA FIRMS satellite detection";
  `source === 'admin'` → "Simulated / manually reported incident".

---

### Sub-Task 11-B — Backend: Transport-Request-via-Chat Endpoint

**Status:** [ ] pending

**Intent:**
Add `POST /api/v1/chat/request-transport` for when a resident explicitly confirms they
want transport assistance. Accepts an optional `pickupLat`/`pickupLng` that may differ
from the resident's registered home address. Reuses existing dispatch logic.

**Expected Outcomes:**
- Accepts `{ residentId, pickupLat?, pickupLng? }`.
- Returns 409 if the resident already has a `waiting` or `assigned` request.
- Inserts a `transport_requests` row; calls `startDispatchEngine`; calls
  `pushHeatmapUpdate`.
- `pickupLat`/`pickupLng`, when provided, are stored (requires a schema migration to
  add `pickup_location GEOGRAPHY(POINT,4326)` to `transport_requests`).
- Returns `{ ok: true, requestId }` on success.
- Note: resident UUID is accepted but not treated as proof of identity — this endpoint
  is for local simulation only until authentication is added.

**Todo List:**
- [ ] Add migration 009: `ALTER TABLE transport_requests ADD COLUMN IF NOT EXISTS
      pickup_location GEOGRAPHY(POINT,4326)`.
- [ ] Add `POST /request-transport` to `chat.ts`.
- [ ] Run duplicate-check query before inserting.
- [ ] Derive tier/priority from latest unanswered alert; fall back to approaching/2.
- [ ] Insert transport_request with optional pickup_location.
- [ ] Call `startDispatchEngine` and `pushHeatmapUpdate`.

**Relevant Context:**
- `startDispatchEngine(sms, transportRequestId, excludeDriverId?)` in `dispatch-engine.ts`.
- `app.sms` is the decorated SmsService — accessible from the Fastify route plugin
  closure via the `FastifyInstance` parameter.

---

### Sub-Task 11-C — Frontend: ChatPanel Component

**Status:** [ ] pending

**Intent:**
Replace the stub chat section in `HeatmapPage.tsx` with a real `ChatPanel` component
wired to `POST /api/v1/chat`. Presents structured `context` facts (zones, emergency
escalation, freshness note) independently of the AI conversational reply. Always visible
in map mode regardless of whether a nearby incident exists.

**Expected Outcomes:**
- `src/components/ChatPanel.tsx` renders the full resident-desk chat section.
- Uses all existing CSS classes unchanged.
- Accepts `lat`, `lng`, `riskTier`, `nearestIncident`, `residentId`, `initialMessage`
  as props.
- When no incident is nearby, the panel renders with a general help greeting.
- Language toggle (EN/ES) in the chat heading resets history on switch.
- Shows `context.nearbyZones` as a structured fact block above the AI reply.
- Shows `emergencyEscalation` banner when `context.emergencyEscalation === true`.
- Two-step transport confirmation before calling Phase B endpoint.
- Pickup location selector: allows user to use current selected location or enter a
  different address (reuses `AddressSearch`).
- Graceful display of fallback message when Ollama is unavailable.

---

### Sub-Task 11-D — Language Support & Edge-Case Hardening

**Status:** [ ] pending

**Intent:**
Full Spanish translations for all deterministic server strings; staleness and coverage
warnings displayed in the UI; additional guardrails for missing location and outside-
coverage-area edge cases.

---

## Files Created or Modified

### Phase A
| File | Action |
|---|---|
| `packages/api/src/routes/chat.ts` | Created |
| `packages/api/src/app.ts` | Modified — register chatRoutes |
| `.env.example` | Modified — add OLLAMA_* vars |
| `PLAN.md` | Modified — add Sub-Task 11 |

### Phase B–D (future)
| File | Action |
|---|---|
| `packages/api/src/db/migrate.ts` | Modified — migration 009 pickup_location |
| `packages/web/src/components/ChatPanel.tsx` | Created |
| `packages/web/src/pages/HeatmapPage.tsx` | Modified — replace inline chat |
| `packages/web/src/styles.css` | Modified — minimal additions only if needed |

## Environment Variables Added (Phase A)

| Variable | Description | Default |
|---|---|---|
| `OLLAMA_BASE_URL` | Ollama server base URL | `http://127.0.0.1:11434` |
| `OLLAMA_MODEL` | Model identifier passed to Ollama | `granite3.3:2b` |
| `OLLAMA_TIMEOUT_MS` | AbortController timeout for Ollama calls in ms | `25000` |

## Known Follow-Up Work (Sub-Task 11)

- [ ] Add production-grade authentication before the transport-request endpoint is
      used in any non-local context.
- [ ] Deduplicate FIRMS hotspots on repeated polls (documented gap in PLAN.md).
- [ ] Allow user to set a named pickup location saved to their resident profile.
- [ ] Paginate conversation history server-side for very long sessions.
