import type { FastifyInstance } from 'fastify';
import { EventEmitter } from 'node:events';

// Singleton event bus for internal zone-change notifications
export const zoneEvents = new EventEmitter();

export type ZoneChangedPayload = {
  id: string;
  severity: 'approaching' | 'imminent';
  active: boolean;
};

import { db } from '../db.js';
import { parse } from 'csv-parse/sync';

const FIRMS_URL = 'https://firms.modaps.eosdis.nasa.gov/api/area/csv';
const BUFFER_METRES = 500;

type FirmsRow = {
  latitude: string;
  longitude: string;
  frp: string;
  confidence: string;
};

export async function syncFirms(): Promise<void> {
  const apiKey = process.env['NASA_FIRMS_API_KEY'];
  const bbox = process.env['FIRMS_BOUNDING_BOX'];
  const frpThreshold = Number(process.env['FIRMS_IMMINENT_FRP_THRESHOLD'] ?? 50);

  // Detect placeholder or missing configuration without attempting a network call.
  if (!apiKey || apiKey === 'your_firms_api_key_here' || apiKey.trim() === '') {
    console.warn('[firms-sync] NASA_FIRMS_API_KEY not configured — skipping live sync');
    return;
  }
  if (!bbox || bbox.trim() === '') {
    console.warn('[firms-sync] FIRMS_BOUNDING_BOX not configured — skipping live sync');
    return;
  }

  const bounds = bbox.split(',').map((coordinate) => Number(coordinate.trim()));
  if (
    bounds.length !== 4 ||
    bounds.some((coordinate) => !Number.isFinite(coordinate)) ||
    bounds[0]! < -180 || bounds[0]! > 180 ||
    bounds[1]! < -90 || bounds[1]! > 90 ||
    bounds[2]! < -180 || bounds[2]! > 180 ||
    bounds[3]! < -90 || bounds[3]! > 90 ||
    bounds[0]! >= bounds[2]! || bounds[1]! >= bounds[3]!
  ) {
    console.warn('[firms-sync] FIRMS_BOUNDING_BOX must be west,south,east,north with valid coordinate bounds — skipping live sync');
    return;
  }

  const requestBbox = bounds.join(',');
  const url = `${FIRMS_URL}/${apiKey}/VIIRS_SNPP_NRT/${requestBbox}/1`;
  let csvText: string;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const responseBody = (await res.text()).split(apiKey).join('[redacted]').replace(/\s+/g, ' ').slice(0, 240);
      console.error(`[firms-sync] HTTP ${res.status} from FIRMS API${responseBody ? `: ${responseBody}` : ''}`);
      return;
    }
    csvText = await res.text();
  } catch (err) {
    console.error('[firms-sync] Network error:', err);
    return;
  }

  let rows: FirmsRow[];
  try {
    rows = parse(csvText, { columns: true, skip_empty_lines: true }) as FirmsRow[];
  } catch {
    console.warn('[firms-sync] Failed to parse FIRMS CSV');
    return;
  }

  if (rows.length === 0) {
    console.log('[firms-sync] No active fire hotspots in bounding box');
    return;
  }

  // Build a stable external_id from lat/lng rounded to 4 decimal places (~11 m
  // resolution) so the same hotspot is not duplicated across poll cycles.
  let upserted = 0;
  let reconfirmed = 0;
  for (const row of rows) {
    const lat = parseFloat(row.latitude);
    const lng = parseFloat(row.longitude);
    const frp = parseFloat(row.frp);
    if (isNaN(lat) || isNaN(lng)) continue;

    const severity: 'approaching' | 'imminent' = frp >= frpThreshold ? 'imminent' : 'approaching';

    // external_id: stable key for deduplication across poll cycles.
    const externalId = `firms_${lat.toFixed(4)}_${lng.toFixed(4)}`;

    // acq_date + acq_time from FIRMS CSV identify the original satellite pass.
    // We store this as observed_at so freshness correctly reflects the actual
    // observation time, not the moment we fetched it.
    const firmsRow = row as FirmsRow & { acq_date?: string; acq_time?: string };
    let observedAt: string | null = null;
    if (firmsRow.acq_date && firmsRow.acq_time) {
      // acq_time is a 4-digit HHMM string; convert to HH:MM for parsing.
      const timeStr = firmsRow.acq_time.padStart(4, '0');
      const isoStr = `${firmsRow.acq_date}T${timeStr.slice(0, 2)}:${timeStr.slice(2, 4)}:00Z`;
      const parsed = new Date(isoStr);
      if (!isNaN(parsed.getTime())) observedAt = isoStr;
    }

    const { rows: result } = await db.query<{ id: string; inserted: boolean }>(
      `INSERT INTO danger_zones (source, zone, severity, active, external_id, observed_at)
       VALUES (
         'firms',
         ST_Buffer(ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)::geography,
         $4,
         true,
         $5,
         COALESCE($6::timestamptz, NOW())
       )
       ON CONFLICT (external_id) DO UPDATE SET
         -- Update severity in case frp changed between polls.
         severity    = EXCLUDED.severity,
         -- Mark the zone active again if it was soft-deleted and re-detected.
         active      = true,
         -- updated_at tracks the last time this sync confirmed the zone.
         updated_at  = NOW()
         -- observed_at is intentionally NOT updated: it retains the original
         -- satellite acquisition time so we do not misrepresent observation age.
       RETURNING id,
         (xmax = 0) AS inserted`,
      [lng, lat, BUFFER_METRES, severity, externalId, observedAt],
    );

    if (result[0]) {
      if (result[0].inserted) {
        upserted++;
      } else {
        reconfirmed++;
      }
      zoneEvents.emit('zone:changed', {
        id: result[0].id,
        severity,
        active: true,
      } satisfies ZoneChangedPayload);
    }
  }

  console.log(
    `[firms-sync] ${upserted} new hotspots inserted, ${reconfirmed} existing zones re-confirmed from ${rows.length} FIRMS records`,
  );
}

export function startFirmsPoller(intervalMs = 10 * 60 * 1000): void {
  syncFirms().catch((err) => console.error('[firms-sync] Initial sync error:', err));
  setInterval(() => {
    syncFirms().catch((err) => console.error('[firms-sync] Sync error:', err));
  }, intervalMs);
}

// Admin route plugin
const createZoneSchema = {
  body: {
    type: 'object',
    required: ['severity', 'polygon'],
    properties: {
      severity: { type: 'string', enum: ['approaching', 'imminent'] },
      // polygon: array of [lng, lat] ring coordinates
      polygon: {
        type: 'array',
        items: {
          type: 'array',
          items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
          minItems: 4,
        },
        minItems: 1,
      },
    },
    additionalProperties: false,
  },
} as const;

const idParamSchema = {
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
} as const;

const patchZoneSchema = {
  params: idParamSchema.params,
  body: {
    type: 'object',
    properties: {
      severity: { type: 'string', enum: ['approaching', 'imminent'] },
      active: { type: 'boolean' },
    },
    additionalProperties: false,
  },
} as const;

export async function dangerZonesRoutes(app: FastifyInstance): Promise<void> {
  // Admin key guard
  app.addHook('onRequest', async (request, reply) => {
    const expectedKey = process.env['ADMIN_API_KEY'];
    const key = request.headers['x-api-key'];
    if (!expectedKey || key !== expectedKey) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }
  });

  // POST /api/v1/admin/danger-zones
  app.post('/', { schema: createZoneSchema }, async (request, reply) => {
    const { severity, polygon } = request.body as {
      severity: 'approaching' | 'imminent';
      polygon: number[][][];
    };

    // Build a WKT polygon from the ring coordinates [[lng,lat],...]
    const ring = polygon[0]!;
    const coords = ring.map(([lng, lat]) => `${lng} ${lat}`).join(', ');
    const wkt = `POLYGON((${coords}))`;

    const { rows } = await db.query<{ id: string; severity: string; active: boolean }>(
      `INSERT INTO danger_zones (source, zone, severity, active)
       VALUES ('admin', ST_GeogFromText($1), $2, true)
       RETURNING id, source, severity, active, created_at`,
      [wkt, severity],
    );

    zoneEvents.emit('zone:changed', {
      id: rows[0]!.id,
      severity,
      active: true,
    } satisfies ZoneChangedPayload);

    return reply.status(201).send(rows[0]);
  });

  // PATCH /api/v1/admin/danger-zones/:id
  app.patch('/:id', { schema: patchZoneSchema }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { severity?: string; active?: boolean };

    const setClauses: string[] = [];
    const values: unknown[] = [];

    if (body.severity !== undefined) {
      values.push(body.severity);
      setClauses.push(`severity = $${values.length}`);
    }
    if (body.active !== undefined) {
      values.push(body.active);
      setClauses.push(`active = $${values.length}`);
    }
    if (setClauses.length === 0) {
      return reply.status(400).send({ error: 'Nothing to update' });
    }
    setClauses.push(`updated_at = NOW()`);
    values.push(id);

    const { rows } = await db.query(
      `UPDATE danger_zones SET ${setClauses.join(', ')} WHERE id = $${values.length}
       RETURNING id, source, severity, active, updated_at`,
      values,
    );
    if (rows.length === 0) return reply.status(404).send({ error: 'Zone not found' });

    zoneEvents.emit('zone:changed', {
      id: rows[0].id,
      severity: rows[0].severity,
      active: rows[0].active,
    } satisfies ZoneChangedPayload);

    return rows[0];
  });

  // DELETE /api/v1/admin/danger-zones/:id  (soft delete — sets active = false)
  app.delete('/:id', { schema: idParamSchema }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { rows } = await db.query(
      `UPDATE danger_zones SET active = false, updated_at = NOW()
       WHERE id = $1 RETURNING id, severity, active`,
      [id],
    );
    if (rows.length === 0) return reply.status(404).send({ error: 'Zone not found' });

    zoneEvents.emit('zone:changed', {
      id: rows[0].id,
      severity: rows[0].severity,
      active: false,
    } satisfies ZoneChangedPayload);

    return reply.status(200).send(rows[0]);
  });
}
