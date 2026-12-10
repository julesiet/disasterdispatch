# AGENTS.md

This file provides guidance to agents when working with code in this repository.

## Stack
- **Monorepo**: npm workspaces — `packages/api` (Fastify + Node.js + TypeScript ESM) and `packages/web` (React + Vite + TypeScript).
- **Database**: PostgreSQL + PostGIS via `postgis/postgis:16-3.4` Docker image, exposed on **port 5433** (not 5432).
- **No test framework** is configured — there are no unit or integration tests in this project.

## Commands

```bash
# Start DB (required before running API)
docker compose up -d

# Run both API and web concurrently (from repo root)
npm run dev

# Run individually (from repo root)
npm run dev --workspace=packages/api
npm run dev --workspace=packages/web

# Apply DB migrations (run from repo root)
npm run migrate

# Seed DB with test data
npm run seed

# Lint all packages (from repo root)
npm run lint
```

The API uses `node --watch --loader ts-node/esm` — no transpile step needed in dev.

## Critical Setup
- Copy `.env.example` to `.env` in the **repo root** (not in a package). Both `db.ts` and `app.ts` resolve `.env` via `npm_config_local_prefix` falling back to `cwd/../..` — the file must be at the monorepo root.
- DB port is **5433** on the host (mapped from container 5432).
- Run `npm run migrate` before first use; it installs the `postgis` extension automatically.

## Architecture Gotchas

### API (`packages/api`)
- All imports within the API must use **`.js` extensions** (e.g. `import { db } from '../db.js'`) — the package is `"type": "module"` with `module: "Node16"`. TypeScript source files are `.ts` but imports reference `.js`.
- The **`SmsService`** in `src/services/sms.ts` is an interface. Currently wired to `MockSmsService` (logs to console + DB). To use Twilio, implement the interface and swap it in `app.ts` — the single instantiation point.
- **SSE** uses `reply.raw` (the raw Node.js `ServerResponse`) — do not use Fastify's normal `reply.send()` for streaming endpoints. Register clients via `addSseClient()` from `sse-broadcaster.ts`.
- `pushHeatmapUpdate()` from `routes/heatmap.ts` must be called (fire-and-forget with `.catch(() => null)`) after any mutation that changes resident/zone/transport state to keep the live map current.
- Admin routes require `x-api-key` header matching `ADMIN_API_KEY` env var.
- **Priority**: `transport_requests.priority = 1` = imminent (higher), `2` = approaching (lower).

### Database
- Geospatial columns use **`GEOGRAPHY`** type (not `GEOMETRY`) — distances are in metres natively with `ST_DWithin` / `ST_Distance`.
- Insert coordinates as `ST_SetSRID(ST_MakePoint(lng, lat), 4326)` — **longitude first**, then latitude.
- Retrieve coordinates with `ST_X(location::geometry) AS lng` and `ST_Y(location::geometry) AS lat`.
- Migrations are plain SQL strings run sequentially — no migration tracking table, so they use `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` to be idempotent.

### Frontend (`packages/web`)
- Vite proxies `/api` and `/webhooks` to `http://127.0.0.1:3000` — never hardcode the backend URL in frontend code.
- **`ResidentViewContext`** persists to `window.sessionStorage` under key `disasterdispatch.residentView`. When in resident-view mode, the Admin Debug tab is hidden from the nav.
- Leaflet map tiles are styled grayscale via CSS filter; incident overlays deliberately retain color — do not apply the filter globally.

## Code Style
- **Single quotes**, semicolons, trailing commas, `printWidth: 100`, `tabWidth: 2` (enforced by Prettier).
- `@typescript-eslint/no-explicit-any` is a **warning**, not an error — avoid `any` but it won't block builds.
- Unused function parameters prefixed with `_` are allowed by ESLint.
- `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are enabled — array index access returns `T | undefined`; optional props cannot be set to `undefined` explicitly.
- Fastify route schemas are defined as `const` objects inline in the route file (not in a separate `schemas/` folder), cast with `as const`.
