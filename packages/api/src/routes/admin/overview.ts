import type { FastifyInstance } from 'fastify';
import { db } from '../../db.js';
import { zoneEvents } from '../../services/firms-sync.js';
import { startDispatchEngine } from '../../services/dispatch-engine.js';
import type { SmsService } from '../../services/sms.js';
import { pushHeatmapUpdate } from '../heatmap.js';

const uuidParams = {
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
} as const;

const transportResponseSchema = {
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  body: {
    type: 'object',
    required: ['driverId', 'response'],
    properties: {
      driverId: { type: 'string', format: 'uuid' },
      response: { type: 'string', enum: ['ACCEPT', 'DECLINE'] },
    },
    additionalProperties: false,
  },
} as const;

const residentSchema = {
  body: {
    type: 'object',
    required: ['name', 'phone', 'lat', 'lng'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      phone: { type: 'string', pattern: '^\\+[1-9]\\d{1,14}$' },
      lat: { type: 'number', minimum: -90, maximum: 90 },
      lng: { type: 'number', minimum: -180, maximum: 180 },
      location_label: { type: 'string', maxLength: 300 },
    },
    additionalProperties: false,
  },
} as const;

const driverSchema = {
  body: {
    type: 'object',
    required: ['name', 'phone', 'lat', 'lng', 'available'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      phone: { type: 'string', pattern: '^\\+[1-9]\\d{1,14}$' },
      lat: { type: 'number', minimum: -90, maximum: 90 },
      lng: { type: 'number', minimum: -180, maximum: 180 },
      available: { type: 'boolean' },
    },
    additionalProperties: false,
  },
} as const;

const zoneSchema = {
  body: {
    type: 'object',
    required: ['severity', 'south', 'west', 'north', 'east'],
    properties: {
      severity: { type: 'string', enum: ['approaching', 'imminent'] },
      south: { type: 'number', minimum: -90, maximum: 90 },
      west: { type: 'number', minimum: -180, maximum: 180 },
      north: { type: 'number', minimum: -90, maximum: 90 },
      east: { type: 'number', minimum: -180, maximum: 180 },
    },
    additionalProperties: false,
  },
} as const;

const zoneUpdateSchema = {
  ...uuidParams,
  body: {
    type: 'object',
    minProperties: 1,
    properties: {
      severity: { type: 'string', enum: ['approaching', 'imminent'] },
      active: { type: 'boolean' },
    },
    additionalProperties: false,
  },
} as const;

type PersonInput = { name: string; phone: string; lat: number; lng: number; location_label?: string };
type DriverInput = PersonInput & { available: boolean };

function uniquePhoneError(error: unknown): boolean {
  return (error as { code?: string }).code === '23505';
}

function configuredMeters(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export async function adminOverviewRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request, reply) => {
    const expectedKey = process.env['ADMIN_API_KEY'];
    if (!expectedKey || request.headers['x-api-key'] !== expectedKey) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/', async () => {
    const [drivers, residents, zones, requests] = await Promise.all([
      db.query(`
        SELECT id, name, phone, available,
               ST_Y(service_area::geometry) AS lat,
               ST_X(service_area::geometry) AS lng,
               created_at
        FROM drivers
        ORDER BY created_at DESC
      `),
      db.query(`
        SELECT id, name, phone, location_label,
               ST_Y(location::geometry) AS lat,
               ST_X(location::geometry) AS lng,
               created_at
        FROM residents
        ORDER BY created_at DESC
      `),
      db.query(`
        SELECT id, source, severity, active, ST_AsGeoJSON(zone::geometry) AS geometry,
               ST_Y(ST_PointOnSurface(zone::geometry)) AS lat,
               ST_X(ST_PointOnSurface(zone::geometry)) AS lng,
               created_at, updated_at
        FROM danger_zones
        ORDER BY active DESC, created_at DESC
      `),
      db.query(`
        SELECT tr.id, tr.resident_id, r.name AS resident_name,
               ST_Y(COALESCE(tr.pickup_location, r.location)::geometry) AS resident_lat,
               ST_X(COALESCE(tr.pickup_location, r.location)::geometry) AS resident_lng,
               tr.tier, tr.status, tr.priority, tr.notes, tr.created_at,
               tr.driver_id, d.name AS driver_name,
               ST_Y(d.service_area::geometry) AS driver_lat,
               ST_X(d.service_area::geometry) AS driver_lng,
               latest.driver_id AS latest_driver_id,
               latest.status AS dispatch_status
        FROM transport_requests tr
        JOIN residents r ON r.id = tr.resident_id
        LEFT JOIN drivers d ON d.id = tr.driver_id
        LEFT JOIN LATERAL (
          SELECT driver_id, status
          FROM driver_dispatches
          WHERE transport_request_id = tr.id
          ORDER BY created_at DESC
          LIMIT 1
        ) latest ON true
        WHERE tr.status IN ('waiting', 'assigned')
        ORDER BY tr.priority ASC, tr.created_at ASC
      `),
    ]);

    return {
      drivers: drivers.rows,
      residents: residents.rows,
      zones: zones.rows,
      requests: requests.rows,
      approaching_radius_m: configuredMeters('APPROACHING_RADIUS_M', 10_000),
      imminent_radius_m: configuredMeters('IMMINENT_RADIUS_M', 2_000),
      driver_request_radius_m: configuredMeters('DRIVER_REQUEST_RADIUS_M', 25 * 1609.344),
      generated_at: new Date().toISOString(),
    };
  });

  app.post('/transport-requests/:id/respond', { schema: transportResponseSchema }, async (request, reply) => {
    const { id: requestId } = request.params as { id: string };
    const { driverId, response } = request.body as { driverId: string; response: 'ACCEPT' | 'DECLINE' };
    const radiusM = configuredMeters('DRIVER_REQUEST_RADIUS_M', 25 * 1609.344);
    const client = await db.connect();
    let declined = false;
    let driverName = '';

    try {
      await client.query('BEGIN');
      const { rows: requestRows } = await client.query<{
        status: string;
        driver_name: string;
        driver_available: boolean;
      }>(
        `SELECT tr.status, d.name AS driver_name, d.available AS driver_available
         FROM transport_requests tr
         JOIN residents r ON r.id = tr.resident_id
         JOIN drivers d ON d.id = $2
         WHERE tr.id = $1
           AND ST_DWithin(d.service_area, COALESCE(tr.pickup_location, r.location), $3)
         FOR UPDATE OF tr, d`,
        [requestId, driverId, radiusM],
      );
      const transportRequest = requestRows[0];
      if (!transportRequest) {
        await client.query('ROLLBACK');
        return reply.status(404).send({ error: 'The selected driver or pickup is no longer in range.' });
      }
      if (transportRequest.status !== 'waiting') {
        await client.query('ROLLBACK');
        return reply.status(409).send({ error: 'This transport request is no longer waiting.' });
      }
      driverName = transportRequest.driver_name;

      const { rows: dispatchRows } = await client.query<{
        id: string;
        driver_id: string;
        status: string;
      }>(
        `SELECT id, driver_id, status
         FROM driver_dispatches
         WHERE transport_request_id = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [requestId],
      );
      const latest = dispatchRows[0];
      const pendingForThisDriver = latest?.status === 'pending' && latest.driver_id === driverId;
      if (latest?.status === 'pending' && latest.driver_id !== driverId) {
        await client.query('ROLLBACK');
        return reply.status(409).send({ error: 'This request is currently offered to another driver.' });
      }

      const { rows: reservedRows } = await client.query(
        `SELECT 1
         FROM driver_dispatches dd
         JOIN transport_requests tr ON tr.id = dd.transport_request_id
         WHERE dd.driver_id = $1 AND tr.id <> $2
           AND (dd.status = 'pending' OR (dd.status = 'accepted' AND tr.status = 'assigned'))
         LIMIT 1`,
        [driverId, requestId],
      );
      if (reservedRows.length > 0 || (!pendingForThisDriver && !transportRequest.driver_available)) {
        await client.query('ROLLBACK');
        return reply.status(409).send({ error: 'This driver is no longer available for this request.' });
      }

      if (response === 'DECLINE') {
        if (pendingForThisDriver) {
          await client.query(
            `UPDATE driver_dispatches SET status = 'declined', updated_at = NOW() WHERE id = $1`,
            [latest!.id],
          );
        } else {
          await client.query(
            `INSERT INTO driver_dispatches (driver_id, transport_request_id, status)
             VALUES ($1, $2, 'declined')`,
            [driverId, requestId],
          );
        }
        declined = true;
      } else {
        let dispatchId = latest?.id;
        if (!pendingForThisDriver) {
          const { rows } = await client.query<{ id: string }>(
            `INSERT INTO driver_dispatches (driver_id, transport_request_id, status)
             VALUES ($1, $2, 'pending') RETURNING id`,
            [driverId, requestId],
          );
          dispatchId = rows[0]!.id;
        }
        await client.query(
          `UPDATE driver_dispatches SET status = 'accepted', updated_at = NOW() WHERE id = $1`,
          [dispatchId],
        );
        await client.query(
          `UPDATE transport_requests
           SET status = 'assigned', driver_id = $1, updated_at = NOW()
           WHERE id = $2`,
          [driverId, requestId],
        );
        await client.query('UPDATE drivers SET available = false WHERE id = $1', [driverId]);
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    if (declined) {
      await startDispatchEngine(app.sms as SmsService, requestId, driverId).catch((error) => {
        app.log.error(error, 'Could not offer the rejected request to another driver');
      });
    }
    pushHeatmapUpdate().catch(() => null);
    return { ok: true, response, driver: { id: driverId, name: driverName } };
  });

  app.post('/residents', { schema: residentSchema }, async (request, reply) => {
    const { name, phone, lat, lng, location_label } = request.body as PersonInput;
    try {
      const { rows } = await db.query(
        `INSERT INTO residents (name, phone, location, location_label)
         VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5)
         RETURNING id, name, phone, location_label, ST_Y(location::geometry) AS lat,
                   ST_X(location::geometry) AS lng, created_at`,
        [name.trim(), phone.trim(), lng, lat, location_label?.trim() || null],
      );
      pushHeatmapUpdate().catch(() => null);
      return reply.status(201).send(rows[0]);
    } catch (error) {
      if (uniquePhoneError(error)) return reply.status(409).send({ error: 'Phone number already registered.' });
      throw error;
    }
  });

  app.patch('/residents/:id', { schema: { ...uuidParams, ...residentSchema } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { name, phone, lat, lng, location_label } = request.body as PersonInput;
    try {
      const { rows } = await db.query(
        `UPDATE residents SET name = $1, phone = $2,
                location_label = $3,
                location = ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography
         WHERE id = $6
         RETURNING id, name, phone, location_label, ST_Y(location::geometry) AS lat,
                   ST_X(location::geometry) AS lng, created_at`,
        [name.trim(), phone.trim(), location_label?.trim() || null, lng, lat, id],
      );
      if (rows.length === 0) return reply.status(404).send({ error: 'Resident not found.' });
      pushHeatmapUpdate().catch(() => null);
      return rows[0];
    } catch (error) {
      if (uniquePhoneError(error)) return reply.status(409).send({ error: 'Phone number already registered.' });
      throw error;
    }
  });

  app.delete('/residents/:id', { schema: uuidParams }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { rows } = await db.query('DELETE FROM residents WHERE id = $1 RETURNING id', [id]);
    if (rows.length === 0) return reply.status(404).send({ error: 'Resident not found.' });
    pushHeatmapUpdate().catch(() => null);
    return { ok: true };
  });

  app.post('/drivers', { schema: driverSchema }, async (request, reply) => {
    const { name, phone, lat, lng, available } = request.body as DriverInput;
    try {
      const { rows } = await db.query(
        `INSERT INTO drivers (name, phone, service_area, available)
         VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5)
         RETURNING id, name, phone, available,
                   ST_Y(service_area::geometry) AS lat,
                   ST_X(service_area::geometry) AS lng, created_at`,
        [name.trim(), phone.trim(), lng, lat, available],
      );
      return reply.status(201).send(rows[0]);
    } catch (error) {
      if (uniquePhoneError(error)) return reply.status(409).send({ error: 'Phone number already registered.' });
      throw error;
    }
  });

  app.patch('/drivers/:id', { schema: { ...uuidParams, ...driverSchema } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { name, phone, lat, lng, available } = request.body as DriverInput;
    try {
      const { rows } = await db.query(
        `UPDATE drivers SET name = $1, phone = $2,
                service_area = ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography,
                available = $5
         WHERE id = $6
         RETURNING id, name, phone, available,
                   ST_Y(service_area::geometry) AS lat,
                   ST_X(service_area::geometry) AS lng, created_at`,
        [name.trim(), phone.trim(), lng, lat, available, id],
      );
      if (rows.length === 0) return reply.status(404).send({ error: 'Driver not found.' });
      return rows[0];
    } catch (error) {
      if (uniquePhoneError(error)) return reply.status(409).send({ error: 'Phone number already registered.' });
      throw error;
    }
  });

  app.delete('/drivers/:id', { schema: uuidParams }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rows: activeAssignments } = await client.query(
        `SELECT id FROM transport_requests
         WHERE driver_id = $1 AND status = 'assigned'
         LIMIT 1 FOR UPDATE`,
        [id],
      );
      if (activeAssignments.length > 0) {
        await client.query('ROLLBACK');
        return reply.status(409).send({ error: 'This driver has an active assigned request. Complete or reassign it before deleting the driver.' });
      }
      await client.query('UPDATE transport_requests SET driver_id = NULL WHERE driver_id = $1', [id]);
      const { rows } = await client.query('DELETE FROM drivers WHERE id = $1 RETURNING id', [id]);
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return reply.status(404).send({ error: 'Driver not found.' });
      }
      await client.query('COMMIT');
      return { ok: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/zones', { schema: zoneSchema }, async (request, reply) => {
    const { severity, south, west, north, east } = request.body as {
      severity: 'approaching' | 'imminent'; south: number; west: number; north: number; east: number;
    };
    if (south >= north || west >= east) return reply.status(400).send({ error: 'North must be above south and east must be east of west.' });
    const wkt = `POLYGON((${west} ${south}, ${east} ${south}, ${east} ${north}, ${west} ${north}, ${west} ${south}))`;
    const { rows } = await db.query(
      `INSERT INTO danger_zones (source, zone, severity, active)
       VALUES ('admin', ST_GeogFromText($1), $2, true)
       RETURNING id, source, severity, active, created_at, updated_at`,
      [wkt, severity],
    );
    zoneEvents.emit('zone:changed', { id: rows[0]!.id, severity, active: true });
    return reply.status(201).send(rows[0]);
  });

  app.post('/zones/polygon', {
    schema: {
      body: {
        type: 'object',
        required: ['severity', 'polygon'],
        properties: {
          severity: { type: 'string', enum: ['approaching', 'imminent'] },
          polygon: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'array',
              minItems: 4,
              items: {
                type: 'array',
                minItems: 2,
                maxItems: 2,
                items: { type: 'number' },
              },
            },
          },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { severity, polygon } = request.body as {
      severity: 'approaching' | 'imminent';
      polygon: number[][][];
    };
    const outerRing = polygon[0];
    if (!outerRing || outerRing.length < 4) {
      return reply.status(400).send({ error: 'A polygon zone needs at least three points and a closing point.' });
    }
    const hasInvalidCoordinate = polygon.some((ring) => ring.some(([lng, lat]) =>
      lng! < -180 || lng! > 180 || lat! < -90 || lat! > 90,
    ));
    if (hasInvalidCoordinate) {
      return reply.status(400).send({ error: 'Polygon coordinates must be valid longitude and latitude values.' });
    }
    const hasOpenRing = polygon.some((ring) => {
      const first = ring[0];
      const last = ring[ring.length - 1];
      return !first || !last || first[0] !== last[0] || first[1] !== last[1];
    });
    if (hasOpenRing) {
      return reply.status(400).send({ error: 'Every polygon ring must be closed by repeating its first point at the end.' });
    }

    const geoJson = JSON.stringify({ type: 'Polygon', coordinates: polygon });
    const { rows } = await db.query(
      `WITH submitted AS (
         SELECT ST_SetSRID(ST_GeomFromGeoJSON($1), 4326) AS geometry
       )
       INSERT INTO danger_zones (source, zone, severity, active)
       SELECT 'admin', geometry::geography, $2, true
       FROM submitted
       WHERE ST_IsValid(geometry) AND ST_Area(geometry::geography) > 0
       RETURNING id, source, severity, active,
                 ST_AsGeoJSON(zone::geometry) AS geometry,
                 ST_Y(ST_PointOnSurface(zone::geometry)) AS lat,
                 ST_X(ST_PointOnSurface(zone::geometry)) AS lng,
                 created_at, updated_at`,
      [geoJson, severity],
    );
    if (rows.length === 0) {
      return reply.status(400).send({ error: 'Draw a valid, non-self-intersecting zone with non-zero area.' });
    }
    zoneEvents.emit('zone:changed', { id: rows[0]!.id, severity, active: true });
    pushHeatmapUpdate().catch(() => null);
    return reply.status(201).send(rows[0]);
  });

  app.patch('/zones/:id', { schema: zoneUpdateSchema }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { severity, active } = request.body as { severity?: 'approaching' | 'imminent'; active?: boolean };
    const values: unknown[] = [];
    const changes: string[] = [];
    if (severity !== undefined) { values.push(severity); changes.push(`severity = $${values.length}`); }
    if (active !== undefined) { values.push(active); changes.push(`active = $${values.length}`); }
    values.push(id);
    const { rows } = await db.query(
      `UPDATE danger_zones SET ${changes.join(', ')}, updated_at = NOW()
       WHERE id = $${values.length}
       RETURNING id, source, severity, active, created_at, updated_at`,
      values,
    );
    if (rows.length === 0) return reply.status(404).send({ error: 'Zone not found.' });
    zoneEvents.emit('zone:changed', { id, severity: rows[0]!.severity, active: rows[0]!.active });
    return rows[0];
  });

  app.delete('/zones/:id', { schema: uuidParams }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { rows } = await db.query(
      'DELETE FROM danger_zones WHERE id = $1 RETURNING id, severity',
      [id],
    );
    if (rows.length === 0) return reply.status(404).send({ error: 'Zone not found.' });
    zoneEvents.emit('zone:changed', { id, severity: rows[0]!.severity, active: false });
    return { ok: true };
  });
}
