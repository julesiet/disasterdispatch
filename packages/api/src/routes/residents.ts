import type { FastifyInstance } from 'fastify';
import { db } from '../db.js';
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
