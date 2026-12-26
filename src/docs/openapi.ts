export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Dispatch Backend API',
    version: '1.0.0',
    description: [
      'Hyperlocal food delivery dispatch backend built with Node.js 22, TypeScript, Express 5, Postgres, Redis GEO/PubSub, BullMQ, and Gemini.',
      '',
      '**Key Contracts:**',
      '- **Money / Currency:** Integer smallest unit (`BIGINT` in Postgres, safe JS integer in JSON).',
      '- **IDs:** `/api/riders/:id/*` and `orders.assigned_rider_id` always use `riders.id` (not `users.id`). `orders.restaurant_id` uses `restaurants.id`. `orders.customer_id` uses `users.id`.',
      '- **Auth:** Bearer JWT (`Authorization: Bearer <token>`) on protected routes. `GET /api/orders/:id/track` also accepts `?token=<jwt>` for EventSource clients.',
      '- **Idempotency:** `POST /api/orders` requires `Idempotency-Key` header. Same key + same canonical payload hash returns `200` with zero new events; different payload hash returns `409 IDEMPOTENCY_CONFLICT`.',
      '- **Payment Webhook HMAC:** `POST /api/payments/webhook` verifies `X-Signature: t=<unix>,v1=<64_hex>` using `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, t + "." + rawBody)` with `crypto.timingSafeEqual` and skew window `WEBHOOK_MAX_SKEW_SEC` (default `300s`). Live test secret: `whsec_aiopen_r2_test`.',
      '- **SSE Tracking:** `GET /api/orders/:id/track` emits `event: snapshot` immediately, forwards updates as `event: update`, and sends `: heartbeat` every 15s.',
      '- **Surge Pricing:** Cell `Math.round(lat*100)/100`; demand = unassigned `READY` orders within `+-0.015 deg`, supply = online fresh riders within 3km with `active_orders < capacity`. Ratios: `<=1 -> 1.00`, `<=2 -> 1.25`, `<=3 -> 1.50`, `>3 -> 2.00`.',
      '- **Batching:** Eligible when `active_orders === 1 && capacity >= 2 && pending_offers === 0` and optimal precedence route max detour `<= BATCH_MAX_DETOUR_METERS` (default `1500m`).',
      '- **Rate Limits (per 60s, Redis sliding window ZSET `rl:<bucket>:<actorId>`):** `location`: 120/rider, `offers_poll`: 600/rider (`GET /api/riders/:id/offers`), `orders`: 600/user, `support`: 30/user, `default_auth`: 120/user. Excludes `/health`, `/api/metrics`, `/docs`, `/docs/openapi.json`, `/api/eval/*`, `/api/payments/webhook`. Exceeded returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After`.',
    ].join('\n'),
  },
  servers: [{ url: 'http://localhost:3000', description: 'Local development server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
      queryToken: {
        type: 'apiKey',
        in: 'query',
        name: 'token',
        description: 'Optional JWT query token supported on GET /api/orders/:id/track for SSE clients.',
      },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'details'],
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string' },
              details: { nullable: true },
            },
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          assigned_rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
          total: { type: 'integer', description: 'Integer smallest currency unit.' },
          items: { type: 'array', items: { type: 'object' } },
          pickup_lat: { type: 'number' },
          pickup_lng: { type: 'number' },
          dropoff_lat: { type: 'number' },
          dropoff_lng: { type: 'number' },
          prep_time_sec: { type: 'integer' },
          surge_multiplier: { type: 'number' },
          offer_timeout_count: { type: 'integer' },
          placed_at: { type: 'string', format: 'date-time' },
          paid_at: { type: 'string', format: 'date-time', nullable: true },
          accepted_at: { type: 'string', format: 'date-time', nullable: true },
          ready_at: { type: 'string', format: 'date-time', nullable: true },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true },
          delivered_at: { type: 'string', format: 'date-time', nullable: true },
          cancelled_at: { type: 'string', format: 'date-time', nullable: true },
          cancel_reason: { type: 'string', nullable: true },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check',
        description: 'Checks Postgres SELECT 1 and Redis PING.',
        responses: {
          '200': { description: 'Healthy {status:"ok",postgres:"up",redis:"up"}' },
          '503': { description: 'Degraded' },
        },
      },
    },
    '/api/metrics': {
      get: {
        summary: 'Live operational counters',
        description: 'Public read-only JSON counters backed by Redis hash metrics:counters (plus live sse_clients_active from the tracking broker Map). Excluded from rate limiting.',
        responses: {
          '200': {
            description: 'Metrics JSON object',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: [
                    'offers_created',
                    'offers_accepted',
                    'offers_expired',
                    'offers_rejected',
                    'batches_created',
                    'webhooks_rejected',
                    'webhooks_deduped',
                    'location_pings',
                    'sse_clients_active',
                  ],
                  properties: {
                    offers_created: { type: 'integer' },
                    offers_accepted: { type: 'integer' },
                    offers_expired: { type: 'integer' },
                    offers_rejected: { type: 'integer' },
                    batches_created: { type: 'integer' },
                    webhooks_rejected: { type: 'integer' },
                    webhooks_deduped: { type: 'integer' },
                    location_pings: { type: 'integer' },
                    sse_clients_active: { type: 'integer' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/docs/openapi.json': {
      get: {
        summary: 'OpenAPI 3.1 JSON document',
        responses: { '200': { description: 'OpenAPI specification JSON' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register customer, restaurant, or rider',
        description: 'Admin self-registration is blocked (400). Duplicate email returns 409.',
        responses: { '201': { description: '{token,user}' }, '400': { description: 'Validation error' }, '409': { description: 'EMAIL_EXISTS' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive JWT',
        responses: { '200': { description: '{token,user}' }, '401': { description: 'UNAUTHORIZED' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Evaluation seeding hook (ENABLE_EVAL_HOOKS=true only)',
        description: 'Seeds riders/restaurants/customers with deterministic <200m jitter around near and pipelines riders into Redis.',
        responses: { '201': { description: '{riders:[{id,token,capacity}],restaurants:[{id,token}],customers:[{id,token}]}' }, '404': { description: 'Disabled' } },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order (idempotent)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        qty: { type: 'integer' },
                        unit_price: { type: 'integer' },
                      },
                    },
                  },
                  total: { type: 'integer', minimum: 0 },
                  dropoff_lat: { type: 'number' },
                  dropoff_lng: { type: 'number' },
                  dropoff: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                  prep_time_sec: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Created order' },
          '200': { description: 'Idempotent replay' },
          '400': { description: 'Missing Idempotency-Key or validation error' },
          '409': { description: 'IDEMPOTENCY_CONFLICT' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Fetch order by ID',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Order object' }, '403': { description: 'FORBIDDEN' }, '404': { description: 'ORDER_NOT_FOUND' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': { description: 'Updated order' },
          '403': { description: 'FORBIDDEN' },
          '409': { description: 'PAYMENT_REQUIRED or ILLEGAL_STATE_TRANSITION' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'HMAC-signed payment webhook',
        description: 'Raw Buffer verified before JSON parsing. Header: X-Signature: t=<unix>,v1=<64_hex>. Secret in live eval: whsec_aiopen_r2_test.',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1735000000,v1=<64-hex>' },
          },
        ],
        responses: {
          '200': { description: '{received:true,duplicate:boolean,order_id?,order_status?}' },
          '401': { description: 'INVALID_WEBHOOK_SIGNATURE or STALE_WEBHOOK_TIMESTAMP' },
          '404': { description: 'ORDER_NOT_FOUND' },
          '422': { description: 'AMOUNT_MISMATCH' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping into Redis GEO',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Location ingested and active order ETAs fanned out' }, '403': { description: 'FORBIDDEN' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List live pending dispatch offers for rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: '{offers:[{offer_id,order_id}]}' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a pending dispatch offer',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: { '200': { description: 'Assigned order' }, '409': { description: 'OFFER_EXPIRED / OFFER_NOT_PENDING / ORDER_ALREADY_ASSIGNED / RIDER_AT_CAPACITY' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        summary: 'Reject a pending dispatch offer and trigger re-dispatch',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: { '200': { description: 'Offer rejected' }, '409': { description: 'OFFER_NOT_PENDING / OFFER_EXPIRED' } },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'SSE live order tracking stream',
        description: 'Streams event: snapshot immediately, event: update for status/location changes, and : heartbeat every 15s.',
        security: [{ bearerAuth: [] }, { queryToken: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'text/event-stream',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          '403': { description: 'FORBIDDEN' },
          '404': { description: 'ORDER_NOT_FOUND' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI customer support assistant',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: '{answer,order_id,status,delay_reason,eta_seconds,evidence,tools_called,mode}',
          },
          '400': { description: 'Missing order_id and no UUID in question' },
          '403': { description: 'FORBIDDEN' },
          '404': { description: 'ORDER_NOT_FOUND' },
        },
      },
    },
  },
} as const;
