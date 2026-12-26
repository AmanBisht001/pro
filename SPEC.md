# SPEC.md — Tomato Dispatch Backend

## 1. Stack & Process
- Node 22 LTS, TypeScript 5 (`strict: true`, `target: ES2022`, `module: commonjs`, `moduleResolution: node`, `esModuleInterop: true`, `skipLibCheck: true`, `outDir: dist`, `rootDir: src`).
- Deps: `"express": "^5.1.0"` (NO `express-async-errors`), `pg`, `ioredis`, `bullmq`, `zod`, `bcryptjs`, `jsonwebtoken`, `swagger-ui-express`, `dotenv`, `pino`, `@google/genai` (dynamic `await import('@google/genai')` inside `src/modules/support/gemini.ts` if needed for CJS compatibility).
- Dev deps: `typescript`, `tsx`, `vitest`, `@types/node`, `"@types/express": "^5"`, `@types/pg`, `@types/bcryptjs`, `@types/jsonwebtoken`, `@types/swagger-ui-express`.
- Express 5 rules: NEVER use bare `*` or `/*` route wildcards (use `app.use(...)` for 404 handler or `/{*splat}`); guard `req.body` since Express 5 leaves it `undefined` before parsing; treat `req.query` as read-only; pass integer HTTP codes only to `res.status()`. Mount `express.json()` behind a path skip (`if (req.path === '/api/payments/webhook') return next();`) AND mount `express.raw({ type: '*/*' })` directly on `POST /api/payments/webhook`.
- Postgres pool limits (`src/db/pool.ts`): configure `pg.Pool` with `max: 25`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 5000`, and `options: '-c statement_timeout=5000'`.
- Folder layout:
  `src/config/{env.ts,logger.ts}`, `src/db/{pool.ts,migrate.ts}`, `src/redis/{client.ts,keys.ts,metrics.ts}`, `src/middleware/{errorHandler.ts,validate.ts,auth.ts,rateLimit.ts}`, `src/modules/auth/{schemas,service,routes}.ts`, `src/modules/eval/{schemas,service,routes}.ts`, `src/modules/orders/{schemas,mapper,stateMachine,service,routes}.ts`, `src/modules/payments/{schemas,signature,service,routes}.ts`, `src/modules/locations/{schemas,service,sweeper,historyFlusher,routes}.ts`, `src/modules/dispatch/{surge,batching,queue,outboxPoller,service,routes}.ts`, `src/modules/tracking/{eta,broker,routes}.ts`, `src/modules/support/{schemas,tools,gemini,fallback,service,routes}.ts`, `src/docs/openapi.ts`, `src/app.ts`, `src/server.ts`, `scripts/{simulate,live-verify}.ts`, `tests/*.test.ts`.
- Single deployable (`src/server.ts`): run migrations -> rebuild `rider:orders:<id>` Redis Sets from Postgres -> connect shared SSE Redis subscriber -> start HTTP server -> start outbox poller (500ms) + dispatch reconciliation sweep (10s), BullMQ workers (`dispatch-order` concurrency 10, `offer-timeout` concurrency 6), offline sweeper (5000ms), history flusher (10000ms) -> graceful SIGTERM/SIGINT shutdown (stop HTTP -> drain SSE -> clear intervals -> close workers -> quit Redis -> end Postgres pool).

## 2. Env Vars (Zod-validated in `src/config/env.ts`)
- `NODE_ENV` (`development|production|test`, default `development`)
- `PORT` (int, default `3000`)
- `DATABASE_URL` (required)
- `REDIS_URL` (required)
- `JWT_SECRET` (required, min 16 chars)
- `JWT_EXPIRES_IN` (default `24h`)
- `PAYMENT_WEBHOOK_SECRET` (required; live value MUST be `whsec_aiopen_r2_test`)
- `WEBHOOK_MAX_SKEW_SEC` (int, default `300`)
- `ENABLE_EVAL_HOOKS` (`"true"|"false"`, default `"false"`; live value MUST be `"true"`)
- `AI_PROVIDER` (`"gemini"|"none"`, default `"none"`)
- `GEMINI_API_KEY` (default `""`)
- `GEMINI_MODEL` (default `gemini-3.6-flash`, which defaults to `thinking_level: "medium"`; if using `gemini-3.5-flash-lite`, set `thinking_level: "medium"`)
- `AI_TIMEOUT_MS` (int, default `8000`)
- `OFFER_TTL_SEC` (int, default `30`)
- `RIDER_OFFLINE_SEC` (int, default `60`)
- `BATCH_MAX_DETOUR_METERS` (int, default `1500`)
- `URBAN_SPEED_KMH` (number, default `25`)
- `LOG_LEVEL` (default `info`)

## 3. Redis Keys & BullMQ Queues
- `riders:geo` (GEO, member=`riders.id`, coords `lng lat`)
- `riders:last_seen` (ZSET, member=`riders.id`, score=server Unix ms)
- `rider:meta:<riderId>` (Hash: `lat,lng,updated_at_ms,status,capacity,active_orders,heading,speed`)
- `rider:orders:<riderId>` (Set of active assigned `orderId`s in `READY`/`PICKED_UP`)
- `rider:history:buffer` (List of JSON `{rider_id,lat,lng,recorded_at}`)
- `rider:history:last:<riderId>` (Hash: `lat,lng,recorded_at_ms`)
- `rl:<bucket>:<actorId>` (ZSET sliding window)
- `metrics:counters` (Hash incremented via `HINCRBY`: `offers_created`, `offers_accepted`, `offers_expired`, `offers_rejected`, `batches_created`, `webhooks_rejected`, `webhooks_deduped`, `location_pings`)
- Pub/Sub channel: `order:<orderId>:events`
- Queues: `dispatch-order`, `offer-timeout`

## 4. Error Envelope & Codes
All errors return: `{"error":{"code":"SCREAMING_SNAKE","message":"...","details":null}}`.
- 400: `VALIDATION_ERROR`, `MISSING_IDEMPOTENCY_KEY`, `INVALID_JSON`
- 401: `UNAUTHORIZED`, `INVALID_TOKEN`, `INVALID_WEBHOOK_SIGNATURE`, `STALE_WEBHOOK_TIMESTAMP`
- 403: `FORBIDDEN`
- 404: `NOT_FOUND`, `ORDER_NOT_FOUND`, `RIDER_NOT_FOUND`, `RESTAURANT_NOT_FOUND`, `OFFER_NOT_FOUND`
- 409: `IDEMPOTENCY_CONFLICT`, `ILLEGAL_STATE_TRANSITION`, `PAYMENT_REQUIRED`, `OFFER_EXPIRED`, `OFFER_NOT_PENDING`, `ORDER_ALREADY_ASSIGNED`, `RIDER_AT_CAPACITY`, `EMAIL_EXISTS`
- 422: `AMOUNT_MISMATCH`
- 429: `RATE_LIMIT_EXCEEDED` (plus `Retry-After` integer seconds header)
- 500: `INTERNAL_ERROR` (no stack trace in response)

## 5. Money & Order JSON Mapper
- Currency: integer smallest unit (`BIGINT` in DB, safe JS integer in JSON).
- Coordinates: finite `lat` in `[-90,90]`, `lng` in `[-180,180]`.
- Mapped order JSON MUST include: `id`, `customer_id`, `restaurant_id`, `assigned_rider_id`, `status`, `payment_status`, `total` (integer), `items`, `pickup_lat`, `pickup_lng`, `dropoff_lat`, `dropoff_lng`, `prep_time_sec`, `surge_multiplier` (number), `offer_timeout_count`, `placed_at`, `paid_at`, `accepted_at`, `ready_at`, `picked_up_at`, `delivered_at`, `cancelled_at`, `cancel_reason`, `updated_at`.

## 6. Exact API Contracts
- `GET /health`: Checks Postgres `SELECT 1` + Redis `PING`. 200 `{status:"ok",postgres:"up",redis:"up"}` or 503 degraded.
- `GET /api/metrics`: Public read-only JSON counters (`offers_created`, `offers_accepted`, `offers_expired`, `offers_rejected`, `batches_created`, `webhooks_rejected`, `webhooks_deduped`, `location_pings`, `sse_clients_active`) backed by Redis `HINCRBY` on the `metrics:counters` hash (plus live `sse_clients_active` from the broker `Map`).
- `GET /docs` (Swagger UI) & `GET /docs/openapi.json` (OpenAPI 3.1 JSON).
- `POST /api/auth/register`: `{email,password(min 6),name,role:"customer"|"restaurant"|"rider",restaurant_name?,lat?,lng?,capacity?}`. Block `admin` (400). Duplicate email -> 409. Returns 201 `{token,user:{id,email,name,role,rider_id,restaurant_id}}`. JWT claims: `{sub,role,rider_id,restaurant_id}`.
- `POST /api/auth/login`: `{email,password}` -> 200 `{token,user:{...}}` or 401.
- `POST /api/eval/actors`: Only when `ENABLE_EVAL_HOOKS==="true"` (else 404). Body `{riders=0,restaurants=0,customers=0,near:{lat,lng},rider_capacity=2}`. Unique emails `eval-<role>-<uuid>@tomato.local`. Seeds restaurants + riders (`ONLINE`, `last_seen_at=NOW()`) with deterministic <200m jitter around `near`. Immediately pipelines riders into Redis `riders:geo`, `riders:last_seen`, `rider:meta:<id>`. Returns exact 201: `{"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}`.
- `POST /api/orders`: Auth `customer|admin`. Header `Idempotency-Key` required (400 if missing). Body `{restaurant_id, items?:[{name,qty,unit_price}], total?:int>=0, dropoff_lat?, dropoff_lng?, dropoff?:{lat,lng}, prep_time_sec?}`. In Zod schema, normalize optional nested `dropoff: { lat, lng }` to `dropoff_lat`/`dropoff_lng` if flat keys are omitted. Compute `total` from items if provided (mismatch if both -> 400; neither -> 400). Defaults: `dropoff` = restaurant + `0.01`, `prep_time_sec` = restaurant default. SHA-256 `request_hash` over canonical payload. `INSERT ... ON CONFLICT (customer_id,idempotency_key) DO NOTHING` -> replay with same hash returns 200 (zero new events), different hash returns 409 `IDEMPOTENCY_CONFLICT`. Computes `surge_multiplier`, logs `ORDER_PLACED`, publishes `order:<id>:events`, returns 201.
- `GET /api/orders/:id`: Auth owning customer, owning restaurant, assigned rider, or admin. Returns 200 mapped order (must include `id`, `status`, `total`).
- `POST /api/orders/:id/status`: Body `{status:"ACCEPTED"|"READY"|"PICKED_UP"|"DELIVERED"|"CANCELLED", reason?}`. Lock `orders -> riders -> dispatch_offers`:
  - `PLACED -> ACCEPTED`: owning restaurant/admin; requires `payment_status==='PAID'` else 409 `PAYMENT_REQUIRED`.
  - `ACCEPTED -> ACCEPTED`: owning restaurant/admin; idempotent 200 ONLY if `PAID` (no duplicate event).
  - `ACCEPTED -> READY`: owning restaurant/admin; sets `ready_at`, inserts `outbox_events` (`ORDER_READY`) in same transaction.
  - `READY -> PICKED_UP`: assigned rider/admin; requires `assigned_rider_id IS NOT NULL`.
  - `PICKED_UP -> DELIVERED`: assigned rider/admin; sets `delivered_at`, decrements `riders.active_orders = GREATEST(0, active_orders - 1)`, after commit `SREM rider:orders:<id>`, updates meta, wakes dispatch for waiting `READY` orders.
  - `PLACED|ACCEPTED -> CANCELLED`: owning customer/restaurant/admin; cancels any `PENDING` offer.
  - `READY -> CANCELLED`: owning restaurant/admin; cancels any `PENDING` offer; if assigned rider, decrements `active_orders`, removes from `rider:orders:<id>`, wakes waiting orders.
  - Anything else -> 409 `ILLEGAL_STATE_TRANSITION`. Append `order_events` & publish `STATUS_CHANGED`.
- `POST /api/payments/webhook`: Raw Buffer via `express.raw({type:'*/*'})` mounted directly on `POST /api/payments/webhook`, with `express.json()` mounted behind a path skip (`if (req.path === '/api/payments/webhook') return next();`). Header `X-Signature: t=<unix>,v1=<64_hex>`. Verify format (401), `|nowSec - t| <= WEBHOOK_MAX_SKEW_SEC` (401 `STALE_WEBHOOK_TIMESTAMP`), `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, Buffer.concat([Buffer.from(t+'.'), rawBody]))` with `timingSafeEqual` after length check (401). Validate `{id,type,data:{order_id,amount}}` (400). Lock `orders`: check `processed_webhooks` for `event_id` FIRST -> if exists return 200 `{received:true,duplicate:true}` with ZERO side effects. Verify order exists (404) and `BigInt(data.amount)===BigInt(order.total)` (422 `AMOUNT_MISMATCH`). Insert `processed_webhooks`. On `payment.succeeded`, set `payment_status='PAID'`, `paid_at=COALESCE(paid_at,NOW())`, and if `PLACED` auto-transition to `ACCEPTED` + log + publish. Return 200 `{received:true,duplicate:false,order_id,order_status}`.
- `POST /api/riders/:id/location`: Auth owning rider (`req.user.rider_id===:id`) or admin. Body `{lat,lng,heading?,speed?}`. Read prior `status` from `rider:meta:<id>` first, then pipeline `GEOADD riders:geo lng lat id`, `ZADD riders:last_seen nowMs id`, `HSET rider:meta:<id> lat lng updated_at_ms status heading speed` (do NOT wipe `capacity`/`active_orders`). NO per-ping Postgres write unless prior status !== `ONLINE` (then update DB `ONLINE` + wake waiting orders). Sample >50m or >10s into `rider:history:buffer` (flushed in batches of <=500 every 10s to `rider_location_history`). Fan out `RIDER_LOCATION` + Haversine ETA to every `orderId` in `rider:orders:<id>`.
- Offline sweeper (every 5s, pure `sweepOfflineRiders(nowMs)` exported): use a single Redis Lua script (`EVAL`) that checks `tonumber(redis.call('ZSCORE', KEYS[2], riderId)) <= cutoff` (where `cutoff = nowMs - RIDER_OFFLINE_SEC*1000`) before calling `ZREM` on both `riders:geo` (`KEYS[1]`) and `riders:last_seen` (`KEYS[2]`). Return only actually evicted IDs, set `rider:meta:<id>.status=OFFLINE`, and batch update Postgres `riders.status='OFFLINE'`.
- Dispatch pipeline:
  - `outboxPoller` (500ms): `SELECT ... WHERE published_at IS NULL ORDER BY id ASC LIMIT 50 FOR UPDATE SKIP LOCKED`, enqueue BullMQ `dispatch-order` (`jobId: "dispatch-<orderId>-<outboxId>"`), mark `published_at`. Also run a 10-second dispatch reconciliation sweep finding up to 20 orders where `status = 'READY' AND assigned_rider_id IS NULL AND ready_at < NOW() - interval '10 seconds'` and no `dispatch_offers` row exists with `status = 'PENDING' AND expires_at > NOW()`; re-enqueue `dispatch-order` with a unique hyphenated `jobId`.
  - `surge.ts`: cell `Math.round(lat*100)/100`; `demand = READY unassigned orders within +-0.015 deg`, `supply = Redis GEO 3km riders with ONLINE & active_orders < capacity`. Ratio `<=1->1.00`, `<=2->1.25`, `<=3->1.50`, `>3->2.00`.
  - `batching.ts`: eligible ONLY when `active_orders===1 && capacity>=2 && pending_offers===0`. Evaluate valid precedence permutations of O1 remaining stops (`[P1,D1]` if `READY`, `[D1]` if `PICKED_UP`) and O2 stops (`[P2,D2]`) starting from rider `R`. Compute `detour_i = cumDist(Di) - directDist(i)`. Pick min `max(detour1,detour2)`. Eligible iff `<= BATCH_MAX_DETOUR_METERS` (1500m).
  - `dispatch-order` worker (concurrency 10): expire stale `PENDING` offer if `expires_at<=NOW()`; bail if not `READY`, already assigned, or live `PENDING` offer exists. Query Redis `GEOSEARCH` radii `[3,6,12,25]` km (`COUNT 30 ASC WITHDIST`). Immediately after `GEOSEARCH`, run `ZMSCORE riders:last_seen ...candidates` and drop any rider with missing score or score < `nowMs - RIDER_OFFLINE_SEC * 1000` (closes the 5s sweeper gap). Exclude explicitly `REJECTED` riders (and expired riders on initial pass). Inside transaction (`orders` locked first, candidate `riders` locked `FOR UPDATE SKIP LOCKED`, count live `PENDING` offers for rider *while holding rider lock*):
    - Pass 1: idle (`active_orders===0 && pending===0`).
    - Pass 2: batching eligible (`active_orders===1 && capacity>=2 && pending===0 && detour<=1500`).
    - Pass 3: partial capacity (`active_orders+pending<capacity && capacity>=2`).
    - Insert `dispatch_offers` (`PENDING`, `expires_at=NOW()+OFFER_TTL_SEC`), update `surge_multiplier` if changed, commit, enqueue `offer-timeout` delayed `OFFER_TTL_SEC*1000` (`jobId: "timeout-<offerId>"`), log `OFFER_CREATED`.
    - If none matched: enqueue retry `dispatch-order` with `delay=min(20000, 3000*2^attempt)` (`jobId: "dispatch-retry-<orderId>-<nextAttempt>-<Date.now()>"`).
  - `offer-timeout` worker (concurrency 6): unlocked read `order_id`, tx lock `orders -> dispatch_offers`, `UPDATE ... SET status='EXPIRED', responded_at=NOW() WHERE id=$1 AND status='PENDING' AND expires_at<=NOW()`. 0 rows = safe no-op. Else increment `offer_timeout_count`, log `OFFER_EXPIRED`, re-enqueue `dispatch-order`.
  - `GET /api/riders/:id/offers`: Auth owning rider/admin. Exact 200: `{"offers":[{"offer_id","order_id"}]}` (only `status='PENDING' AND expires_at>NOW()`).
  - `POST /api/riders/:id/offers/:offerId/accept`: Auth owning rider/admin. Unlocked read `(order_id,rider_id)` -> 404/403. Tx lock `orders -> riders -> dispatch_offers`. Validate offer `PENDING` (else 409 `OFFER_NOT_PENDING`) & `expires_at>NOW()` (else 409 `OFFER_EXPIRED`), order `READY` & unassigned. Atomic conditional UPDATEs on offer, rider (`active_orders<capacity`), order (`assigned_rider_id IS NULL`). Any 0-row update rolls back with 409. Log `RIDER_ASSIGNED`. After commit `SADD rider:orders:<riderId> <orderId>`, update meta, publish `RIDER_ASSIGNED`. Return 200 with mapped `order`.
  - `POST /api/riders/:id/offers/:offerId/reject`: Auth owning rider/admin. Update `REJECTED`, log `OFFER_REJECTED`, re-enqueue `dispatch-order`.
- `GET /api/orders/:id/track` (SSE): Auth Bearer header OR `?token=<jwt>`, ownership check. ONE shared Redis subscriber (`psubscribe('order:*:events')`) dispatching to `Map<orderId,Set<Response>>`. Flush headers (`Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`). Immediately emit `event: snapshot`, forward updates as `event: update`, heartbeat `: heartbeat\n\n` every 15s. ETA uses Haversine / `URBAN_SPEED_KMH` (`READY`: `d(R,P)+d(P,D)`, `PICKED_UP`: `d(R,D)`, `PLACED|ACCEPTED`: `prep+d(P,D)/speed`, `DELIVERED|CANCELLED`: `0`).
- `POST /api/support/ask`: Auth owning customer or admin. Body `{order_id?,question}`. If `order_id` omitted, extract first UUID from `question` (none -> 400). Missing order -> 404 (never invent). 4 real tools: `get_order`, `get_dispatch_events`, `get_rider_location_eta`, `classify_delay_reason` (`CANCELLED`, `PAYMENT_PENDING`, `RIDER_OFFER_TIMEOUT` if unassigned READY & `offer_timeout_count>=1`, `NO_RIDER_AVAILABLE` if unassigned READY >60s, `RESTAURANT_PREP_DELAY` if ACCEPTED > `prep_time_sec`, `TRANSIT_DELAY` if PICKED_UP > `max(900, est_transit*1.5)`, else `ON_TIME`). Dual mode: Gemini (`@google/genai`, default `GEMINI_MODEL` `gemini-3.6-flash` which defaults to `thinking_level: "medium"`, or explicit `thinking_level: "medium"` when using `gemini-3.5-flash-lite`; NO deprecated `temperature`/`top_p`/`top_k`; preserve thought signatures across multi-turn function-call exchanges; abort `AI_TIMEOUT_MS`) when `AI_PROVIDER==='gemini' && GEMINI_API_KEY`; else `deterministic_fallback` only as an outage/missing-key safety net executing all 4 tools. Top-level `status` and `delay_reason` ALWAYS sourced directly from DB tool output. Returns `{answer,order_id,status,delay_reason,eta_seconds,evidence,tools_called,mode}`.
- Rate limiting (Redis sliding window ZSET `rl:<bucket>:<actorId>`, NEVER global IP): exclude `/health`, `/api/metrics`, `/docs`, `/docs/openapi.json`, `/api/eval/*`, `/api/payments/webhook`. Limits per 60s: `location` 120/rider, `offers_poll` 600/rider (`GET /api/riders/:id/offers`), `orders` 600/user, `support` 30/user, `default_auth` 120/user. Exceeded -> 429 `RATE_LIMIT_EXCEEDED` + `Retry-After`.
