# Kian API

The agent core. Auth, tasks, overlay configuration, and the event log that every Kian client writes to.

Part of [Kian](https://github.com/ayan-mn18) — an agent that automates the small things you shouldn't have to think about. Wallpaper automation is the first capability.

- **Runtime** — Node 20+, Express 5, TypeScript (ESM)
- **Database** — Supabase (Postgres), accessed with `@supabase/supabase-js`
- **Auth** — our own JWT layer (access + rotating refresh tokens), not Supabase Auth
- **Logging** — `pino` for the console stream, an `event_logs` table for the durable trail

---

## Quick start

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in `.env`, then create the schema by pasting [`supabase/schema.sql`](supabase/schema.sql) into the Supabase SQL Editor.

```bash
npm run dev
```

The server comes up on `http://localhost:4000`.

### Generating a JWT secret

```bash
openssl rand -base64 48
```

---

## Environment

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `PORT` | no | `4000` | |
| `NODE_ENV` | no | `development` | `development` \| `test` \| `production` |
| `LOG_LEVEL` | no | `info` | pino level |
| `CORS_ORIGINS` | no | `http://localhost:3000` | comma-separated |
| `JWT_SECRET` | **yes** | — | min 32 chars |
| `JWT_ACCESS_TTL` | no | `15m` | |
| `JWT_REFRESH_TTL` | no | `30d` | |
| `SUPABASE_URL` | **yes** | — | Project Settings → API |
| `SUPABASE_SERVICE_ROLE_KEY` | **yes** | — | server-side only, bypasses RLS |

The process refuses to start if anything required is missing or malformed — see [`src/config/env.ts`](src/config/env.ts).

---

## API

Base URL `/`. All authenticated routes take `Authorization: Bearer <accessToken>`.

### Health

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health/live` | — | Liveness. Never touches the DB. |
| `GET` | `/health` | — | Readiness. Pings Supabase; `503` when unreachable. |

### Auth — `/v1/auth`

| Method | Path | Auth | Body |
| --- | --- | --- | --- |
| `POST` | `/register` | — | `{ email, password, displayName? }` |
| `POST` | `/login` | — | `{ email, password }` |
| `POST` | `/refresh` | — | `{ refreshToken }` |
| `POST` | `/logout` | — | `{ refreshToken }` |
| `GET` | `/me` | ✅ | — |

Register and login return `{ user, accessToken, refreshToken, expiresIn }`.

Refresh tokens are opaque 48-byte random strings, stored only as SHA-256 hashes, and **rotated on every use** — presenting one revokes it and issues a fresh pair. Passwords are bcrypt at cost 12, and login compares against a dummy hash when the email is unknown so a bad email and a bad password take the same time.

### Tasks — `/v1/tasks` (all authenticated)

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/` | List, ordered as the overlay renders them. `?completed=true\|false`, `?limit=` |
| `POST` | `/` | `{ title, notes?, dueDate?, position? }` — appends to the end by default |
| `PATCH` | `/:id` | Any of `title`, `notes`, `completed`, `dueDate`, `position` |
| `DELETE` | `/:id` | |
| `PUT` | `/reorder` | `{ ids: [...] }` in display order |

`GET /` also returns `progress: { completed, total }` — the `3/7` the overlay draws.

### Overlay — `/v1/overlay` (all authenticated)

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/themes` | Available themes and positions |
| `GET` | `/settings` | Current overlay config |
| `PATCH` | `/settings` | `theme`, `position`, `showProgress`, `showDate`, `showQuote`, `maxTasks` |
| `GET` | `/manifest` | Everything needed to render, in one round trip |

`GET /manifest` is what the macOS agent and the iOS Shortcut poll. It returns settings, the visible task slice, progress, and a `revision` — a short content hash. If `revision` is unchanged since the last render, the client skips re-compositing entirely.

Themes: `minimal`, `apple-glass`, `sticky-notes`, `terminal`, `notion`, `retro-pixel`, `dark`, `light`.

### Logs — `/v1/logs` (all authenticated)

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/` | Ingest a client event — `{ event, level?, source?, message?, context? }` |
| `GET` | `/` | The caller's own trail, newest first. Filter by `level`, `event`, `source`, `since`; paginate with `limit`/`offset` |
| `GET` | `/summary` | Counts by level and event over the last `?days=` (default 7) |

`source` is one of `api`, `web`, `macos`, `ios`, `shortcuts` — so a wallpaper refresh that failed on the Mac is visible server-side without shipping logs off the device.

Every request also gets an `x-request-id` (echoed on the response, honoured if you send your own), and it's stamped onto both the pino line and any `event_logs` row written during that request.

---

## Error format

Every error comes back in the same envelope:

```json
{
  "error": {
    "code": "validation_error",
    "message": "Request validation failed",
    "details": [{ "path": "email", "message": "Invalid email" }]
  },
  "requestId": "1e141d84-d579-4c62-9c2a-26f8cc5f616d"
}
```

Codes: `bad_request`, `validation_error`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `internal_error`. Unrecognised throws become a `500` with the stack logged server-side and nothing leaked to the client.

---

## Layout

```
src/
  config/env.ts            validated environment (fails fast)
  lib/
    supabase.ts            service-role client
    logger.ts              pino, with auth headers redacted
    errors.ts              ApiError
  middleware/
    auth.ts                Bearer verification → req.user
    requestLogger.ts       pino-http + x-request-id
    validate.ts            zod body/query guards
    errorHandler.ts        error envelope + 404
  services/
    auth.service.ts        register / login / refresh / logout
    log.service.ts         event_logs read + write
  routes/
    index.ts               health + version mounting
    auth.routes.ts
    tasks.routes.ts
    overlay.routes.ts
    logs.routes.ts
  app.ts                   middleware wiring
  index.ts                 listen + graceful shutdown
supabase/schema.sql        tables, indexes, triggers
```

---

## Scripts

| Command | Does |
| --- | --- |
| `npm run dev` | tsx watch |
| `npm run build` | compile to `dist/` |
| `npm start` | run the build |
| `npm run typecheck` | `tsc --noEmit` |

---

## Notes on the Supabase setup

Kian uses Supabase as a **Postgres host only** — not for auth. The API connects with the service-role key, which bypasses RLS entirely, so every query is scoped to the authenticated `user_id` in the route handler. That key must never reach a browser or a shipped client binary.

If you later want clients talking to Supabase directly, that's the point to add RLS policies and move to Supabase Auth — but the current split keeps all authorization in one reviewable place.

---

## Roadmap

- [ ] Server-side overlay rendering (Sharp) — `GET /v1/overlay/render.png`
- [ ] WebSocket / SSE push so macOS refreshes on task change instead of polling
- [ ] Device registration + APNs for the iOS client
- [ ] Rate limiting on auth routes
- [ ] Integration sync: Reminders, Todoist, Notion, Google Tasks
