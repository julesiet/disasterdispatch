import type { FastifyInstance } from 'fastify';
import { db } from '../db.js';
import { startDispatchEngine } from '../services/dispatch-engine.js';
import type { SmsService } from '../services/sms.js';
import { pushHeatmapUpdate } from './heatmap.js';

const phonePattern = '^\\+[1-9]\\d{1,14}$';

const createResidentSchema = {
  body: {
    type: 'object',
    required: ['name', 'phone', 'lat', 'lng'],
    properties: {
      name: { type: 'string', minLength: 1 },
      phone: { type: 'string', pattern: phonePattern },
      lat: { type: 'number', minimum: -90, maximum: 90 },
      lng: { type: 'number', minimum: -180, maximum: 180 },
      location_label: { type: 'string', maxLength: 300 },
    },
    additionalProperties: false,
  },
} as const;

const getResidentSchema = {
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
} as const;

const lookupResidentSchema = {
  body: {
    type: 'object',
    required: ['first_name', 'last_name', 'phone'],
    properties: {
      first_name: { type: 'string', minLength: 1, maxLength: 120 },
      last_name: { type: 'string', minLength: 1, maxLength: 120 },
      phone: { type: 'string', pattern: phonePattern },
    },
    additionalProperties: false,
  },
} as const;

const transportRequestSchema = {
  params: getResidentSchema.params,
  body: {
    type: 'object',
    required: ['lat', 'lng'],
    properties: {
      lat: { type: 'number', minimum: -90, maximum: 90 },
      lng: { type: 'number', minimum: -180, maximum: 180 },
      notes: { type: 'string', minLength: 1, maxLength: 1200 },
    },
    additionalProperties: false,
  },
} as const;

function configuredMeters(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export async function residentsRoutes(app: FastifyInstance) {
  // POST /api/v1/residents
  app.post('/', { schema: createResidentSchema }, async (request, reply) => {
    const { name, phone, lat, lng, location_label } = request.body as {
      name: string;
      phone: string;
      lat: number;
      lng: number;
      location_label?: string;
    };

    try {
      const { rows } = await db.query(
        `INSERT INTO residents (name, phone, location, location_label)
         VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5)
         RETURNING id, name, phone, location_label, created_at`,
        [name, phone, lng, lat, location_label?.trim() || null],
      );
      pushHeatmapUpdate().catch(() => null);
      return reply.status(201).send(rows[0]);
    } catch (err: unknown) {
      const pg = err as { code?: string };
      if (pg.code === '23505') {
        return reply.status(409).send({ error: 'Phone number already registered' });
      }
      throw err;
    }
  });

  // POST /api/v1/residents/lookup — local returning-resident lookup for the landing flow.
  app.post('/lookup', { schema: lookupResidentSchema }, async (request, reply) => {
    const { first_name, last_name, phone } = request.body as {
      first_name: string;
      last_name: string;
      phone: string;
    };
    const { rows } = await db.query(
      `SELECT id, name, phone, location_label,
              ST_Y(location::geometry) AS lat,
              ST_X(location::geometry) AS lng,
              created_at
       FROM residents
       WHERE phone = $1
         AND LOWER(SPLIT_PART(REGEXP_REPLACE(TRIM(name), '[[:space:]]+', ' ', 'g'), ' ', 1)) = LOWER($2)
         AND LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(name), '[[:space:]]+', ' ', 'g'), '^.* ', '')) = LOWER($3)
       LIMIT 1`,
      [phone.trim(), first_name.trim(), last_name.trim()],
    );
    if (rows.length === 0) {
      return reply.status(404).send({ error: 'No resident matches that name and phone number.' });
    }
    return rows[0];
  });

  // Explicit local mock transport request from the resident safety chat.
  app.post('/:id/transport-requests', { schema: transportRequestSchema }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { lat, lng, notes } = request.body as { lat: number; lng: number; notes?: string };
    const requestNotes = notes?.trim() || null;
    const approachingRadiusM = configuredMeters('APPROACHING_RADIUS_M', 10_000);
    const imminentRadiusM = configuredMeters('IMMINENT_RADIUS_M', 2_000);
    const client = await db.connect();
    let requestId = '';
    let alreadyActive = false;

    try {
      await client.query('BEGIN');
      const resident = await client.query('SELECT id FROM residents WHERE id = $1 FOR UPDATE', [id]);
      if (resident.rows.length === 0) {
        await client.query('ROLLBACK');
        return reply.status(404).send({ error: 'Resident profile not found.' });
      }

      const { rows: activeRequests } = await client.query<{ id: string }>(
        `SELECT id
         FROM transport_requests
         WHERE resident_id = $1 AND status IN ('waiting', 'assigned')
         ORDER BY created_at DESC
         LIMIT 1`,
        [id],
      );

      if (activeRequests[0]) {
        requestId = activeRequests[0].id;
        alreadyActive = true;
        if (requestNotes) {
          await client.query(
            `UPDATE transport_requests SET notes = $2, updated_at = NOW() WHERE id = $1`,
            [requestId, requestNotes],
          );
        }
      } else {
        const { rows: nearbyZones } = await client.query<{ distance_m: number }>(
          `SELECT ST_Distance(
                    zone::geography,
                    ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
                  ) AS distance_m
           FROM danger_zones
           WHERE active = true
             AND ST_DWithin(
               zone::geography,
               ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
               $3
             )
           ORDER BY distance_m ASC
           LIMIT 1`,
          [lng, lat, approachingRadiusM],
        );

        if (!nearbyZones[0]) {
          await client.query('ROLLBACK');
          return reply.status(409).send({ error: 'Transport requests are available only near an active incident.' });
        }

        const tier = nearbyZones[0].distance_m <= imminentRadiusM ? 'imminent' : 'approaching';
        const priority = tier === 'imminent' ? 1 : 2;
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO transport_requests (resident_id, tier, priority, pickup_location, notes)
           VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, $6)
           RETURNING id`,
          [id, tier, priority, lng, lat, requestNotes],
        );
        requestId = rows[0]!.id;
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    if (!alreadyActive) {
      try {
        await startDispatchEngine(app.sms as SmsService, requestId);
      } catch (error) {
        app.log.error(error, 'Could not send mock driver offer');
      }
    }
    pushHeatmapUpdate().catch(() => null);

    const { rows } = await db.query(
      `SELECT tr.id, tr.tier, tr.status, tr.priority, tr.notes, tr.created_at,
              ST_Y(COALESCE(tr.pickup_location, r.location)::geometry) AS pickup_lat,
              ST_X(COALESCE(tr.pickup_location, r.location)::geometry) AS pickup_lng,
              latest.id AS latest_dispatch_id,
              latest.driver_id AS latest_driver_id,
              latest.status AS dispatch_status,
              latest_driver.name AS driver_name,
              last_decline.id AS last_declined_dispatch_id,
              last_decline.driver_id AS last_declined_driver_id,
              declined_driver.name AS last_declined_driver_name
       FROM transport_requests tr
       JOIN residents r ON r.id = tr.resident_id
       LEFT JOIN LATERAL (
         SELECT id, driver_id, status
         FROM driver_dispatches
         WHERE transport_request_id = tr.id
         ORDER BY created_at DESC
         LIMIT 1
       ) latest ON true
       LEFT JOIN drivers latest_driver ON latest_driver.id = latest.driver_id
       LEFT JOIN LATERAL (
         SELECT id, driver_id
         FROM driver_dispatches
         WHERE transport_request_id = tr.id AND status = 'declined'
         ORDER BY updated_at DESC
         LIMIT 1
       ) last_decline ON true
       LEFT JOIN drivers declined_driver ON declined_driver.id = last_decline.driver_id
       WHERE tr.id = $1`,
      [requestId],
    );

    return reply.status(alreadyActive ? 200 : 201).send({
      already_active: alreadyActive,
      request: rows[0],
    });
  });

  app.get('/:id/transport-requests/active', { schema: getResidentSchema }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const resident = await db.query('SELECT id FROM residents WHERE id = $1', [id]);
    if (resident.rows.length === 0) return reply.status(404).send({ error: 'Resident profile not found.' });

    const { rows } = await db.query(
      `SELECT tr.id, tr.status, tr.tier, tr.updated_at,
              latest.id AS latest_dispatch_id,
              latest.driver_id AS latest_driver_id,
              latest.status AS dispatch_status,
              latest_driver.name AS driver_name,
              last_decline.id AS last_declined_dispatch_id,
              last_decline.driver_id AS last_declined_driver_id,
              declined_driver.name AS last_declined_driver_name
       FROM transport_requests tr
       LEFT JOIN LATERAL (
         SELECT id, driver_id, status
         FROM driver_dispatches
         WHERE transport_request_id = tr.id
         ORDER BY created_at DESC
         LIMIT 1
       ) latest ON true
       LEFT JOIN drivers latest_driver ON latest_driver.id = latest.driver_id
       LEFT JOIN LATERAL (
         SELECT id, driver_id
         FROM driver_dispatches
         WHERE transport_request_id = tr.id AND status = 'declined'
         ORDER BY updated_at DESC
         LIMIT 1
       ) last_decline ON true
       LEFT JOIN drivers declined_driver ON declined_driver.id = last_decline.driver_id
       WHERE tr.resident_id = $1 AND tr.status IN ('waiting', 'assigned')
       ORDER BY tr.created_at DESC
       LIMIT 1`,
      [id],
    );
    return { request: rows[0] ?? null };
  });

  // GET /api/v1/residents/:id
  app.get('/:id', { schema: getResidentSchema }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { rows } = await db.query(
      `SELECT id, name, phone, location_label,
              ST_Y(location::geometry) AS lat,
              ST_X(location::geometry) AS lng,
              created_at
       FROM residents WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) return reply.status(404).send({ error: 'Resident not found' });
    return rows[0];
  });
}
