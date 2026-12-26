# Tomato Dispatch Backend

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
│  • Per-actor Redis ZSET rate limiter (excl. /health, /docs, /eval, /webhook) │
│  • Orders / Auth / Eval / Locations / Dispatch / SSE Tracking / AI Support   │
└───────┬──────────────────────────┬──────────────────────────┬────────────────┘
        │                          │                          │
        ▼                          ▼                          ▼
┌───────────────────┐    ┌───────────────────────┐   ┌─────────────────────────┐
│   PostgreSQL 16   │    │       Redis 7         │   │   BullMQ Workers (x15)  │
│  (pg Pool max 20) │    │  • riders:geo (GEO)   │   │  • dispatch-order       │
│  • orders / users │    │  • riders:last_seen   │   │  • offer-timeout        │
│  • riders         │    │  • rider:meta:<id>    │   │                         │
│  • dispatch_offers│    │  • rider:orders:<id>  │   │   Background Loops      │
│  • order_events   │    │  • rider:history:buf  │   │  • outboxPoller (500ms) │
│  • outbox_events  │    │  • rl:<bucket>:<id>   │   │  • reconcile (10s)      │
│  • processed_wh   │    │  • PubSub order:*     │   │  • Lua sweeper (5s)     │
│  • loc_history    │    │    (1 shared sub)     │   │  • historyFlusher (10s) │
└───────────────────┘    └───────────────────────┘   └─────────────────────────┘
```

## Environment Variables (`src/config/env.ts`)

| Variable | Type / Values | Default | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `development \| production \| test` | `development` | Runtime environment |
| `PORT` | integer | `3000` | HTTP port |
| `DATABASE_URL` | string | **required** | Postgres connection URI |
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

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Postgres `SELECT 1` + Redis `PING` |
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

## Bonus Features

- **Per-User Sliding-Window Rate Limiting (`src/middleware/rateLimit.ts`):** Atomic Redis Lua ZSET (`rl:<bucket>:<actorId>`) keyed per authenticated actor (`rider_id ?? sub`). Limits per 60s: `location` 120, `orders` 600, `support` 30, `default_auth` 120. Excludes `/health`, `/api/metrics`, `/docs`, `/docs/*`, `/api/eval/*`, and `/api/payments/webhook`. Returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After`.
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

# 5. Run full integration test suite (requires Postgres & Redis)
npm test

# 6. Run 100 riders x 300 orders simulation against running server
npm run simulate
```

## Live Deployment Verification Results

TBD after live run
