# AGENTS.md — Tomato Dispatch Backend (Non-Negotiable Rules)

Read `SPEC.md` and `migrations/001_init.sql` completely before writing any code.
If ANY detail is not defined in `SPEC.md`, STOP and ask instead of inventing behavior, renaming routes, changing JSON keys, or adding unapproved packages.

1. **Locked stack:** Node.js 22, TypeScript (strict), Express 5 (`"express": "^5.1.0"`, `"@types/express": "^5"` — NO `express-async-errors`), `pg` (raw parameterized SQL only), `ioredis`, `bullmq`, `zod`, `bcryptjs`, `jsonwebtoken`, `swagger-ui-express`, `dotenv`, `pino`, `@google/genai`. NO Prisma/TypeORM/Sequelize/Mongoose/Fastify/NestJS/Socket.IO/GraphQL/frontend UI.
2. **No fake shortcuts:** NEVER replace Redis GEO, Redis ZSET/PubSub, BullMQ queues, or Postgres transactions with in-memory JS `Map`s or `setTimeout`.
3. **Locked schema:** Never alter `migrations/001_init.sql` tables, column names, constraints, or indexes.
4. **Locked contracts:** Route paths, methods, headers, query params, and JSON keys in `SPEC.md` must match verbatim.
5. **Exact ID rule:** `/api/riders/:id/*` and `orders.assigned_rider_id` ALWAYS use `riders.id` (NOT `users.id`). `orders.restaurant_id` ALWAYS uses `restaurants.id` (NOT `users.id`). `orders.customer_id` uses `users.id`.
6. **Redis GEO argument order:** `GEOADD key lng lat member` (LONGITUDE first, LATITUDE second).
7. **BIGINT rule:** `pg` returns `BIGINT` (`orders.total`, `order_events.id`, `outbox_events.id`) as JS strings. Map `orders.total` to a safe JS integer in JSON responses and compare webhook `data.amount` using `BigInt`.
8. **BullMQ rules:** Every `ioredis` connection passed to BullMQ `Queue`/`Worker` MUST set `maxRetriesPerRequest: null`. NEVER use `:` in `jobId` strings (use `-` only). Set `removeOnComplete: { count: 1000, age: 60 }` so retries never silently collide on old completed `jobId`s.
9. **Webhook raw body rule:** Mount `express.json()` behind a path skip (`if (req.path === '/api/payments/webhook') return next();`) AND mount `express.raw({ type: '*/*' })` strictly on `POST /api/payments/webhook`. Never parse JSON before verifying HMAC.
10. **Global DB lock order:** In EVERY multi-table transaction, acquire `FOR UPDATE` locks strictly in order: `orders` -> `riders` -> `dispatch_offers`. Lock multi-row queries in `id ASC` order.
11. **Readable code:** Keep modules linear and easy to explain line-by-line during a 20-minute walkthrough. Do NOT start servers or background intervals as an import side effect of `src/app.ts` so tests exit cleanly.
12. **Zero silent failures:** Never swallow errors, never mock DB/Redis/concurrency in integration tests, and never weaken tests to make code pass.
13. **One step per prompt:** Complete ONLY the requested step, run real verification commands, print exact stdout, then `git add -A && git commit` only if all checks pass.
14. **Express 5 syntax rules:** NEVER use bare `*` or `/*` route wildcards (use `app.use(...)` for 404 handler or `/{*splat}`); guard `req.body` since Express 5 leaves it `undefined` before parsing; treat `req.query` as read-only; pass integer HTTP codes only to `res.status()`. Do NOT install `express-async-errors`.
15. **Postgres pool limits:** Configure `pg.Pool` with `max: 20`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 5000`, and `options: '-c statement_timeout=5000'`.
16. **Atomic offline sweeper & dispatch freshness:** In `sweeper.ts`, use a single Redis Lua script (`EVAL`) that checks `tonumber(redis.call('ZSCORE', KEYS[2], riderId)) <= cutoff` before calling `ZREM` on both `riders:geo` (`KEYS[1]`) and `riders:last_seen` (`KEYS[2]`). In `dispatch-order`, run `ZMSCORE riders:last_seen ...candidates` immediately after `GEOSEARCH` and drop stale/missing riders.
17. **Gemini 3.x tool-calling config:** Set `thinking_level: "medium"` when using `gemini-3.5-flash-lite` (or default `GEMINI_MODEL` to `gemini-3.6-flash` which defaults to `"medium"`), avoid deprecated `temperature`/`top_p`/`top_k`, and preserve thought signatures across multi-turn function-call exchanges. Keep `deterministic_fallback` only as an outage/missing-key safety net.
