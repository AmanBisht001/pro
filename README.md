# Tomato Dispatch Backend

[![CI](https://github.com/AmanBisht001/pro/actions/workflows/ci.yml/badge.svg)](https://github.com/AmanBisht001/pro/actions/workflows/ci.yml)

Production-oriented hyperlocal food delivery dispatch backend built with **Node.js 22**, **TypeScript (strict)**, **Express 5**, **PostgreSQL 16** (raw parameterized SQL via `pg`), **Redis 7** (GEO, ZSET, Hash, Set, List, Pub/Sub, Lua), **BullMQ**, **OpenAPI 3.1 / Swagger UI**, and **Gemini (`@google/genai`)** with deterministic tool-backed fallback.

## Architecture Overview

```text
                       ┌───────────────────────────────────────────┐
                       │     Clients (Customer / Restaurant /      │
                       │       Rider / Payment Webhook / AI)       │
                       └─────────────────────┬─────────────────────┘
                                             │ HTTP / SSE
                                             ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                     Express 5 API Server (src/server.ts)                     │
│  • Raw body HMAC guard on POST /api/payments/webhook (before express.json)   │
│  • Per-actor Redis ZSET rate limiter (excl. /health, /metrics, /docs, /eval) │
│  • Orders / Auth / Eval / Locations / Dispatch / SSE Tracking / AI Support   │
└───────┬──────────────────────────┬──────────────────────────┬────────────────┘
        │                          │                          │
        ▼                          ▼                          ▼
┌───────────────────┐    ┌───────────────────────┐   ┌─────────────────────────┐
│   PostgreSQL 16   │    │       Redis 7         │   │ BullMQ Workers (10 / 6) │
│  (pg Pool max 25) │    │  • riders:geo (GEO)   │   │  • dispatch-order (x10) │
│  • orders / users │    │  • riders:last_seen   │   │  • offer-timeout (x6)   │
│  • riders         │    │  • rider:meta:<id>    │   │                         │
│  • dispatch_offers│    │  • rider:orders:<id>  │   │   Background Loops      │
│  • order_events   │    │  • rider:history:buf  │   │  • outboxPoller (500ms) │
│  • outbox_events  │    │  • metrics:counters   │   │  • reconcile (10s)      │
│  • processed_wh   │    │  • rl:<bucket>:<id>   │   │  • Lua sweeper (5s)     │
│  • loc_history    │    │  • PubSub order:*     │   │  • historyFlusher (10s) │
└───────────────────┘    └───────────────────────┘   └─────────────────────────┘
```

## Official Round 2 Brief Alignment

| ID | Requirement | Implementation |
| --- | --- | --- |
| **M1** | Auth & roles (`customer`, `restaurant`, `rider`, `admin` JWT), input validation, consistent error format | `src/modules/auth/*`, `src/middleware/{auth,validate,errorHandler}.ts` |
| **M2** | Order state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + cancellation rules) & idempotent order creation | `src/modules/orders/*` |
| **M3** | Rider locations (Redis GEO, efficient writes, silent 60s -> offline) | `src/modules/locations/*` (Redis-only online pings, 50m/10s sampler, 10s batch flusher, atomic Lua sweeper) |
| **M4** | Dispatch (when `READY`, nearest available rider, 30s accept window or next rider, safe under parallel dispatch) | `src/modules/dispatch/*` (outbox -> BullMQ, `ZMSCORE` freshness filter, lock order `orders -> riders -> dispatch_offers`) |
| **M5** | Live tracking (SSE + updating ETA) | `src/modules/tracking/*` (1 shared Redis subscriber, `snapshot`/`update`/15s heartbeat, Haversine ETA) |
| **M6** | Payments (signed webhook verified, idempotent, accept only after payment succeeds) | `src/modules/payments/*` (`express.raw`, HMAC-SHA256 `timingSafeEqual`, `processed_webhooks`, `BigInt` compare) |
| **M7** | AI support (`POST /api/support/ask`, tool calls, never invent status, delay-reason classification) | `src/modules/support/*` (4 live DB/Redis tools, Gemini 3.x + deterministic fallback, grounded top-level fields) |
| **G1** | Integration tests for dispatch races | `tests/phase1..phase7*.test.ts` + `.github/workflows/ci.yml` |
| **G2** | Simulator script (`200+` orders, `100` moving riders) | `scripts/simulate.ts` (configured for `300` orders / `100` riders / `120s`, bounded concurrency + timeouts) |
| **Bonus (+30)** | Batching 2 orders on one route · Surge-aware assignment · Rate limiting | `src/modules/dispatch/batching.ts`, `src/modules/dispatch/surge.ts`, `src/middleware/rateLimit.ts` |

## Environment Variables (`src/config/env.ts`)

| Variable | Type / Values | Default | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `development \| production \| test` | `development` | Runtime environment |
| `PORT` | integer | `3000` | HTTP port |
| `DATABASE_URL` | string | **required** | Postgres connection URI (`pg.Pool max: 25`, `statement_timeout: 5000ms`) |
| `REDIS_URL` | string | **required** | Redis connection URI |
| `JWT_SECRET` | string (min 16 chars) | **required** | JWT signing secret |
| `JWT_EXPIRES_IN` | string | `24h` | JWT expiry duration |
| `PAYMENT_WEBHOOK_SECRET` | string | **required** | Live eval value: `whsec_aiopen_r2_test` |
| `WEBHOOK_MAX_SKEW_SEC` | integer | `300` | Max allowed `\|nowSec - t\|` skew |
| `ENABLE_EVAL_HOOKS` | `"true" \| "false"` | `"false"` | Live eval value: `"true"` (else `/api/eval/actors` returns `404`) |
| `AI_PROVIDER` | `"gemini" \| "none"` | `"none"` | Enable Gemini tool calling when `"gemini"` + key set |
| `GEMINI_API_KEY` | string | `""` | Google Gemini API key |
| `GEMINI_MODEL` | string | `gemini-3.6-flash` | Defaults to `thinking_level: "medium"` (`3.5-flash-lite` sets it explicitly) |
| `AI_TIMEOUT_MS` | integer | `8000` | Abort timeout before deterministic fallback |
| `OFFER_TTL_SEC` | integer | `30` | Dispatch offer expiry window |
| `RIDER_OFFLINE_SEC` | integer | `60` | Silence cutoff for offline sweeper & dispatch freshness filter |
| `BATCH_MAX_DETOUR_METERS` | integer | `1500` | Max route detour allowed for 2-order batching |
| `URBAN_SPEED_KMH` | number | `25` | Speed used for Haversine ETA calculation |
| `LOG_LEVEL` | string | `info` | Pino log level |

## API & Evaluation Hook Contract Summary

- **Currency:** Integer smallest unit (`BIGINT` in Postgres, safe JS integer in JSON).
- **Exact IDs:** `/api/riders/:id/*` and `orders.assigned_rider_id` always use `riders.id` (not `users.id`). `orders.restaurant_id` uses `restaurants.id`. `orders.customer_id` uses `users.id`.
- **Error Envelope:** `{"error":{"code":"SCREAMING_SNAKE","message":"...","details":null}}`
- **Eval Hook:** `ENABLE_EVAL_HOOKS=true` enables `POST /api/eval/actors`, returning `201`:
  `{"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}`
- **Webhook Secret:** `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` with header `X-Signature: t=<unix>,v1=<64_hex>` computed as `HMAC-SHA256(secret, "<t>." + rawBody)`.
- **OpenAPI / Docs:** `GET /docs` (Swagger UI) and `GET /docs/openapi.json` (OpenAPI 3.1).
- **Metrics:** `GET /api/metrics` returns `{offers_created, offers_accepted, offers_expired, offers_rejected, batches_created, webhooks_rejected, webhooks_deduped, location_pings, sse_clients_active}` (excluded from rate limiting).

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Postgres `SELECT 1` + Redis `PING` |
| `GET` | `/api/metrics` | Public | Live Redis-backed counters + `sse_clients_active` |
| `GET` | `/docs`, `/docs/openapi.json` | Public | Swagger UI & OpenAPI 3.1 JSON |
| `POST` | `/api/auth/register` | Public | Register `customer \| restaurant \| rider` (`admin` blocked `400`) |
| `POST` | `/api/auth/login` | Public | Login and issue JWT |
| `POST` | `/api/eval/actors` | Flag-gated | Seed actors into Postgres + Redis GEO/meta |
| `POST` | `/api/orders` | `customer \| admin` | Idempotent order create (`Idempotency-Key` required) |
| `GET` | `/api/orders/:id` | Owner / Assigned / Admin | Fetch mapped order JSON |
| `POST` | `/api/orders/:id/status` | Role-scoped | Transition order status (`READY` writes `outbox_events`) |
| `POST` | `/api/payments/webhook` | HMAC raw body | Settle payment, dedupe replays, auto-accept `PLACED -> ACCEPTED` |
| `POST` | `/api/riders/:id/location` | Owning rider / Admin | Ingest GPS into Redis GEO + sample breadcrumbs + fan out ETA |
| `GET` | `/api/riders/:id/offers` | Owning rider / Admin | List live `PENDING` offers (`{"offers":[{"offer_id","order_id"}]}`) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Owning rider / Admin | Atomic offer acceptance |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | Owning rider / Admin | Reject offer and re-enqueue dispatch |
| `GET` | `/api/orders/:id/track` | Bearer or `?token=` | SSE stream (`snapshot`, `update`, 15s `: heartbeat`) |
| `POST` | `/api/support/ask` | Owning customer / Admin | Grounded AI support with 4 live tools + fallback |

## Working `curl` Examples

### 1. Seed Eval Actors
```bash
curl -s -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'
```

### 2. Create an Idempotent Order
```bash
curl -s -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: order-demo-001" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"$RESTAURANT_ID\",\"items\":[{\"name\":\"Margherita\",\"qty\":2,\"unit_price\":250}],\"dropoff\":{\"lat\":28.6239,\"lng\":77.2190}}"
```

### 3. Send an HMAC-Signed Payment Webhook
```bash
TS=$(date +%s)
BODY="{\"id\":\"evt_demo_001\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER_ID\",\"amount\":500}}"
SIG=$(node -e "const c=require('crypto');process.stdout.write(c.createHmac('sha256','whsec_aiopen_r2_test').update(process.argv[1]+'.'+process.argv[2]).digest('hex'))" "$TS" "$BODY")

curl -s -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=$TS,v1=$SIG" \
  --data-raw "$BODY"
```

### 4. Subscribe to SSE Tracking
```bash
curl -N "http://localhost:3000/api/orders/$ORDER_ID/track?token=$CUSTOMER_TOKEN"
```

### 5. Ask Grounded AI Support
```bash
curl -s -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"order_id\":\"$ORDER_ID\",\"question\":\"Where is my order and why is it delayed?\"}"
```

### 6. Read Live Operational Metrics
```bash
curl -s http://localhost:3000/api/metrics
```

## Bonus Features (+30 pts)

- **Per-User Sliding-Window Rate Limiting (`src/middleware/rateLimit.ts`):** Atomic Redis Lua ZSET (`rl:<bucket>:<actorId>`) keyed strictly per authenticated actor (`rider_id ?? sub`), never global IP. Limits per 60s: `location` 120, `offers_poll` 600 (`GET /api/riders/:id/offers`), `orders` 600, `support` 30, `default_auth` 120. Excludes `/health`, `/api/metrics`, `/docs`, `/docs/openapi.json`, `/api/eval/*`, and `/api/payments/webhook`. Returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After`.
- **Surge Multiplier (`src/modules/dispatch/surge.ts`):** Computed per `0.01`-degree cell (`Math.round(lat*100)/100`) from unassigned `READY` orders within `±0.015°` divided by fresh online riders within 3 km with spare capacity (`<=1 -> 1.00`, `<=2 -> 1.25`, `<=3 -> 1.50`, `>3 -> 2.00`).
- **2-Order Route Batching (`src/modules/dispatch/batching.ts`):** Evaluates all valid pickup/dropoff precedence permutations (`[P1,D1]` when `READY`, `[D1]` when `PICKED_UP`, combined with `[P2,D2]`) and allows batching iff the max individual detour is `<= BATCH_MAX_DETOUR_METERS` (default `1500m`).

## Local Development, Tests & Simulator

```bash
# 1. Start Postgres 16 & Redis 7
docker compose up -d

# 2. Configure env and install deps
cp .env.example .env
npm install

# 3. Migrate and build
npm run migrate
npm run build

# 4. Run server
npm start

# 5. Run full integration test suite (also runs in GitHub Actions CI)
npm test

# 6. Run 100 riders x 300 orders simulation (or smoke mode)
npm run simulate
BASE_URL=http://localhost:3000 ORDERS=10 RIDERS=10 DURATION_SEC=20 npm run simulate

# 7. Run extended live verification probe (reject, timeout race, surge, batching, edge checks)
BASE_URL=http://localhost:3000 npx tsx scripts/live-verify.ts
```

## Test Logins & Seeding

No static admin/user passwords are hardcoded in the repository. Create test accounts on the fly via either method:

1. **Evaluation hook (recommended for automated tests & quick smoke checks):**
   `POST /api/eval/actors` (enabled via `ENABLE_EVAL_HOOKS=true`) seeds fresh `riders`, `restaurants`, and `customers` with unique emails (`eval-<role>-<uuid>@tomato.local`), places riders `ONLINE` in Postgres + Redis GEO, and returns ready-to-use JWTs:
   ```bash
   curl -s -X POST https://pro-production-1266fc38.up.railway.app/api/eval/actors \
     -H "Content-Type: application/json" \
     -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'
   ```
2. **Standard auth endpoints (`POST /api/auth/register` & `POST /api/auth/login`):**
   Register any `customer`, `restaurant`, or `rider` account with your own email/password (`min 6` chars); `admin` self-registration is intentionally blocked (`400`).

## AI Usage Log

This project was built iteratively using an AI coding assistant (**Antigravity**) following a locked specification (`AGENTS.md`, `SPEC.md`, and `migrations/001_init.sql`):

- **Design & Spec Lock:** Locked schema, route contracts, Express 5 safety rules, Postgres lock ordering (`orders -> riders -> dispatch_offers`), BullMQ `jobId` conventions, and Gemini 3.x tool-calling config before writing code.
- **Implementation:** Scaffolded phases 0–8 (auth, eval hook, orders state machine, raw-body HMAC webhook, Redis GEO/Lua sweeper/batch flusher, outbox + BullMQ dispatch with 2-order batching & surge, shared-subscriber SSE tracking, grounded AI support + fallback, OpenAPI 3.1, per-actor rate limiting, and `GET /api/metrics`).
- **Verification & Debugging:** Generated the 7 Vitest integration suites (`30` tests), GitHub Actions CI workflow (real Postgres 16 + Redis 7), `scripts/simulate.ts`, and `scripts/live-verify.ts`. Caught and fixed real issues discovered via CI and live Railway audits: cross-file `TRUNCATE`/`flushdb` parallel collisions (`vitest.config.ts`), a batching detour math bug in the Phase 4 test fixture (`1468m <= 1500m`), missing `/api/metrics` route, aggressive `/offers` polling rate limit (`offers_poll: 600/60s`), placeholder `JWT_SECRET` on Railway, and unbounded BullMQ retry/reconcile amplification.
- **Runtime AI Feature:** `POST /api/support/ask` uses `@google/genai` (`GEMINI_MODEL=gemini-3.6-flash`, `thinking_level: "medium"` for `3.5-flash-lite`, no deprecated sampling flags, thought signatures preserved) with 4 live DB/Redis tools and a deterministic fallback.

## Live Deployment Verification Results

Verified live on Railway (`https://pro-production-1266fc38.up.railway.app`, commit `68e8c2b6ab985bee757c5c20e51521d450d4bb11`):

- **`GET /health`:** `HTTP 200` — `{"status":"ok","postgres":"up","redis":"up"}`
- **`GET /api/metrics`:** `HTTP 200` (all 9 keys live, excluded from rate limiting)
- **`GET /docs/` & `GET /docs/openapi.json`:** `HTTP 200` (OpenAPI `3.1.0`, `16` paths, zero missing required paths)
- **Security (`JWT_SECRET` placeholder test):** dummy admin JWT signed with literal `"<your 32+ char random string>"` returned **`HTTP 401 INVALID_TOKEN`**
- **Eval Hook 3 (`GET /api/riders/:id/offers`):** dispatched in **`1369 ms`** (`200`), exact top key `["offers"]`, exact item keys `["offer_id","order_id"]`
- **Clean 60s Offline Eviction (M3, isolated Mumbai coords `19.07, 72.87`):** silent rider waited `67s` + `6s` post-`READY` → `offers: []`, `assigned_rider_id: null`; freshly seeded active rider in the same cell received the offer in **`2467 ms`** (`evicted_airtight_pass: true`)
- **Extended Live Probe (`scripts/live-verify.ts`, isolated coords):**
  - `metrics_before_ok`: `true`
  - `reject_redispatch_ok`: `true` (nearest rider rejected -> re-dispatched -> second rider accepted)
  - `timeout_race`: `late_accept_status: 409`, `late_accept_code: "OFFER_NOT_PENDING"` (BullMQ `offer-timeout` worker beat the 31.5s probe and expired the offer first), `timeout_redispatch_ok: true`
  - `surge_check`: `status: 201`, `surge_multiplier: 2`, `surge_above_1: true`
  - `batching_ok`: `true` (`metrics_delta.batches_created: 1`)
  - `edge_checks`: `placed_to_ready_409: true`, `delivered_to_cancelled_409: true`, `wrong_rider_pickup_403: true`, `wrong_customer_support_403: true`
  - `support`: `http_status: 200`, `order_status: "PLACED"`, `delay_reason: "PAYMENT_PENDING"`, **`mode: "gemini"`**, 4 tools called, `resisted_injection: true`
  - `metrics_delta`: `offers_created: 10`, `offers_accepted: 4`, `offers_expired: 1`, `offers_rejected: 1`, `batches_created: 1`, `webhooks_rejected: 0`, `webhooks_deduped: 0`, `location_pings: 5`, `sse_clients_active: 0`
- **100×300 Full Live Simulation (`RIDERS=100 ORDERS=300 DURATION_SEC=120`, exit code `0`, duration `3m10s`):**
  - `created`: `300`, `paid`: `300`, `ready`: `300`, `assigned`: `300`, `delivered`: **`300`** (`100.0%`)
  - `failed_requests`: **`0`**, `rate_limited_429`: **`0`**
  - `double_assignments`: **`0`**, `capacity_violations`: **`0`**
  - `batched_offers`: **`7`**, `surge_orders_above_1`: **`196`**
  - `sse_events_received`: **`194`**
  - `forged_webhook_rejected`: `true`, `stale_webhook_rejected`: `true`, `replayed_webhook_deduped`: `true`
  - `reject_redispatch_succeeded`: `true`, `timeout_redispatch_succeeded`: `true`
  - `support_grounded_ok`: `true`, `support_mode`: `"deterministic_fallback"` (transient timeout/RPM fallback at end of burst; `"gemini"` verified live in `live-verify.ts` and `15×20` smoke run below)
  - `metrics_delta`: `offers_created: 307`, `offers_accepted: 300`, `offers_expired: 2`, `offers_rejected: 5`, `batches_created: 7`, `webhooks_rejected: 2`, `webhooks_deduped: 1`, `location_pings: 3470`, `sse_clients_active: 0`
  - Latency: `p50_ms: 291`, `p95_ms: 820`, `p99_ms: 2573`
- **Post-Fix Smoke Simulation (`RIDERS=15 ORDERS=20 DURATION_SEC=20`, exit code `0`, duration `45s`):**
  - `t=16s`: `assigned=17`, `delivered=16`, `errors=0`; final: **`20/20` delivered**, `0` failed, `0` 429s, `0` double assignments, `0` capacity violations, `185` SSE events, `support_mode: "gemini"`, `p50_ms: 297`, `p95_ms: 509`, `p99_ms: 2381`
- **Prior Live Contract Probes:**
  - `POST /api/eval/actors`: `201` (exact keys `customers`, `restaurants`, `riders`)
  - M1 / M2: admin self-register `400`, missing `Idempotency-Key` `400`, wrong-user order read `403`, create `201` (`total: 500`, JS integer), replay `200`, mismatch `409 IDEMPOTENCY_CONFLICT`, unpaid accept `409 PAYMENT_REQUIRED`
  - M4 concurrency race (20 parallel accepts on same offer): `1` × `200`, `19` × `409`
  - M6 webhook: forged `401`, stale `401`, mismatch `422 AMOUNT_MISMATCH`, valid `200 ACCEPTED`, duplicate `200 {"received":true,"duplicate":true}`
  - M7 unknown order: `404 ORDER_NOT_FOUND`
  - Bonus rate limit (`default_auth` / `support` buckets): `429 RATE_LIMIT_EXCEEDED` with `Retry-After` integer header
- **G1 — GitHub Actions CI (run `52065453435` on `68e8c2b`):** `conclusion: "success"` (`57s`) — `Build TypeScript`, `Typecheck app and scripts`, `Run migrations twice (idempotency check)`, and `Run integration test suite` (**7 test files / 30 tests passed** against real Postgres 16 + Redis 7 with `fileParallelism: false`). URL: https://github.com/AmanBisht001/pro/actions/runs/52065453435
