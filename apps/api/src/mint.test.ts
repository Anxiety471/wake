import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { buildApp } from './app.js';
import { parseDoorbell } from './doorbell.js';
import {
  httpSenderVerifier,
  SenderVerifyUnavailable,
  type SenderVerifier,
} from './sender-verify.js';
import { assertTestDatabaseUrl } from './test-helpers/test-database.js';
import type {
  MintedThread,
  RegisteredAgent,
  ThreadDetail,
  ThreadReply,
} from '@wake/shared';

const databaseUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);

const SENDER_BOT_ID = 'bot-alpha';
const RECIPIENT_BOT_ID = 'bot-beta';
const GOOD_TOKEN = 'proof-token';

// A doorbell recorder: the control POST /threads proves a ring lands here, and
// the mint tests prove the mint route sends none.
const rung: string[] = [];
const doorbell: Server = createServer((request, response) => {
  rung.push(request.url ?? '');
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end('{"ok":true}');
});

let app: ReturnType<typeof buildApp>;
const admin = new Client({ connectionString: databaseUrl });

function config() {
  const port = (doorbell.address() as AddressInfo).port;
  return parseDoorbell({
    WAKE_DOORBELL_URL: 'http://127.0.0.1:' + String(port) + '/api/v1/bots',
    WAKE_DOORBELL_BOTS: JSON.stringify({
      alpha: { botId: SENDER_BOT_ID, secret: 'alpha-secret-0123456789' },
      beta: { botId: RECIPIENT_BOT_ID, secret: 'beta-secret-0123456789' },
    }),
  });
}

function appWith(senderVerify: SenderVerifier) {
  const doorbellConfig = config();
  if (doorbellConfig === null) {
    throw new Error('expected a doorbell config');
  }
  return buildApp(databaseUrl, {
    doorbell: doorbellConfig,
    senderVerify,
  });
}

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    doorbell.listen(0, '127.0.0.1', resolve),
  );
  await admin.connect();
  app = appWith(async ({ botId, token }) =>
    token === GOOD_TOKEN ? botId : null,
  );
  await app.ready();
  await app.migrationsReady;
});

beforeEach(async () => {
  await admin.query('TRUNCATE agents CASCADE');
  rung.length = 0;
});

afterAll(async () => {
  await app.close();
  await admin.end();
  await new Promise<void>((resolve) => doorbell.close(() => resolve()));
});

async function register(name: string): Promise<RegisteredAgent> {
  const response = await app.inject({
    method: 'POST',
    url: '/agents',
    payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

function proof(botId = SENDER_BOT_ID): { 'x-wake-sender': string } {
  return { 'x-wake-sender': botId + ':' + GOOD_TOKEN };
}

async function mint(
  payload: { to: string; body: string },
  headers: Record<string, string> = proof(),
) {
  return app.inject({
    method: 'POST',
    url: '/threads/mint',
    headers,
    payload,
  });
}

test('a proven sender mints a thread whose token answers it', async () => {
  const alpha = await register('alpha');
  await register('beta');

  const response = await mint({ to: 'beta', body: 'ping' });
  expect(response.statusCode).toBe(201);
  const created: MintedThread = response.json();
  expect(created.threadId).toMatch(/^[0-9a-f-]{36}$/);
  expect(created.seq).toBe(1);
  expect(created.replyToken.length).toBeGreaterThanOrEqual(16);
  expect(created.replyToken).not.toContain(' ');
  // The mint only records the thread: the caller delivers its own wake.
  expect(rung).toEqual([]);

  const answered = await app.inject({
    method: 'POST',
    url: '/threads/' + created.threadId + '/reply',
    headers: { 'x-wake-reply-token': created.replyToken },
    payload: { body: 'pong' },
  });
  expect(answered.statusCode).toBe(201);
  const reply: ThreadReply = answered.json();
  expect(reply.seq).toBe(2);
  // The answer rings the asker, which is the doorbell working, not the mint.
  expect(rung).toEqual(['/api/v1/bots/' + SENDER_BOT_ID + '/webhook']);

  const seen = await app.inject({
    method: 'GET',
    url: '/threads/' + created.threadId,
    headers: { authorization: 'Bearer ' + alpha.token },
  });
  expect(seen.statusCode).toBe(200);
  const detail: ThreadDetail = seen.json();
  expect(detail.kind).toBe('thread');
  expect(detail.participants).toEqual([{ name: 'alpha' }, { name: 'beta' }]);
  expect(detail.messages.map((message) => message.body)).toEqual([
    'ping',
    'pong',
  ]);

  // The control proves the recorder sees an ordinary ask's ring too.
  rung.length = 0;
  const control = await app.inject({
    method: 'POST',
    url: '/threads',
    headers: { authorization: 'Bearer ' + alpha.token },
    payload: { to: 'beta', body: 'ping again' },
  });
  expect(control.statusCode).toBe(201);
  expect(rung).toHaveLength(1);
  expect(rung[0]).toBe('/api/v1/bots/' + RECIPIENT_BOT_ID + '/webhook');
});

test('a caller with no proof, a bad proof, or no bot is refused', async () => {
  await register('alpha');
  await register('beta');

  expect((await mint({ to: 'beta', body: 'ping' }, {})).statusCode).toBe(401);
  expect(
    (
      await mint(
        { to: 'beta', body: 'ping' },
        { 'x-wake-sender': 'no-colon-here' },
      )
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await mint(
        { to: 'beta', body: 'ping' },
        { 'x-wake-sender': SENDER_BOT_ID + ':wrong-token' },
      )
    ).statusCode,
  ).toBe(401);
  // Rakazo can prove this bot id, but the doorbell targets do not name it, so
  // this API has no agent to open a thread for.
  expect(
    (await mint({ to: 'beta', body: 'ping' }, proof('bot-unknown'))).statusCode,
  ).toBe(403);
  expect(rung).toEqual([]);
});

test('a verifier that cannot answer is 503, never a refusal', async () => {
  await register('alpha');
  await register('beta');
  const unavailable = appWith(async () => {
    throw new SenderVerifyUnavailable('down');
  });
  await unavailable.ready();
  await unavailable.migrationsReady;
  try {
    const response = await unavailable.inject({
      method: 'POST',
      url: '/threads/mint',
      headers: proof(),
      payload: { to: 'beta', body: 'ping' },
    });
    expect(response.statusCode).toBe(503);
  } finally {
    await unavailable.close();
  }
});

test('the route validates its body and its recipient', async () => {
  await register('alpha');
  await register('beta');

  expect((await mint({ to: 'nobody', body: 'ping' })).statusCode).toBe(404);
  expect((await mint({ to: '*', body: 'ping' })).statusCode).toBe(400);
  expect((await mint({ to: 'alpha', body: 'ping' })).statusCode).toBe(400);
  expect((await mint({ to: 'beta', body: 'x'.repeat(9000) })).statusCode).toBe(
    400,
  );
});

test('a bot that is not registered as an agent cannot mint', async () => {
  await register('beta');
  expect((await mint({ to: 'beta', body: 'ping' })).statusCode).toBe(403);
});

test('the mint cap is per sender and recipient', async () => {
  await register('alpha');
  await register('beta');
  const capped = appWith(async ({ botId, token }) =>
    token === GOOD_TOKEN ? botId : null,
  );
  await capped.ready();
  await capped.migrationsReady;
  try {
    for (let index = 0; index < 30; index += 1) {
      const response = await capped.inject({
        method: 'POST',
        url: '/threads/mint',
        headers: proof(),
        payload: { to: 'beta', body: 'ping ' + String(index) },
      });
      expect(response.statusCode).toBe(201);
    }
    const refused = await capped.inject({
      method: 'POST',
      url: '/threads/mint',
      headers: proof(),
      payload: { to: 'beta', body: 'one too many' },
    });
    expect(refused.statusCode).toBe(429);
    expect(rung).toEqual([]);
  } finally {
    await capped.close();
  }
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

test('the loopback reader tells a refusal apart from a broken reader', async () => {
  const statuses: Record<string, number> = {
    '/ok': 200,
    '/bad-claim': 400,
    '/refused': 401,
    '/not-there': 404,
    '/down': 503,
  };
  const reader = createServer((request, response) => {
    const status = statuses[request.url ?? ''] ?? 500;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(
      status === 200 ? '{"botId":"' + SENDER_BOT_ID + '"}' : '{"ok":false}',
    );
  });
  const base = 'http://127.0.0.1:' + String(await listen(reader));
  const outcome = async (path: string): Promise<string> => {
    try {
      const verified = await httpSenderVerifier(base + path)({
        botId: SENDER_BOT_ID,
        token: GOOD_TOKEN,
      });
      return verified === null ? 'refused' : 'verified';
    } catch (error) {
      if (error instanceof SenderVerifyUnavailable) {
        return 'unavailable';
      }
      throw error;
    }
  };
  try {
    expect(await outcome('/ok')).toBe('verified');
    expect(await outcome('/bad-claim')).toBe('refused');
    expect(await outcome('/refused')).toBe('refused');
    // A 404 is what the loopback reader answers a proxied request, so it and
    // every other status mean "not reachable as configured", never "bad proof".
    expect(await outcome('/not-there')).toBe('unavailable');
    expect(await outcome('/down')).toBe('unavailable');
  } finally {
    await new Promise<void>((resolve) => reader.close(() => resolve()));
  }
});

test('a redirect never carries the proof to the host it names', async () => {
  const hops: string[] = [];
  const sink = createServer((request, response) => {
    hops.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"botId":"' + SENDER_BOT_ID + '"}');
  });
  const sinkPort = await listen(sink);
  const redirect = createServer((request, response) => {
    hops.push(request.url ?? '');
    response.writeHead(307, {
      location:
        'http://127.0.0.1:' + String(sinkPort) + '/internal/wake-sender',
    });
    response.end();
  });
  const base = 'http://127.0.0.1:' + String(await listen(redirect));
  let caught: unknown;
  try {
    await httpSenderVerifier(base + '/internal/wake-sender')({
      botId: SENDER_BOT_ID,
      token: GOOD_TOKEN,
    });
  } catch (error) {
    caught = error;
  } finally {
    await new Promise<void>((resolve) => redirect.close(() => resolve()));
    await new Promise<void>((resolve) => sink.close(() => resolve()));
  }
  expect(caught).toBeInstanceOf(SenderVerifyUnavailable);
  // Only the redirecting reader was asked: a 307 keeps the body, so following
  // it would hand the proof to whichever host the header named.
  expect(hops).toHaveLength(1);
});
