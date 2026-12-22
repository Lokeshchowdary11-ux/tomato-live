export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Intelligent food delivery, real-time nearest-rider dispatch (PostgreSQL + Redis GEO + BullMQ), HMAC-secured payment webhooks, SSE live tracking, and Gemini AI support. All monetary amounts are represented in major currency units (INR, PostgreSQL NUMERIC(10,2)).',
  },
  servers: [{ url: '/', description: 'Current host' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
            },
          },
        },
      },
      OrderResponse: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'number', example: 450 },
          paymentStatus: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'] },
        },
      },
    },
  },
  paths: {
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new user (CUSTOMER, RESTAURANT, RIDER)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Registered with JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login and obtain JWT Bearer token',
        responses: { '200': { description: 'Authenticated' }, '401': { description: 'Invalid credentials' } },
      },
    },
    '/api/auth/forgot-password': {
      post: {
        tags: ['Auth'],
        summary: 'Request a 6-digit password reset verification code sent by email',
        responses: {
          '200': { description: 'Generic confirmation returned to prevent account enumeration' },
          '429': { description: 'Rate limit or 30s resend cooldown active' },
          '503': { description: 'Server email delivery (RESEND_API_KEY or SMTP_*) is not configured' },
        },
      },
    },
    '/api/auth/verify-reset-code': {
      post: {
        tags: ['Auth'],
        summary: 'Verify a 6-digit email password reset code',
        responses: {
          '200': { description: 'Verification code is valid' },
          '400': { description: 'Invalid or expired code' },
          '429': { description: 'Too many failed attempts' },
        },
      },
    },
    '/api/auth/reset-password': {
      post: {
        tags: ['Auth'],
        summary: 'Reset account password using a valid 6-digit email verification code',
        responses: {
          '200': { description: 'Password updated and code invalidated' },
          '400': { description: 'Invalid or expired code' },
          '429': { description: 'Too many failed attempts' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an idempotent order',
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
                  restaurant_id: { type: 'string' },
                  items: { type: 'array', items: { type: 'object' } },
                  total: { type: 'number', example: 450 },
                  delivery_lat: { type: 'number', example: 16.3067 },
                  delivery_lng: { type: 'number', example: 80.4365 },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } } },
          '200': { description: 'Idempotent replay returning original order' },
          '409': { description: 'Idempotency conflict' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Retrieve order details with ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Order details' }, '403': { description: 'Forbidden' }, '404': { description: 'Not found' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order state (strict state machine)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Updated order' }, '409': { description: 'Illegal transition or unpaid order' } },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Server-Sent Events live tracking stream',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'text/event-stream with snapshot, location, status, assignment, eta, heartbeat events' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS coordinates into Redis GEO',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: { lat: { type: 'number' }, lng: { type: 'number' }, is_online: { type: 'boolean' } },
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List pending unexpired offers for authenticated rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Pending offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { offer_id: { type: 'string' }, order_id: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Transactionally accept a pending unexpired offer',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Assignment committed' }, '409': { description: 'Expired, already assigned, or capacity exceeded' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'HMAC-SHA256 verified payment webhook',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1730000000,v1=deadbeef...' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed', 'payment.refunded'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: { order_id: { type: 'string' }, amount: { type: 'number' } },
                  },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Processed or idempotent replay' }, '401': { description: 'Invalid/stale signature' }, '409': { description: 'Conflicting event ID' } },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        summary: 'Ask Gemini function-calling support about an authorized order',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: { order_id: { type: 'string' }, question: { type: 'string' } },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded answer and delay classification' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create real DB actors and JWT tokens (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
                properties: {
                  riders: { type: 'integer', example: 100 },
                  restaurants: { type: 'integer', example: 10 },
                  customers: { type: 'integer', example: 100 },
                  near: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Created actors with valid JWT tokens' } },
      },
    },
  },
};
