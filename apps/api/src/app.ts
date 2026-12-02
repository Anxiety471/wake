import type { IncomingHttpHeaders } from 'node:http';
import Fastify, { type FastifyError } from 'fastify';
import { Pool, type PoolClient } from 'pg';
import {
  encodeSearchCursor,
  MAX_SEARCH_TEXT_BYTES,
  parseFilterTime,
  parseSearchCursor as decodeSearchCursor,
  type AgentSummary,
  type InboxMessage,
  type InboxPage,
  type MessageCursor,
  type MessageDeliveries,
  type ReadReceipt,
  type RegisteredAgent,
  type SentMessage,
} from '@wake/shared';
import { caller } from './auth.js';
import {
  notifyMessage,
  senderProofFor,
  wakeDeliveryReasonSchema,
  wakeReportSchema,
  type DoorbellConfig,
} from './doorbell.js';
import { registerDashboardRoutes } from './dashboard.js';
import { readInbox } from './inbox-read.js';
import { migrate } from './migrate.js';
import { registerMcpRoutes, type McpConfig } from './mcp.js';
import { MCP_AGENT_NAME, registerOperatorRoutes } from './operator.js';
import { inboxLimit, parseCursor, UUID_PATTERN } from './paging.js';
import { pgField } from './pg.js';
import { resolveRecipient } from './recipients.js';
import {
  DEFAULT_SENDER_VERIFY_URL,
  httpSenderVerifier,
  type SenderVerifier,
} from './sender-verify.js';
import {
  DEFAULT_THREAD_TTL_HOURS,
  registerMintRoute,
  registerThreadRoutes,
} from './threads.js';
import { isoTime } from './time.js';
import { generateToken, hashToken, secretsEqual } from './token.js';

const BODY_LIMIT = 32 * 1024;
const MAX_BODY_BYTES = 8192;
const MAX_READ_IDS = 100;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 100;
const ONLINE_INTERVAL = '60 seconds';
const MIGRATION_RETRY_MIN_MS = 200;
const MIGRATION_RETRY_MAX_MS = 5000;
const CONNECTION_TIMEOUT_MS = 2000;
const STATEMENT_TIMEOUT_MS = 2000;
const QUERY_TIMEOUT_MS = 2500;
const KEEPALIVE_INITIAL_DELAY_MS = 10_000;
const SEARCH_INPUT_ERRORS = new Set([
  '22007',
  '22008',
  '22009',
  '22019',
  '2200C',
  '22025',
  '22P02',
]);

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.Authorization',
  'req.headers["x-registration-secret"]',
  'req.headers["x-dashboard-secret"]',
  'req.headers["x-wake-reply-token"]',
  'req.headers["x-wake-sender"]',
  'headers.authorization',
  'headers["x-registration-secret"]',
  'headers["x-dashboard-secret"]',
  'headers["x-wake-reply-token"]',
  'headers["x-wake-sender"]',
];

const CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '57014',
  '57P01',
  '57P02',
  '57P03',
]);
const UNAVAILABLE_MESSAGES = [
  'timeout exceeded when trying to connect',
  'timeout expired',
  'connection terminated',
  'query read timeout',
  'server closed the connection unexpectedly',
  'the database system is shutting down',
  'the database system is starting up',
];

// The routes a per-thread reply token can reach (#93, #322): its own thread's
// answer, read and read receipt. Never the list (`GET /threads`) or the inbox,
// so the token stays scoped to the one thread it names. Matched against the path
// alone and anchored: `request.url` carries the query string, so an unanchored
// test also matched `POST /messages?q=/threads/x/reply`.
const REPLY_TOKEN_ROUTES: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: 'POST', pattern: /^\/threads\/[^/?]+\/reply$/ },
  { method: 'GET', pattern: /^\/threads\/[^/?]+$/ },
  { method: 'POST', pattern: /^\/threads\/[^/?]+\/read$/ },
];

function replyTokenRoute(method: string, url: string): boolean {
  const path = url.split('?')[0];
  if (path === undefined) {
    return false;
  }
  return REPLY_TOKEN_ROUTES.some(
    (route) => route.method === method && route.pattern.test(path),
  );
}

declare module 'fastify' {
  interface FastifyRequest {
    agent: { id: string; name: string; kind: 'bot' | 'mcp' } | null;
  }

  interface FastifyInstance {
    migrationsReady: Promise<void>;
  }
}

export type BuildAppOptions = {
  logger?: boolean;
  max?: number;
  migrate?: boolean;
  logStream?: { write: (message: string) => void };
  registrationSecret?: string;
  dashboardSecret?: string;
  threadTtlHours?: number | null;
  doorbell?: DoorbellConfig | null;
  mcp?: McpConfig | null;
  senderVerifyUrl?: string;
  // A test injects its own verifier; the server always uses the loopback call.
  senderVerify?: SenderVerifier;
};

type RegisterBody = {
  name: string;
};

type MessageBody = {
  to: string;
  body: string;
};

type ReadBody = {
  ids: string[];
};

type InboxQuery = {
  unread?: string;
  limit?: string;
  after?: string;
};

type SearchQuery = {
  status?: string;
  from?: string;
  since?: string;
  until?: string;
  text?: string;
  box?: string;
  limit?: string;
  cursor?: string;
};

function headersForLog(headers: IncomingHttpHeaders): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const name = key.toLowerCase();
    copy[key] =
      name === 'authorization' ||
      name === 'x-registration-secret' ||
      name === 'x-dashboard-secret' ||
      name === 'x-wake-reply-token' ||
      name === 'x-wake-sender'
        ? '[Redacted]'
        : value;
  }
  return copy;
}

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /^Bearer ([A-Za-z0-9_-]{1,128})$/i.exec(header);
  return match?.[1];
}

function isSearchInputError(error: unknown): boolean {
  const code = pgField(error, 'code');
  return code !== undefined && SEARCH_INPUT_ERRORS.has(code);
}

function statusCodeOf(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const statusCode = error.statusCode;
    if (typeof statusCode === 'number') {
      return statusCode;
    }
  }
  return 500;
}

function isValidationError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'validation' in error &&
    error.validation !== undefined
  );
}

function requiredRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error('expected a row');
  }
  return row;
}

function requiredIsoTime(value: Date | string | null): string | null {
  return isoTime(value);
}

function searchLimit(value: string | undefined): number | undefined {
  if (value === undefined) {
    return DEFAULT_SEARCH_LIMIT;
  }
  if (!/^[1-9]\d{0,2}$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  if (parsed > MAX_SEARCH_LIMIT) {
    return undefined;
  }
  return parsed;
}

function parseSearchCursor(
  value: string | undefined,
): MessageCursor | null | undefined {
  if (value === undefined) {
    return null;
  }
  return decodeSearchCursor(value);
}

function filterTime(value: string | undefined): string | null | undefined {
  if (value === undefined) {
    return null;
  }
  return parseFilterTime(value);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

async function searchCursorAllowed(
  pool: Pool,
  agentId: string,
  cursor: MessageCursor,
): Promise<boolean> {
  const result = await pool.query<{
    time_matches: boolean;
    visible: boolean;
  }>(
    `SELECT date_trunc('milliseconds', m.created_at) = $2::timestamptz AS time_matches,
            (
              m.from_agent = $1::uuid
              OR EXISTS (
                SELECT 1
                FROM message_receipts r
                WHERE r.message_id = m.id
                  AND r.agent_id = $1::uuid
              )
            ) AS visible
     FROM messages m
     WHERE m.id = $3::uuid`,
    [agentId, cursor.createdAt, cursor.id],
  );
  const row = result.rows[0];
  return row !== undefined && row.time_matches === true && row.visible === true;
}

function unavailableMessage(error: object): boolean {
  if (!('message' in error) || typeof error.message !== 'string') {
    return false;
  }
  const message = error.message.toLowerCase();
  return UNAVAILABLE_MESSAGES.some((part) => message.includes(part));
}

export function isDatabaseUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = pgField(error, 'code');
  if (code !== undefined) {
    if (CONNECTION_ERRORS.has(code)) {
      return true;
    }
  } else if (unavailableMessage(error)) {
    return true;
  }
  if ('errors' in error && Array.isArray(error.errors)) {
    if (error.errors.some((item) => isDatabaseUnavailable(item))) {
      return true;
    }
  }
  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return isDatabaseUnavailable(error.cause);
  }
  return false;
}

function databaseUnavailableBody(): { error: 'database_unavailable' } {
  return { error: 'database_unavailable' };
}

function unavailableLog(error: unknown): { err: unknown; code?: string } {
  const code = pgField(error, 'code');
  if (code === undefined) {
    return { err: error };
  }
  return { err: error, code };
}

function registrationHeader(headers: IncomingHttpHeaders): string {
  const header = headers['x-registration-secret'];
  return typeof header === 'string' ? header : '';
}

export function buildApp(databaseUrl: string, options?: BuildAppOptions) {
  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
    max: options?.max ?? 10,
  });
  const logging = options?.logger === true || options?.logStream !== undefined;
  const registrationSecret = options?.registrationSecret;
  const mcp = options?.mcp ?? null;
  const dashboardSecret = options?.dashboardSecret;
  const doorbell = options?.doorbell ?? null;
  const verifySender =
    options?.senderVerify ??
    httpSenderVerifier(options?.senderVerifyUrl ?? DEFAULT_SENDER_VERIFY_URL);
  const threadTtlHours =
    options?.threadTtlHours === undefined
      ? DEFAULT_THREAD_TTL_HOURS
      : options.threadTtlHours;
  let migrated = options?.migrate === false;
  let migrationStopped = false;
  let wake: (() => void) | undefined;
  const checkedOut = new Set<PoolClient>();
  pool.on('acquire', (client) => {
    checkedOut.add(client);
  });
  pool.on('release', (_error, client) => {
    checkedOut.delete(client);
  });
  let resolveReady: () => void = () => {};
  const migrationsReady = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const app = Fastify({
    bodyLimit: BODY_LIMIT,
    ajv: {
      customOptions: {
        coerceTypes: false,
        removeAdditional: false,
      },
    },
    logger: logging
      ? {
          level: 'info',
          redact: REDACT_PATHS,
          serializers: {
            req(request) {
              const remotePort = request.socket?.remotePort;
              return {
                method: request.method,
                url: request.url,
                host: request.host,
                remoteAddress: request.ip,
                ...(typeof remotePort === 'number' ? { remotePort } : {}),
                headers: headersForLog(request.headers),
              };
            },
            err(error: FastifyError) {
              return {
                type: error.name,
                message: error.message.replace(
                  /Bearer\s+\S+/gi,
                  'Bearer [Redacted]',
                ),
                stack: error.stack ?? '',
              };
            },
          },
          ...(options?.logStream ? { stream: options.logStream } : {}),
        }
      : false,
  });

  app.decorate('migrationsReady', migrationsReady);
  app.decorateRequest('agent', null);

  pool.on('error', (error) => {
    app.log.error({ err: error }, 'idle database client error');
  });

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        wake = undefined;
        resolve();
      }, ms);
      timer.unref();
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  }

  async function runMigrations(): Promise<void> {
    if (options?.migrate === false) {
      resolveReady();
      return;
    }
    let delay = MIGRATION_RETRY_MIN_MS;
    while (!migrationStopped) {
      try {
        await migrate(pool);
        if (migrationStopped) {
          return;
        }
        migrated = true;
        resolveReady();
        return;
      } catch (error) {
        app.log.error(unavailableLog(error), 'migration failed; retrying');
      }
      if (migrationStopped) {
        return;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, MIGRATION_RETRY_MAX_MS);
    }
  }

  app.setSchemaErrorFormatter(() => new Error('invalid request'));

  app.setErrorHandler((error, _request, reply) => {
    if (isDatabaseUnavailable(error)) {
      app.log.error(unavailableLog(error), 'database unavailable');
      return reply.code(503).send(databaseUnavailableBody());
    }
    const statusCode = statusCodeOf(error);
    if (isValidationError(error) || statusCode === 400 || statusCode === 413) {
      const code = statusCode === 413 ? 413 : 400;
      return reply.code(code).send({ error: 'invalid request' });
    }
    if (statusCode === 401) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (statusCode === 404) {
      return reply.code(404).send({ error: 'not found' });
    }
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: 'invalid request' });
    }
    if (error instanceof Error) {
      app.log.error({ err: error }, 'request failed');
    } else {
      app.log.error('request failed');
    }
    return reply.code(500).send({ error: 'internal error' });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: 'not found' });
  });

  app.get('/health', async (_request, reply) => {
    if (!migrated) {
      return reply.code(503).send({ ok: false });
    }
    try {
      await pool.query('SELECT 1 AS ok');
      return { ok: true };
    } catch (error) {
      app.log.error(unavailableLog(error), 'database health check failed');
      return reply.code(503).send({ ok: false });
    }
  });

  app.post<{ Body: RegisterBody }>(
    '/agents',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: {
              type: 'string',
              minLength: 1,
              maxLength: 64,
              pattern: '^[A-Za-z0-9][A-Za-z0-9_-]*$',
            },
          },
        },
        response: {
          201: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'name', 'token'],
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              token: { type: 'string' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      if (
        registrationSecret !== undefined &&
        registrationSecret !== '' &&
        !secretsEqual(registrationSecret, registrationHeader(request.headers))
      ) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      if (request.body.name.toLowerCase() === MCP_AGENT_NAME) {
        // The public MCP identity is provisioned by the operator, never by the
        // open registration route, so its name is reserved.
        return reply.code(409).send({ error: 'name already registered' });
      }
      const token = generateToken();
      try {
        const result = await pool.query<{ id: string; name: string }>(
          `INSERT INTO agents (name, token_hash)
           VALUES ($1, $2)
           RETURNING id, name`,
          [request.body.name, hashToken(token)],
        );
        const row = requiredRow(result.rows);
        const body: RegisteredAgent = {
          id: row.id,
          name: row.name,
          token,
        };
        return reply.code(201).send(body);
      } catch (error) {
        if (
          pgField(error, 'code') === '23505' &&
          pgField(error, 'constraint') === 'agents_name_lower_idx'
        ) {
          return reply.code(409).send({ error: 'name already registered' });
        }
        if (isDatabaseUnavailable(error)) {
          app.log.error(unavailableLog(error), 'database unavailable');
          return reply.code(503).send(databaseUnavailableBody());
        }
        throw error;
      }
    },
  );

  app.register(async (agentRoutes) => {
    agentRoutes.addHook('onRequest', async (request, reply) => {
      const token = bearerToken(request.headers.authorization);
      if (token === undefined) {
        // A doorbell-woken bot holds a per-thread reply token, not an agent
        // token (#93), so the routes that token names may pass without a bearer.
        // Each one verifies the token against its own thread's hash; nothing
        // else runs unauthenticated.
        const header = request.headers['x-wake-reply-token'];
        const replyToken = Array.isArray(header) ? header[0] : header;
        if (
          replyToken !== undefined &&
          replyToken !== '' &&
          replyTokenRoute(request.method, request.url)
        ) {
          request.agent = null;
          return;
        }
        return reply.code(401).send({ error: 'unauthorized' });
      }
      let result;
      try {
        result = await pool.query<{ id: string; name: string; kind: string }>(
          `WITH expired AS (
             UPDATE agents
             SET pending_token_hash = NULL,
                 pending_expires_at = NULL
             WHERE pending_token_hash = $1
               AND pending_expires_at <= clock_timestamp()
             RETURNING id
           ),
           touched AS (
             UPDATE agents
             SET last_seen_at = clock_timestamp()
             WHERE (
                 (token_revoked = false AND token_hash = $1)
                 OR (
                   pending_token_hash = $1
                   AND pending_expires_at > clock_timestamp()
                 )
               )
               AND (
                 last_seen_at IS NULL
                 OR last_seen_at < clock_timestamp() - interval '10 seconds'
               )
             RETURNING id
           )
           SELECT agents.id, agents.name, agents.kind
           FROM agents
           LEFT JOIN touched ON false
           WHERE (
               (agents.token_revoked = false AND agents.token_hash = $1)
               OR (
                 agents.pending_token_hash = $1
                 AND agents.pending_expires_at > clock_timestamp()
               )
             )
             AND agents.id NOT IN (SELECT id FROM expired)`,
          [hashToken(token)],
        );
      } catch (error) {
        if (isDatabaseUnavailable(error)) {
          app.log.error(unavailableLog(error), 'database auth check failed');
          return reply.code(503).send(databaseUnavailableBody());
        }
        throw error;
      }
      const row = result.rows[0];
      if (row === undefined) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      request.agent = {
        id: row.id,
        name: row.name,
        kind: row.kind === 'mcp' ? 'mcp' : 'bot',
      };
    });

    agentRoutes.get(
      '/agents',
      {
        schema: {
          response: {
            200: {
              type: 'object',
              additionalProperties: false,
              required: ['agents'],
              properties: {
                agents: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['id', 'name', 'online', 'lastSeenAt', 'private'],
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      online: { type: 'boolean' },
                      lastSeenAt: { type: ['string', 'null'] },
                      private: { type: 'boolean' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async (request) => {
        const agent = caller(request);
        const result = await pool.query<{
          id: string;
          name: string;
          online: boolean;
          is_private: boolean;
          last_seen_at: Date | string | null;
        }>(
          `SELECT id,
                name,
                is_private,
                last_seen_at,
                (
                  last_seen_at IS NOT NULL
                  AND last_seen_at >= clock_timestamp() - $1::interval
                ) AS online
         FROM agents
         WHERE $2::boolean OR is_private = false
         ORDER BY name ASC`,
          [ONLINE_INTERVAL, agent.kind === 'bot'],
        );
        const agents: AgentSummary[] = result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          online: row.online,
          lastSeenAt: isoTime(row.last_seen_at),
          private: row.is_private,
        }));
        return { agents };
      },
    );

    agentRoutes.post<{ Body: MessageBody }>(
      '/messages',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['to', 'body'],
            properties: {
              to: { type: 'string', minLength: 1, maxLength: 64 },
              body: { type: 'string', minLength: 1, maxLength: MAX_BODY_BYTES },
            },
          },
          response: {
            201: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'wake'],
              properties: {
                id: { type: 'string' },
                wake: wakeReportSchema,
              },
            },
          },
        },
      },
      async (request, reply) => {
        const sender = caller(request);
        const { to, body } = request.body;
        if (
          body.includes('\0') ||
          Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES
        ) {
          return reply.code(400).send({ error: 'invalid request' });
        }
        const recipient = await resolveRecipient(pool, sender, to);
        if (!recipient.ok) {
          return reply.code(recipient.status).send({ error: recipient.error });
        }
        const recipientId = recipient.id;
        try {
          const result = await pool.query<{ id: string }>(
            `WITH inserted AS (
             INSERT INTO messages (from_agent, to_agent, body)
             VALUES ($1::uuid, $2::uuid, $3)
             RETURNING id, from_agent
           ),
           receipts AS (
             INSERT INTO message_receipts (message_id, agent_id)
             SELECT inserted.id, agents.id
             FROM inserted
             JOIN agents ON (
               ($2::uuid IS NOT NULL AND agents.id = $2::uuid)
               OR (
                 $2::uuid IS NULL
                 AND agents.id <> inserted.from_agent
                 AND ($4::boolean OR agents.is_private = false)
               )
             )
             RETURNING message_id
           )
           SELECT id FROM inserted`,
            [sender.id, recipientId, body, sender.kind === 'bot'],
          );
          const row = requiredRow(result.rows);
          const wake = await notifyMessage(
            pool,
            doorbell,
            {
              messageId: row.id,
              from: sender.name,
              fromKind: sender.kind,
              senderHeader: senderProofFor(
                doorbell,
                sender,
                request.headers['x-wake-sender'],
                request.log,
              ),
              body,
              event: 'message',
              threadId: null,
            },
            request.log,
          );
          const payload: SentMessage = { id: row.id, wake };
          return reply.code(201).send(payload);
        } catch (error) {
          if (pgField(error, 'code') === '23503') {
            return reply.code(404).send({ error: 'recipient not found' });
          }
          if (pgField(error, 'code') === '23514') {
            return reply.code(400).send({ error: 'invalid request' });
          }
          throw error;
        }
      },
    );

    agentRoutes.get<{ Params: { id: string } }>(
      '/messages/:id/deliveries',
      {
        schema: {
          params: {
            type: 'object',
            additionalProperties: false,
            required: ['id'],
            properties: {
              id: { type: 'string', pattern: UUID_PATTERN },
            },
          },
          response: {
            200: {
              type: 'object',
              additionalProperties: false,
              required: ['messageId', 'deliveries'],
              properties: {
                messageId: { type: 'string' },
                deliveries: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: [
                      'agent',
                      'delivered',
                      'reason',
                      'attempts',
                      'status',
                      'at',
                    ],
                    properties: {
                      agent: { type: 'string' },
                      delivered: { type: 'boolean' },
                      reason: wakeDeliveryReasonSchema,
                      attempts: { type: 'integer' },
                      status: { type: ['integer', 'null'] },
                      at: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const agent = caller(request);
        // Only the sender may ask what happened to its own message. A message
        // that is not the caller's answers exactly like one that does not
        // exist, so the route cannot be used to probe message ids.
        const owned = await pool.query(
          'SELECT 1 FROM messages WHERE id = $1::uuid AND from_agent = $2::uuid',
          [request.params.id, agent.id],
        );
        if (owned.rowCount === 0) {
          return reply.code(404).send({ error: 'not found' });
        }
        const result = await pool.query<{
          name: string;
          delivered: boolean;
          reason: string | null;
          attempts: number;
          status: number | null;
          updated_at: Date | string;
        }>(
          `SELECT a.name,
                  d.delivered,
                  d.reason,
                  d.attempts,
                  d.status,
                  d.updated_at
           FROM wake_deliveries d
           JOIN agents a ON a.id = d.agent_id
           WHERE d.message_id = $1::uuid
           ORDER BY a.name ASC`,
          [request.params.id],
        );
        const payload: MessageDeliveries = {
          messageId: request.params.id,
          deliveries: result.rows.map((row) => ({
            agent: row.name,
            delivered: row.delivered,
            reason:
              row.reason as MessageDeliveries['deliveries'][number]['reason'],
            attempts: row.attempts,
            status: row.status,
            at: isoTime(row.updated_at) ?? '',
          })),
        };
        return payload;
      },
    );

    agentRoutes.get<{ Querystring: InboxQuery }>(
      '/inbox',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              unread: { type: 'string', enum: ['true', 'false'] },
              limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
              after: { type: 'string', minLength: 1, maxLength: 80 },
            },
          },
          response: {
            200: {
              type: 'object',
              additionalProperties: false,
              required: ['messages', 'next'],
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: [
                      'id',
                      'from',
                      'to',
                      'body',
                      'createdAt',
                      'readAt',
                      'threadId',
                    ],
                    properties: {
                      id: { type: 'string' },
                      from: { type: 'string' },
                      to: { type: 'string' },
                      body: { type: 'string' },
                      createdAt: { type: 'string' },
                      readAt: { type: ['string', 'null'] },
                      threadId: { type: ['string', 'null'] },
                    },
                  },
                },
                next: { type: ['string', 'null'] },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const agent = caller(request);
        const limit = inboxLimit(request.query.limit);
        const cursor = parseCursor(request.query.after);
        if (limit === undefined || cursor === undefined) {
          return reply.code(400).send({ error: 'invalid request' });
        }
        return readInbox(pool, agent.id, {
          unreadOnly: request.query.unread === 'true',
          cursor,
          limit,
        });
      },
    );

    agentRoutes.get<{ Querystring: SearchQuery }>(
      '/messages/search',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              status: { type: 'string', enum: ['unread', 'read', 'all'] },
              from: {
                type: 'string',
                minLength: 1,
                maxLength: 64,
                pattern: '^[A-Za-z0-9][A-Za-z0-9_-]*$',
              },
              since: { type: 'string', minLength: 1, maxLength: 40 },
              until: { type: 'string', minLength: 1, maxLength: 40 },
              text: { type: 'string', minLength: 1 },
              box: { type: 'string', enum: ['received', 'sent'] },
              limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
              cursor: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
          response: {
            200: {
              type: 'object',
              additionalProperties: false,
              required: ['messages', 'next'],
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: [
                      'id',
                      'from',
                      'to',
                      'body',
                      'createdAt',
                      'readAt',
                      'threadId',
                    ],
                    properties: {
                      id: { type: 'string' },
                      from: { type: 'string' },
                      to: { type: 'string' },
                      body: { type: 'string' },
                      createdAt: { type: 'string' },
                      readAt: { type: ['string', 'null'] },
                      threadId: { type: ['string', 'null'] },
                    },
                  },
                },
                next: { type: ['string', 'null'] },
              },
            },
          },
        },
      },
      async (request, reply) => {
        const agent = caller(request);
        const limit = searchLimit(request.query.limit);
        const cursor = parseSearchCursor(request.query.cursor);
        const since = filterTime(request.query.since);
        const until = filterTime(request.query.until);
        const text = request.query.text;
        if (
          text !== undefined &&
          Buffer.byteLength(text, 'utf8') > MAX_SEARCH_TEXT_BYTES
        ) {
          return reply.code(400).send({
            error: `text must be 1 to ${MAX_SEARCH_TEXT_BYTES} bytes and must not contain NUL`,
          });
        }
        if (
          limit === undefined ||
          cursor === undefined ||
          since === undefined ||
          until === undefined ||
          (text !== undefined && text.includes('\0'))
        ) {
          return reply.code(400).send({ error: 'invalid request' });
        }
        const status = request.query.status ?? 'unread';
        const box = request.query.box ?? 'received';
        if (box !== 'received' && box !== 'sent') {
          return reply.code(400).send({ error: 'invalid request' });
        }
        const visibility =
          box === 'sent'
            ? 'm.from_agent = $1::uuid'
            : 'own.agent_id IS NOT NULL';
        try {
          if (cursor !== null) {
            const allowed = await searchCursorAllowed(pool, agent.id, cursor);
            if (!allowed) {
              return reply.code(400).send({ error: 'invalid request' });
            }
          }
          const result = await pool.query<{
            id: string;
            from_name: string;
            to_name: string;
            body: string;
            created_at: Date | string;
            read_at: Date | string | null;
            thread_id: string | null;
          }>(
            `SELECT m.id,
                    sender.name AS from_name,
                    CASE
                      WHEN m.to_agent IS NULL THEN '*'
                      ELSE recipient.name
                    END AS to_name,
                    m.body,
                    date_trunc('milliseconds', m.created_at) AS created_at,
                    CASE
                      WHEN $2::text = 'received' THEN own.read_at
                      WHEN m.to_agent IS NOT NULL THEN dest.read_at
                      ELSE (
                        SELECT max(broadcast.read_at)
                        FROM message_receipts broadcast
                        WHERE broadcast.message_id = m.id
                        HAVING bool_and(broadcast.read_at IS NOT NULL)
                      )
                    END AS read_at,
                    m.thread_id
             FROM messages m
             JOIN agents sender ON sender.id = m.from_agent
             LEFT JOIN agents recipient ON recipient.id = m.to_agent
             LEFT JOIN message_receipts own
               ON own.message_id = m.id
              AND own.agent_id = $1::uuid
             LEFT JOIN message_receipts dest
               ON dest.message_id = m.id
              AND dest.agent_id = m.to_agent
             WHERE ${visibility}
               AND (
                 $3::text = 'all'
                 OR (
                   $2::text = 'received'
                   AND (
                     ($3::text = 'unread' AND own.read_at IS NULL)
                     OR ($3::text = 'read' AND own.read_at IS NOT NULL)
                   )
                 )
                 OR (
                   $2::text = 'sent'
                   AND (
                     (
                       $3::text = 'unread'
                       AND (
                         NOT EXISTS (
                           SELECT 1
                           FROM message_receipts sent_any
                           WHERE sent_any.message_id = m.id
                         )
                         OR EXISTS (
                           SELECT 1
                           FROM message_receipts sent_unread
                           WHERE sent_unread.message_id = m.id
                             AND sent_unread.read_at IS NULL
                         )
                       )
                     )
                     OR (
                       $3::text = 'read'
                       AND EXISTS (
                         SELECT 1
                         FROM message_receipts sent_read
                         WHERE sent_read.message_id = m.id
                       )
                       AND NOT EXISTS (
                         SELECT 1
                         FROM message_receipts sent_unread
                         WHERE sent_unread.message_id = m.id
                           AND sent_unread.read_at IS NULL
                       )
                     )
                   )
                 )
               )
               AND ($4::text IS NULL OR lower(sender.name) = lower($4))
               AND (
                 $5::timestamptz IS NULL
                 OR date_trunc('milliseconds', m.created_at) >= $5::timestamptz
               )
               AND (
                 $6::timestamptz IS NULL
                 OR date_trunc('milliseconds', m.created_at) <= $6::timestamptz
               )
               AND (
                 $7::text IS NULL
                 OR m.body ILIKE ('%' || $7 || '%') ESCAPE '\\'
               )
               AND (
                 $8::timestamptz IS NULL
                 OR (
                   date_trunc('milliseconds', m.created_at),
                   m.id
                 ) > ($8::timestamptz, $9::uuid)
               )
             ORDER BY date_trunc('milliseconds', m.created_at) ASC, m.id ASC
             LIMIT $10`,
            [
              agent.id,
              box,
              status,
              request.query.from ?? null,
              since,
              until,
              text === undefined ? null : escapeLike(text),
              cursor?.createdAt ?? null,
              cursor?.id ?? null,
              limit + 1,
            ],
          );
          const hasMore = result.rows.length > limit;
          const pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;
          const messages: InboxMessage[] = pageRows.map((row) => ({
            id: row.id,
            from: row.from_name,
            to: row.to_name,
            body: row.body,
            createdAt: isoTime(row.created_at) ?? '',
            readAt: isoTime(row.read_at),
            threadId: row.thread_id,
          }));
          const last = messages[messages.length - 1];
          const page: InboxPage = {
            messages,
            next:
              hasMore && last !== undefined
                ? encodeSearchCursor(last.createdAt, last.id)
                : null,
          };
          return page;
        } catch (error) {
          if (isDatabaseUnavailable(error)) {
            app.log.error(unavailableLog(error), 'database unavailable');
            return reply.code(503).send(databaseUnavailableBody());
          }
          if (isSearchInputError(error)) {
            return reply.code(400).send({ error: 'invalid request' });
          }
          throw error;
        }
      },
    );

    agentRoutes.post<{ Body: ReadBody }>(
      '/inbox/read',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['ids'],
            properties: {
              ids: {
                type: 'array',
                maxItems: MAX_READ_IDS,
                items: {
                  type: 'string',
                  minLength: 36,
                  maxLength: 36,
                  pattern: UUID_PATTERN,
                },
              },
            },
          },
          response: {
            200: {
              type: 'object',
              additionalProperties: false,
              required: ['read', 'marked'],
              properties: {
                read: {
                  type: 'array',
                  items: { type: 'string' },
                },
                marked: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['id', 'readAt'],
                    properties: {
                      id: { type: 'string' },
                      readAt: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async (request) => {
        const agent = caller(request);
        const result = await pool.query<{
          message_id: string;
          read_at: Date | string | null;
        }>(
          `WITH marked AS (
           UPDATE message_receipts
           SET read_at = COALESCE(read_at, clock_timestamp())
           WHERE agent_id = $1::uuid
             AND message_id IN (
               SELECT value::uuid FROM unnest($2::text[]) AS value
             )
           RETURNING message_id, read_at
         ), bumped AS (
           UPDATE thread_participants tp
           SET last_read_seq = GREATEST(
             tp.last_read_seq,
             (
               SELECT max(m.thread_seq)
               FROM messages m
               JOIN marked ON marked.message_id = m.id
               WHERE m.thread_id = tp.thread_id
                 AND m.thread_seq IS NOT NULL
             )
           )
           WHERE tp.agent_id = $1::uuid
             AND tp.thread_id IN (
               SELECT m.thread_id
               FROM messages m
               JOIN marked ON marked.message_id = m.id
               WHERE m.thread_id IS NOT NULL
             )
           RETURNING tp.thread_id
         )
         SELECT message_id, read_at FROM marked`,
          [agent.id, request.body.ids],
        );
        const byId = new Map(
          result.rows.map((row) => [row.message_id.toLowerCase(), row]),
        );
        const marked = request.body.ids.flatMap((id) => {
          const row = byId.get(id.toLowerCase());
          if (row === undefined) {
            return [];
          }
          return [{ id: row.message_id, readAt: requiredIsoTime(row.read_at) }];
        });
        const body: ReadReceipt = {
          read: marked.map((item) => item.id),
          marked,
        };
        return body;
      },
    );
    registerThreadRoutes(agentRoutes, pool, {
      ttlHours: threadTtlHours,
      doorbell,
    });
    if (mcp !== null) {
      // Inside the agent plugin on purpose: /mcp reuses the agent bearer auth,
      // then narrows it to the one mcp identity.
      registerMcpRoutes({
        server: app,
        routes: agentRoutes,
        pool,
        config: mcp,
      });
    }
  });

  registerMintRoute(app, pool, {
    ttlHours: threadTtlHours,
    doorbell,
    verifySender,
  });

  registerOperatorRoutes(
    app,
    pool,
    registrationSecret === undefined ? {} : { registrationSecret },
  );

  registerDashboardRoutes(app, pool, ONLINE_INTERVAL, dashboardSecret);

  const migrationTask = runMigrations();

  app.addHook('onClose', async () => {
    migrationStopped = true;
    wake?.();
    const active = [...checkedOut];
    await Promise.all(
      active.map(async (client) => {
        client.on('error', () => undefined);
        await client.end();
      }),
    );
    await migrationTask;
    await pool.end();
  });

  return app;
}

export function parseHost(value: string | undefined): string {
  if (value === undefined || value === '') {
    return '127.0.0.1';
  }
  return value;
}

export function parsePort(value: string | undefined): number {
  const raw = value ?? '3001';
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 65535) {
    throw new Error(
      `Invalid PORT ${JSON.stringify(value)}: expected an integer from 1 to 65535`,
    );
  }
  return Number(raw);
}
