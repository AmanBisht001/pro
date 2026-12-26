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

## Live Deployment Verification Results

Previously verified on Railway (`https://pro-production-1266fc38.up.railway.app`, prior to the metrics/`offers_poll`/simulator patch):

- **`GET /health`:** `HTTP 200` — `{"status":"ok","postgres":"up","redis":"up"}`
- **`GET /docs/` & `GET /docs/openapi.json`:** `HTTP 200`
- **`POST /api/eval/actors`:** `HTTP 201` (exact keys `customers`, `restaurants`, `riders`)
- **M1 / M2 (Auth, RBAC & Idempotency):** admin self-register `400`, wrong-user order read `403`, create `201` (`total: 500`, JS integer), replay `200` (same ID), hash mismatch `409 IDEMPOTENCY_CONFLICT`, unpaid accept `409 PAYMENT_REQUIRED`
- **M4 (Concurrency Race, 20 parallel accepts on same offer):** `1` × `200`, `19` × `409` (0 double assignments)
- **M5 (SSE Tracking):** `7` live events (`1` `snapshot` + `6` `update`s)
- **M6 (Payment Webhook):** forged `401 INVALID_WEBHOOK_SIGNATURE`, stale `401 STALE_WEBHOOK_TIMESTAMP`, amount mismatch `422 AMOUNT_MISMATCH`, valid `200 ACCEPTED`, duplicate replay `200 {"received":true,"duplicate":true}`
- **M7 (AI Support):** `HTTP 200`, `status: "PLACED"`, `delay_reason: "PAYMENT_PENDING"`, `eta_seconds: 510`, 4 tools called, `mode: "deterministic_fallback"`, prompt injection resisted; unknown order `404 ORDER_NOT_FOUND`
- **Bonus Rate Limiting (`support` bucket):** `HTTP 429 RATE_LIMIT_EXCEEDED`, `Retry-After: 38`
- **Pending post-deploy re-run:** `GET /api/metrics`, `scripts/live-verify.ts`, `100×300` `npm run simulate`, and GitHub Actions CI run (`TBD after push/redeploy`)
