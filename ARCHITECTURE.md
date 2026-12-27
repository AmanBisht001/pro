# ARCHITECTURE.md — Tomato Dispatch Backend

System architecture, data model, concurrency design, and engineering trade-offs for the Tomato Dispatch Backend.

---

## 1. High-Level System Architecture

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
│  • Auth / Eval / Orders / Payments / Locations / Dispatch / SSE / AI Support │
└───────┬──────────────────────────┬──────────────────────────┬────────────────┘
        │                          │                          │
        ▼                          ▼                          ▼
┌───────────────────┐    ┌───────────────────────┐   ┌─────────────────────────┐
│   PostgreSQL 16   │    │       Redis 7         │   │ BullMQ Workers (10 / 6) │
│  (pg Pool max 25) │    │  • riders:geo (GEO)   │   │  • dispatch-order (x10) │
│  • users          │    │  • riders:last_seen   │   │  • offer-timeout (x6)   │
│  • restaurants    │    │  • rider:meta:<id>    │   │                         │
│  • riders         │    │  • rider:orders:<id>  │   │   Background Loops      │
│  • orders         │    │  • rider:history:buf  │   │  • outboxPoller (500ms) │
│  • order_events   │    │  • metrics:counters   │   │  • reconcile (10s)      │
│  • dispatch_offers│    │  • rl:<bucket>:<id>   │   │  • Lua sweeper (5s)     │
│  • processed_wh   │    │  • PubSub order:*     │   │  • historyFlusher (10s) │
│  • outbox_events  │    │    (1 shared sub)     │   │                         │
│  • loc_history    │    │                       │   │                         │
└───────────────────┘    └───────────────────────┘   └─────────────────────────┘
```

### Order Lifecycle & Async Dispatch Flow

```mermaid
flowchart LR
  C["Customer"] -->|"POST /api/orders (Idempotency-Key)"| O["orders (PLACED)"]
  W["Payment Webhook"] -->|"HMAC + processed_webhooks"| A["orders (ACCEPTED, PAID)"]
  R["Restaurant"] -->|"POST /status READY"| OB["outbox_events (ORDER_READY)"]
  OB -->|"outboxPoller (500ms)"| Q["BullMQ: dispatch-order"]
  Q -->|"GEOSEARCH + ZMSCORE + lock order"| OF["dispatch_offers (PENDING, 30s)"]
  OF -->|"delayed 30s"| TQ["BullMQ: offer-timeout"]
  OF -->|"POST /accept (atomic UPDATEs)"| RD["Rider assigned (SADD + SSE)"]
  RD -->|"PICKED_UP -> DELIVERED"| D["Order DELIVERED (active_orders - 1)"]
```

---

## 2. Data Model (`migrations/001_init.sql`)

All money values are stored as integer smallest units (`BIGINT`, serialized as safe JS integers in JSON). All IDs are UUIDs except append-only event/history IDs (`BIGSERIAL`).

```mermaid
erDiagram
  users ||--o{ restaurants : "owns (owner_user_id)"
  users ||--o| riders : "profile (user_id)"
  users ||--o{ orders : "places (customer_id)"
  restaurants ||--o{ orders : "fulfills (restaurant_id)"
  riders ||--o{ orders : "assigned (assigned_rider_id)"
  orders ||--o{ order_events : "audit log"
  orders ||--o{ dispatch_offers : "offers"
  riders ||--o{ dispatch_offers : "receives"
  orders ||--o{ processed_webhooks : "settled by"
  riders ||--o{ rider_location_history : "breadcrumbs"
```

### PostgreSQL Tables & Key Constraints

| Table | Primary Key | Key Columns & Constraints | Purpose |
| --- | --- | --- | --- |
| `users` | `id UUID` | `email UNIQUE`, `password_hash`, `role IN ('customer','restaurant','rider','admin')`, `name` | Identity & RBAC |
| `restaurants` | `id UUID` | `owner_user_id FK->users`, `lat`, `lng`, `default_prep_sec > 0` | Pickup coordinates & defaults |
| `riders` | `id UUID` | `user_id UNIQUE FK->users`, `capacity >= 1`, `active_orders CHECK (0 <= active_orders <= capacity)`, `status IN ('ONLINE','OFFLINE')` | Rider capacity & availability |
| `orders` | `id UUID` | `customer_id`, `restaurant_id`, `assigned_rider_id`, `status`, `payment_status`, `total BIGINT >= 0`, `surge_multiplier NUMERIC(4,2)`, `UNIQUE (customer_id, idempotency_key)`, `offer_timeout_count` | Order state & timestamps |
| `order_events` | `id BIGSERIAL` | `order_id FK->orders`, `event_type`, `actor_id`, `actor_role`, `from_status`, `to_status`, `metadata JSONB` | Append-only audit & AI evidence log |
| `dispatch_offers` | `id UUID` | `order_id FK->orders`, `rider_id FK->riders`, `status`, `distance_meters`, `is_batched`, `detour_meters`, `expires_at` | Offer lifecycle & batch metadata |
| `processed_webhooks` | `event_id TEXT` | `order_id FK->orders`, `event_type`, `payload_hash`, `processed_at` | Exactly-once webhook deduplication |
| `outbox_events` | `id BIGSERIAL` | `event_type`, `aggregate_id UUID`, `payload JSONB`, `published_at`, `attempts` | Transactional outbox for dispatch |
| `rider_location_history` | `id BIGSERIAL` | `rider_id FK->riders`, `lat`, `lng`, `recorded_at` | Sampled GPS breadcrumb archive |

### Critical Indexes
- `idx_orders_ready_unassigned` — partial index on `orders (ready_at ASC) WHERE status = 'READY' AND assigned_rider_id IS NULL` for reconciliation and surge demand counting.
- `uniq_pending_offer_per_order` — partial unique index on `dispatch_offers (order_id) WHERE status = 'PENDING'` preventing duplicate live offers per order.
- `idx_offers_rider_pending` — partial index on `dispatch_offers (rider_id, expires_at) WHERE status = 'PENDING'` for fast `/offers` polling.
- `idx_outbox_unpublished` — partial index on `outbox_events (id ASC) WHERE published_at IS NULL` for `FOR UPDATE SKIP LOCKED` polling.

### Redis Keyspace & Queues

| Key / Channel / Queue | Type | Contents |
| --- | --- | --- |
| `riders:geo` | GEO | Online rider coordinates (`GEOADD riders:geo lng lat riderId`) |
| `riders:last_seen` | ZSET | Member `riderId`, score = server Unix ms |
| `rider:meta:<riderId>` | Hash | `lat, lng, updated_at_ms, status, capacity, active_orders, heading, speed` |
| `rider:orders:<riderId>` | Set | Active assigned `orderId`s in `READY`/`PICKED_UP` (rebuilt on startup) |
| `rider:history:buffer` | List | Buffered breadcrumb JSON entries flushed in batches of `<= 500` |
| `rider:history:last:<riderId>` | Hash | Last sampled `lat, lng, recorded_at_ms` (50m / 10s sampling gate) |
| `rl:<bucket>:<actorId>` | ZSET | Atomic Lua sliding-window rate-limit log per authenticated actor |
| `metrics:counters` | Hash | `HINCRBY` counters served at `GET /api/metrics` |
| `order:<orderId>:events` | Pub/Sub | Single shared `psubscribe('order:*:events')` fan-out for SSE clients |
| `dispatch-order`, `offer-timeout` | BullMQ | Async dispatch (concurrency `10`) & expiry (concurrency `6`) queues |

---

## 3. Core Correctness & Concurrency Design

1. **Global DB lock order:** Every multi-table transaction acquires `FOR UPDATE` locks strictly in order `orders -> riders -> dispatch_offers` (multi-row queries sorted `ORDER BY id ASC`) to prevent deadlocks.
2. **Three-layer double-assignment & capacity guard:** Schema constraints (`uniq_pending_offer_per_order`, `CHECK (active_orders <= capacity)`), serialized row locks (`orders -> riders -> dispatch_offers`), and atomic conditional `UPDATE`s that roll back with `409` on any 0-row update.
3. **Bidirectional 30s timeout race safety:**
   - Late accept beats timeout worker → Postgres evaluates `expires_at <= NOW()` and guards `UPDATE ... WHERE status = 'PENDING' AND expires_at > NOW()`, returning `409 OFFER_EXPIRED`.
   - Timeout worker commits first → `acceptOffer` sees `status !== 'PENDING'` and returns `409 OFFER_NOT_PENDING`; if accept committed first, `expireOffer` updates 0 rows and exits as a safe no-op.
4. **Atomic offline sweeper & dispatch freshness:** `sweepOfflineRiders` runs a single Redis Lua script verifying `ZSCORE <= cutoff` before calling `ZREM` on both `riders:geo` and `riders:last_seen`, preventing eviction of a rider whose heartbeat landed concurrently. `dispatchOrder` runs `ZMSCORE` immediately after `GEOSEARCH` to close the 5s sweeper gap.
5. **Bounded retries & age-gated reconciliation:** No-rider retries stop at `MAX_DISPATCH_RETRIES = 12` or `15 min` past `ready_at` using deterministic hyphenated `jobId`s (`dispatch-retry-<orderId>-<attempt>`). `reconcileWaitingOrders` only sweeps `10s..15m` old unassigned orders with minute-bucketed `jobId`s so stale orders never amplify into a retry storm.
6. **Raw-body HMAC payment webhook:** `express.raw({ type: '*/*' })` is mounted strictly on `POST /api/payments/webhook` with `express.json()` path-skipped. Signature verification uses `HMAC-SHA256(secret, "<t>." + rawBody)` with `crypto.timingSafeEqual`, timestamp skew enforcement (`±WEBHOOK_MAX_SKEW_SEC`), `BigInt` amount comparison, and `processed_webhooks` deduplication under an `orders FOR UPDATE` lock.
7. **Grounded AI support & prompt-injection resistance:** `POST /api/support/ask` executes 4 real Postgres/Redis tools (`get_order`, `get_dispatch_events`, `get_rider_location_eta`, `classify_delay_reason`). Top-level `status`, `delay_reason`, and `eta_seconds` are always populated directly from DB tool output, never from LLM text.

---

## 4. Key Engineering Trade-Offs

| Decision | Chosen Approach | Alternative Considered | Rationale |
| --- | --- | --- | --- |
| Database access | Raw parameterized SQL (`pg`, `Pool max: 25`) | Prisma / TypeORM | Explicit control over `FOR UPDATE SKIP LOCKED`, partial indexes, `BIGINT` handling, and lock ordering |
| Dispatch trigger | Transactional outbox (`outbox_events`) + BullMQ | Direct Redis enqueue in HTTP handler | Eliminates dual-write lost dispatches if Redis blips after Postgres commit |
| GPS ingestion | Redis-only pipeline on `ONLINE` pings + 10s batch flusher | Per-ping Postgres `UPDATE` | Handles 50k+ orders/day cleanly without write amplification on Postgres |
| Offline detection | Atomic Lua script (`EVAL`) + `ZMSCORE` read filter | `ZRANGEBYSCORE` then `ZREM` | Eliminates race where a fresh heartbeat gets evicted by a stale sweep |
| SSE fan-out | Single shared `ioredis` `psubscribe` + in-memory `Map` | One Redis subscriber per client | Keeps Redis connection count constant (`O(1)`) regardless of active tracking clients |
| ETA calculation | Haversine distance / `URBAN_SPEED_KMH` | External routing API | Zero latency, zero cost, deterministic under load; easy seam to swap later |
| AI support | Gemini 3.x tool calling + deterministic fallback | LLM-only free text | Real DB grounding, injection immunity, and graceful degradation under outage/timeout |
| Rate limiting | Per-actor Redis Lua sliding-window ZSET + `offers_poll` bucket | Global IP limiter | Prevents NAT/eval runner throttling while still blocking individual abusive actors |
| Deployment shape | Single Node 22 process running HTTP + workers + pollers | Separate API/worker microservices | Simple deployment and graceful shutdown for Round 2 scale; workers are cleanly decoupled behind BullMQ for horizontal split later |
