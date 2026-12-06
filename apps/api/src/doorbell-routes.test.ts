import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { buildApp } from './app.js';
import { parseDoorbell } from './doorbell.js';
import { generateToken, hashToken } from './token.js';
import { assertTestDatabaseUrl } from './test-helpers/test-database.js';
import type {
  CreatedThread,
  InboxPage,
  RegisteredAgent,
  SentMessage,
  ThreadDetail,
  ThreadReply,
  WakeReport,
} from '@wake/shared';

const databaseUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);

const SECRET = 'wake-doorbell-secret-0123456789';

type StubRequest = {
  path: string;
  headers: Record<string, string>;
  body: string;
};

type StubReply = {
  status: number;
  body: string;
};

const requests: StubRequest[] = [];
let stubReply: StubReply = {
  status: 200,
  body: JSON.stringify({ ok: true, messageId: 'm', runId: 'r', seq: 1 }),
};

const stub = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const body = await request.text();
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    requests.push({
      path: new URL(request.url).pathname,
      headers,
      body,
    });
    return new Response(stubReply.body, {
      status: stubReply.status,
      headers: { 'content-type': 'application/json' },
    });
  },
});

function doorbell(agents: { name: string; botId: string }[]) {
  const bots: Record<string, { botId: string; secret: string }> = {};
  for (const agent of agents) {
    bots[agent.name] = { botId: agent.botId, secret: SECRET };
  }
  return parseDoorbell({
    WAKE_DOORBELL_BOTS: JSON.stringify(bots),
    WAKE_DOORBELL_URL: `http://127.0.0.1:${stub.port}/api/v1/bots`,
    WAKE_DOORBELL_TIMEOUT_MS: '500',
    // The cap is exercised on its own in doorbell.test.ts; these tests send
    // more than 30 messages to bob across the file.
    WAKE_DOORBELL_MAX_PER_HOUR: '0',
  });
}

// The mcp target lets the MCP caller's own proof name a bot this API would
// ring for it, so only the kind rule can keep that proof from being forwarded.
const config = doorbell([
  { name: 'alice', botId: 'cmwalice' },
  { name: 'bob', botId: 'cmwbob' },
  { name: 'carol', botId: 'cmwcarol' },
  { name: 'mcp', botId: 'cmwmcp' },
]);

const app = buildApp(databaseUrl, { doorbell: config });
const admin = new Client({ connectionString: databaseUrl });

beforeAll(async () => {
  await admin.connect();
  await app.ready();
  await app.migrationsReady;
});

beforeEach(async () => {
  await admin.query('TRUNCATE agents CASCADE');
  requests.length = 0;
  stubReply = {
    status: 200,
    body: JSON.stringify({ ok: true, messageId: 'm', runId: 'r', seq: 1 }),
  };
});

afterAll(async () => {
  await admin.end();
  await app.close();
  stub.stop(true);
});

function bearer(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

async function register(name: string): Promise<RegisteredAgent> {
  const response = await app.inject({
    method: 'POST',
    url: '/agents',
    payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

async function send(
  token: string,
  payload: { to: string; body: string },
): Promise<SentMessage> {
  const response = await app.inject({
    method: 'POST',
    url: '/messages',
    headers: bearer(token),
    payload,
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

async function ask(
  token: string,
  to: string,
  body: string,
  kind?: 'ask' | 'thread',
): Promise<CreatedThread> {
  const response = await app.inject({
    method: 'POST',
    url: '/threads',
    headers: bearer(token),
    payload: kind === undefined ? { to, body } : { to, body, kind },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

async function reply(
  token: string,
  threadId: string,
  body: string,
): Promise<ThreadReply> {
  const response = await app.inject({
    method: 'POST',
    url: `/threads/${threadId}/reply`,
    headers: bearer(token),
    payload: { body },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

async function inbox(token: string): Promise<InboxPage> {
  const response = await app.inject({
    method: 'GET',
    url: '/inbox',
    headers: bearer(token),
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}

function delivered(agent: string): WakeReport['deliveries'][number] {
  return { agent, delivered: true, reason: null, attempts: 1 };
}

async function deliveries(
  token: string,
  messageId: string,
): Promise<{ status: number; body: unknown }> {
  const response = await app.inject({
    method: 'GET',
    url: `/messages/${messageId}/deliveries`,
    headers: bearer(token),
  });
  return { status: response.statusCode, body: response.json() };
}

test('a sent message wakes the recipient through the doorbell', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const sent = await send(alice.token, { to: 'bob', body: 'hello bob' });
  expect(sent.wake).toEqual({
    enabled: true,
    deliveries: [delivered('bob')],
  });
  expect(requests).toHaveLength(1);
  const request = requests[0];
  expect(request?.path).toBe('/api/v1/bots/cmwbob/webhook');
  expect(request?.headers['authorization']).toBe(`Bearer ${SECRET}`);
  // The message row id is the idempotency key, so a retry cannot run the bot twice.
  expect(request?.headers['idempotency-key']).toBe(sent.id);
  expect(JSON.parse(request?.body ?? '')).toEqual({
    depth: 0,
    source: 'bot:alice',
    event: 'message',
    level: 'info',
    detail: 'hello bob',
    ref: '',
    time: expect.any(String),
    messageId: sent.id,
    threadId: null,
    replyToken: null,
    from: 'alice',
    to: 'bob',
  });
  const bobInbox = await inbox(bob.token);
  expect(bobInbox.messages.map((message) => message.id)).toEqual([sent.id]);
});

test('ignored:true is undelivered, and the message still lands', async () => {
  const alice = await register('alice');
  await register('bob');
  stubReply = {
    status: 200,
    body: JSON.stringify({ ok: true, ignored: true }),
  };
  const sent = await send(alice.token, { to: 'bob', body: 'anyone home' });
  expect(sent.wake).toEqual({
    enabled: true,
    deliveries: [
      { agent: 'bob', delivered: false, reason: 'no_routine', attempts: 1 },
    ],
  });
  expect(requests).toHaveLength(1);
});

test('a 5xx never fails the send, and is reported after the last attempt', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  stubReply = {
    status: 503,
    body: JSON.stringify({ error: 'Service unavailable' }),
  };
  const sent = await send(alice.token, { to: 'bob', body: 'still queued' });
  expect(sent.wake.deliveries[0]).toEqual({
    agent: 'bob',
    delivered: false,
    reason: 'server_error',
    attempts: 2,
  });
  expect(requests).toHaveLength(2);
  const bobInbox = await inbox(bob.token);
  expect(bobInbox.messages.map((message) => message.id)).toEqual([sent.id]);
});

test('a broadcast wakes every configured recipient once', async () => {
  const alice = await register('alice');
  await register('bob');
  await register('carol');
  const sent = await send(alice.token, { to: '*', body: 'all hands' });
  expect(sent.wake).toEqual({
    enabled: true,
    deliveries: [delivered('bob'), delivered('carol')],
  });
  expect(requests.map((request) => request.path).sort()).toEqual([
    '/api/v1/bots/cmwbob/webhook',
    '/api/v1/bots/cmwcarol/webhook',
  ]);
  expect(
    new Set(requests.map((request) => request.headers['idempotency-key'])),
  ).toEqual(new Set([sent.id]));
});

test('an ask wakes the recipient with an api-thread ref and the API reply route', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const thread = await ask(alice.token, 'bob', 'why is CI red?');
  expect(thread.wake).toEqual({
    enabled: true,
    deliveries: [delivered('bob')],
  });
  expect(requests).toHaveLength(1);
  const payload = JSON.parse(requests[0]?.body ?? '');
  expect(payload).toMatchObject({
    event: 'request',
    // Not the CLI's `thread:` prefix: a routine that routes on it would run
    // `wake --reply`, which cannot read this API's store (issue #96).
    ref: `api-thread:${thread.threadId}`,
    threadId: thread.threadId,
    messageId: thread.messageId,
    from: 'alice',
    to: 'bob',
  });
  expect(payload.detail).toContain(`POST /threads/${thread.threadId}/reply`);
  expect(payload.detail).not.toContain('wake --reply');
  expect(payload.depth).toBe(0);
  expect(requests[0]?.headers['idempotency-key']).toBe(thread.messageId);

  // The hint is only honest if the route it names answers the recipient: the
  // bot's own agent token, not the CLI and not the asker's identity.
  const answer = await reply(bob.token, thread.threadId, 'because billing');
  expect(answer.seq).toBe(2);
});

test('a reply wakes the asker', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const thread = await ask(alice.token, 'bob', 'question');
  requests.length = 0;
  const answer = await reply(bob.token, thread.threadId, 'because billing');
  expect(answer.wake).toEqual({
    enabled: true,
    deliveries: [delivered('alice')],
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.path).toBe('/api/v1/bots/cmwalice/webhook');
  const payload = JSON.parse(requests[0]?.body ?? '');
  expect(payload).toMatchObject({
    depth: 0,
    event: 'reply',
    // Informational: no thread ref, so a ref-routing receiver cannot try to
    // answer an answer.
    ref: '',
    from: 'bob',
    to: 'alice',
    // The asker cannot answer its own ask (409), so a reply carries the form
    // bin/wake sends the asker: `reply on thread <id>: <text>`.
    detail: `reply on thread ${thread.threadId}: because billing`,
  });
  expect(payload.detail).not.toContain('wake --reply');
  expect(requests[0]?.headers['idempotency-key']).toBe(answer.messageId);
});

// #93: the bot a doorbell wakes holds no agent token. The API mints one reply
// token when it opens the thread, keeps only the sha256, and ships the plaintext
// once in that bot's payload; the reply route accepts it for that thread, once.
async function askWithToken(
  token: string,
  to: string,
  body: string,
  kind?: 'ask' | 'thread',
): Promise<{ thread: CreatedThread; replyToken: string; detail: string }> {
  const before = requests.length;
  const thread = await ask(token, to, body, kind);
  const payload = JSON.parse(requests[before]?.body ?? '{}');
  return {
    thread,
    replyToken: String(payload.replyToken ?? ''),
    detail: String(payload.detail ?? ''),
  };
}

function replyWithToken(threadId: string, replyToken: string, body: string) {
  return app.inject({
    method: 'POST',
    url: `/threads/${threadId}/reply`,
    headers: { 'x-wake-reply-token': replyToken },
    payload: { body },
  });
}

test('the payload reply token answers its ask once, with no agent token', async () => {
  const alice = await register('alice');
  await register('bob');
  const { thread, replyToken, detail } = await askWithToken(
    alice.token,
    'bob',
    'are you there?',
  );
  expect(replyToken.length).toBeGreaterThan(20);
  // Top level, never in the text a routine logs.
  expect(detail).not.toContain(replyToken);

  const answered = await replyWithToken(thread.threadId, replyToken, 'yes');
  expect(answered.statusCode).toBe(201);
  const body: ThreadReply = answered.json();
  expect(body.seq).toBe(2);
  expect(body.status).toBe('answered');

  // The asker can read the answer in its own thread; the token was a credential,
  // not a second store.
  const read = await app.inject({
    method: 'GET',
    url: `/threads/${thread.threadId}`,
    headers: bearer(alice.token),
  });
  expect(read.statusCode).toBe(200);
});

test('a reply token answers once: a replay meets the answered thread', async () => {
  const alice = await register('alice');
  await register('bob');
  const { thread, replyToken } = await askWithToken(
    alice.token,
    'bob',
    'once?',
  );
  expect(
    (await replyWithToken(thread.threadId, replyToken, 'first')).statusCode,
  ).toBe(201);
  const replay = await replyWithToken(thread.threadId, replyToken, 'second');
  expect(replay.statusCode).toBe(409);
  expect(replay.json().error).toBe('thread already answered');
});

test('a reply token is refused for a different thread', async () => {
  const alice = await register('alice');
  await register('bob');
  const first = await askWithToken(alice.token, 'bob', 'one?');
  const second = await askWithToken(alice.token, 'bob', 'two?');
  const wrong = await replyWithToken(
    second.thread.threadId,
    first.replyToken,
    'not yours',
  );
  expect(wrong.statusCode).toBe(401);
  expect(wrong.json().error).toBe('invalid reply token');
  // The thread it was minted for is untouched and still answerable.
  expect(
    (await replyWithToken(first.thread.threadId, first.replyToken, 'mine'))
      .statusCode,
  ).toBe(201);
});

test('a reply token past its expiry is refused', async () => {
  const alice = await register('alice');
  await register('bob');
  const { thread, replyToken } = await askWithToken(
    alice.token,
    'bob',
    'still there?',
  );
  await admin.query(
    `UPDATE threads
        SET reply_token_expires_at = clock_timestamp() - interval '1 minute'
      WHERE id = $1::uuid`,
    [thread.threadId],
  );
  const late = await replyWithToken(thread.threadId, replyToken, 'late');
  expect(late.statusCode).toBe(401);
  expect(late.json().error).toBe('reply token expired');
});

function readWithToken(threadId: string, replyToken: string) {
  return app.inject({
    method: 'GET',
    url: `/threads/${threadId}`,
    headers: { 'x-wake-reply-token': replyToken },
  });
}

function readReceiptWithToken(
  threadId: string,
  replyToken: string,
  seq: number,
) {
  return app.inject({
    method: 'POST',
    url: `/threads/${threadId}/read`,
    headers: { 'x-wake-reply-token': replyToken },
    payload: { seq },
  });
}

// #322: the token answers its thread, so it also reads that thread. Reading must not
// spend it: a bot reads the ask, then answers it.
test('a reply token reads its own thread without spending itself', async () => {
  const alice = await register('alice');
  await register('bob');
  const { thread, replyToken } = await askWithToken(
    alice.token,
    'bob',
    'what happened?',
  );
  const read = await readWithToken(thread.threadId, replyToken);
  expect(read.statusCode).toBe(200);
  const detail: ThreadDetail = read.json();
  expect(detail.id).toBe(thread.threadId);
  expect(detail.createdBy).toBe('alice');
  expect(detail.status).toBe('open');
  expect(detail.messages.map((message) => message.body)).toEqual([
    'what happened?',
  ]);
  expect(
    detail.participants.map((participant) => participant.name).sort(),
  ).toEqual(['alice', 'bob']);
  // Not spent: the same token still answers.
  expect(
    (await replyWithToken(thread.threadId, replyToken, 'the answer'))
      .statusCode,
  ).toBe(201);
  // And the answer is what spends it.
  const after = await readWithToken(thread.threadId, replyToken);
  expect(after.statusCode).toBe(401);
  expect(after.json().error).toBe('invalid reply token');
});

test('a reply token reads no thread but the one it names', async () => {
  const alice = await register('alice');
  await register('bob');
  const first = await askWithToken(alice.token, 'bob', 'one?');
  const second = await askWithToken(alice.token, 'bob', 'two?');
  const wrong = await readWithToken(second.thread.threadId, first.replyToken);
  expect(wrong.statusCode).toBe(401);
  expect(wrong.json().error).toBe('invalid reply token');
});

test('a reply token cannot list threads or reach any other route', async () => {
  const alice = await register('alice');
  await register('bob');
  const { replyToken } = await askWithToken(alice.token, 'bob', 'list me?');
  const list = await app.inject({
    method: 'GET',
    url: '/threads',
    headers: { 'x-wake-reply-token': replyToken },
  });
  expect(list.statusCode).toBe(401);
  expect(list.json().error).toBe('unauthorized');
  // The query string is not a path: the read exception is anchored to /threads/<id>,
  // so an inbox read that merely mentions one stays unauthenticated.
  const disguised = await app.inject({
    method: 'GET',
    url: '/inbox?q=/threads/00000000-0000-4000-8000-000000000000',
    headers: { 'x-wake-reply-token': replyToken },
  });
  expect(disguised.statusCode).toBe(401);
  expect(disguised.json().error).toBe('unauthorized');
});

test('a reply token marks its own thread read', async () => {
  const alice = await register('alice');
  await register('bob');
  const { thread, replyToken } = await askWithToken(
    alice.token,
    'bob',
    'read this',
  );
  const marked = await readReceiptWithToken(thread.threadId, replyToken, 1);
  expect(marked.statusCode).toBe(200);
  expect(marked.json()).toEqual({ threadId: thread.threadId, readSeq: 1 });
  const other = await askWithToken(alice.token, 'bob', 'not this');
  const wrong = await readReceiptWithToken(
    other.thread.threadId,
    replyToken,
    1,
  );
  expect(wrong.statusCode).toBe(401);
  expect(wrong.json().error).toBe('invalid reply token');
});

test('a query string that looks like the reply route is still unauthenticated', async () => {
  // request.url keeps the query string, so an unanchored match on it let
  // POST /messages?q=/threads/x/reply through with agent=null: a 500 from the
  // handler instead of a 401 from the hook.
  const bypass = await app.inject({
    method: 'POST',
    url: '/messages?q=/threads/abc/reply',
    headers: { 'x-wake-reply-token': 'not-a-real-token' },
    payload: { to: 'bob', body: 'hello' },
  });
  expect(bypass.statusCode).toBe(401);
  expect(bypass.json().error).toBe('unauthorized');
});

test('a recipient with no doorbell target is not rung and not reported', async () => {
  const alice = await register('alice');
  await register('dave');
  const sent = await send(alice.token, { to: 'dave', body: 'hello dave' });
  expect(sent.wake).toEqual({ enabled: true, deliveries: [] });
  expect(requests).toHaveLength(0);
});

test('with no doorbell configured a send still answers and rings nothing', async () => {
  const plain = buildApp(databaseUrl);
  try {
    await plain.ready();
    await plain.migrationsReady;
    const registration = await plain.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'alice' },
    });
    const alice: RegisteredAgent = registration.json();
    await plain.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'bob' },
    });
    const response = await plain.inject({
      method: 'POST',
      url: '/messages',
      headers: bearer(alice.token),
      payload: { to: 'bob', body: 'no doorbell' },
    });
    expect(response.statusCode).toBe(201);
    const sent: SentMessage = response.json();
    expect(sent.wake).toEqual({ enabled: false, deliveries: [] });
    expect(requests).toHaveLength(0);
    const none = await plain.inject({
      method: 'GET',
      url: `/messages/${sent.id}/deliveries`,
      headers: bearer(alice.token),
    });
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual({ messageId: sent.id, deliveries: [] });
  } finally {
    await plain.close();
  }
});

// Regression: POST /threads used to hold its pool client across the ring, so with
// every connection checked out the receipts query waited out the 2 s connect
// timeout, the ring was skipped, and the response reported `deliveries: []` as if
// bob had no target. One connection is the deterministic repro.
test('an ask rings the doorbell even when the pool has one connection', async () => {
  const single = buildApp(databaseUrl, { doorbell: config, max: 1 });
  try {
    await single.ready();
    await single.migrationsReady;
    const registration = await single.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'alice' },
    });
    const alice: RegisteredAgent = registration.json();
    await single.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'bob' },
    });
    requests.length = 0;
    const response = await single.inject({
      method: 'POST',
      url: '/threads',
      headers: bearer(alice.token),
      payload: { to: 'bob', body: 'are you there?' },
    });
    expect(response.statusCode).toBe(201);
    const thread: CreatedThread = response.json();
    expect(thread.wake).toEqual({
      enabled: true,
      deliveries: [delivered('bob')],
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe('/api/v1/bots/cmwbob/webhook');
    expect(requests[0]?.headers['idempotency-key']).toBe(thread.messageId);
  } finally {
    await single.close();
  }
});

test('the sender can read what the doorbell did, with status and attempts', async () => {
  const alice = await register('alice');
  await register('bob');
  const sent = await send(alice.token, { to: 'bob', body: 'did it land?' });
  const got = await deliveries(alice.token, sent.id);
  expect(got.status).toBe(200);
  expect(got.body).toEqual({
    messageId: sent.id,
    deliveries: [
      {
        agent: 'bob',
        delivered: true,
        reason: null,
        attempts: 1,
        status: 200,
        at: expect.any(String),
      },
    ],
  });
});

test('an undelivered wake is persisted with its reason and last status', async () => {
  stubReply = { status: 503, body: JSON.stringify({ error: 'unavailable' }) };
  const alice = await register('alice');
  await register('bob');
  const sent = await send(alice.token, { to: 'bob', body: 'still there?' });
  expect(sent.wake.deliveries[0]).toMatchObject({
    delivered: false,
    reason: 'server_error',
    attempts: 2,
  });
  const got = await deliveries(alice.token, sent.id);
  expect(got.body).toEqual({
    messageId: sent.id,
    deliveries: [
      {
        agent: 'bob',
        delivered: false,
        reason: 'server_error',
        attempts: 2,
        status: 503,
        at: expect.any(String),
      },
    ],
  });
});

test('delivery outcomes are private to the sender', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const sent = await send(alice.token, { to: 'bob', body: 'mine' });
  // A recipient asking about someone else's message gets the same answer as a
  // message that does not exist, so ids cannot be probed.
  const stranger = await deliveries(bob.token, sent.id);
  expect(stranger.status).toBe(404);
  expect(stranger.body).toEqual({ error: 'not found' });
  const missing = await deliveries(
    alice.token,
    '00000000-0000-4000-8000-000000000000',
  );
  expect(missing.status).toBe(404);
});

test('one sender exhausting the cap does not silence another sender', async () => {
  // The cap is 1 per sender and recipient: alice's wake spends alice's budget,
  // and carol waking the same bot must still ring. Keying on the recipient
  // alone made this a silent drop, not an error.
  const capped = buildApp(databaseUrl, {
    doorbell: parseDoorbell({
      WAKE_DOORBELL_BOTS: JSON.stringify({
        bob: { botId: 'cmwbob', secret: SECRET },
      }),
      WAKE_DOORBELL_URL: `http://127.0.0.1:${stub.port}/api/v1/bots`,
      WAKE_DOORBELL_TIMEOUT_MS: '500',
      WAKE_DOORBELL_MAX_PER_HOUR: '1',
    }),
  });
  try {
    await capped.ready();
    await capped.migrationsReady;
    await admin.query('TRUNCATE agents CASCADE');
    requests.length = 0;
    const people: Record<string, RegisteredAgent> = {};
    for (const name of ['alice', 'carol', 'bob']) {
      const response = await capped.inject({
        method: 'POST',
        url: '/agents',
        payload: { name },
      });
      expect(response.statusCode).toBe(201);
      people[name] = response.json<RegisteredAgent>();
    }
    const tokenOf = (name: string): string => {
      const agent = people[name];
      if (agent === undefined) {
        throw new Error(`missing agent ${name}`);
      }
      return agent.token;
    };
    const first = await capped.inject({
      method: 'POST',
      url: '/messages',
      headers: bearer(tokenOf('alice')),
      payload: { to: 'bob', body: 'from alice' },
    });
    expect(first.json<SentMessage>().wake.deliveries).toEqual([
      { agent: 'bob', delivered: true, reason: null, attempts: 1 },
    ]);
    const second = await capped.inject({
      method: 'POST',
      url: '/messages',
      headers: bearer(tokenOf('carol')),
      payload: { to: 'bob', body: 'from carol' },
    });
    expect(second.json<SentMessage>().wake.deliveries).toEqual([
      { agent: 'bob', delivered: true, reason: null, attempts: 1 },
    ]);
    expect(requests).toHaveLength(2);
    // Alice, spent, is refused without a request.
    const third = await capped.inject({
      method: 'POST',
      url: '/messages',
      headers: bearer(tokenOf('alice')),
      payload: { to: 'bob', body: 'from alice again' },
    });
    expect(third.json<SentMessage>().wake.deliveries).toEqual([
      { agent: 'bob', delivered: false, reason: 'rate_limited', attempts: 0 },
    ]);
    expect(requests).toHaveLength(2);
  } finally {
    await capped.close();
  }
});

// The public MCP identity is a row of kind 'mcp'; the operator route normally
// provisions it. These tests only need its bearer token, so insert it directly.
async function mcpIdentity(): Promise<string> {
  const token = generateToken();
  await admin.query(
    `INSERT INTO agents (name, token_hash, kind, is_private)
     VALUES ('mcp', $1, 'mcp', false)`,
    [hashToken(token)],
  );
  return token;
}

test('an MCP ask rings as agent:mcp, names it in fromAgent, and proves no bot', async () => {
  const token = await mcpIdentity();
  await register('bob');
  const created = await ask(token, 'bob', 'what is open?');
  expect(created.wake).toEqual({
    enabled: true,
    deliveries: [delivered('bob')],
  });
  expect(requests).toHaveLength(1);
  const request = requests[0];
  expect(request?.headers).not.toHaveProperty('x-wake-sender');
  const payload = JSON.parse(request?.body ?? '');
  expect(payload).toMatchObject({
    source: 'agent:mcp',
    fromAgent: 'mcp',
    from: 'mcp',
    to: 'bob',
    event: 'request',
  });
  expect(payload).not.toHaveProperty('fromBotId');
});

test('a bot ask relays the x-wake-sender header it sent', async () => {
  const alice = await register('alice');
  await register('bob');
  const response = await app.inject({
    method: 'POST',
    url: '/threads',
    headers: {
      ...bearer(alice.token),
      'x-wake-sender': 'cmwalice:sender-token-0123456789',
    },
    payload: { to: 'bob', body: 'proven ask' },
  });
  expect(response.statusCode).toBe(201);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers['x-wake-sender']).toBe(
    'cmwalice:sender-token-0123456789',
  );
  expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({
    source: 'bot:alice',
    from: 'alice',
  });
  expect(JSON.parse(requests[0]?.body ?? '')).not.toHaveProperty('fromAgent');
});

test('a bot ask without the header still stores the thread and reports the refusal', async () => {
  const alice = await register('alice');
  await register('bob');
  stubReply = {
    status: 401,
    body: JSON.stringify({ error: 'sender_unverified' }),
  };
  const created = await ask(alice.token, 'bob', 'no proof');
  expect(created.wake).toEqual({
    enabled: true,
    deliveries: [
      { agent: 'bob', delivered: false, reason: 'unauthorized', attempts: 1 },
    ],
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers).not.toHaveProperty('x-wake-sender');
});

test("POST /messages and the reply route forward a proof for the caller's own bot", async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const aliceProof = 'cmwalice:sender-token-0123456789';
  const sent = await app.inject({
    method: 'POST',
    url: '/messages',
    headers: { ...bearer(alice.token), 'x-wake-sender': aliceProof },
    payload: { to: 'bob', body: 'direct' },
  });
  expect(sent.statusCode).toBe(201);
  expect(requests[0]?.headers['x-wake-sender']).toBe(aliceProof);

  const thread = await ask(alice.token, 'bob', 'question');
  requests.length = 0;
  const bobProof = 'cmwbob:sender-token-0123456789';
  const answer = await app.inject({
    method: 'POST',
    url: `/threads/${thread.threadId}/reply`,
    headers: { ...bearer(bob.token), 'x-wake-sender': bobProof },
    payload: { body: 'answer' },
  });
  expect(answer.statusCode).toBe(201);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers['x-wake-sender']).toBe(bobProof);
  expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({
    source: 'bot:bob',
    event: 'reply',
  });
});

test('a proof naming another bot is dropped, and the message still lands', async () => {
  const alice = await register('alice');
  await register('bob');
  const created = await app.inject({
    method: 'POST',
    url: '/threads',
    headers: {
      ...bearer(alice.token),
      'x-wake-sender': 'cmwbob:sender-token-0123456789',
    },
    payload: { to: 'bob', body: 'borrowed proof' },
  });
  expect(created.statusCode).toBe(201);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers).not.toHaveProperty('x-wake-sender');
  expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({
    source: 'bot:alice',
  });
});

test('a reply proof naming the asker is dropped, not forwarded for bob', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const thread = await ask(alice.token, 'bob', 'question');
  requests.length = 0;
  const answer = await app.inject({
    method: 'POST',
    url: `/threads/${thread.threadId}/reply`,
    headers: {
      ...bearer(bob.token),
      'x-wake-sender': 'cmwalice:sender-token-0123456789',
    },
    payload: { body: 'answer' },
  });
  expect(answer.statusCode).toBe(201);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers).not.toHaveProperty('x-wake-sender');
});

test("an MCP caller's proof is never forwarded, even naming its own target", async () => {
  const token = await mcpIdentity();
  await register('bob');
  const created = await app.inject({
    method: 'POST',
    url: '/threads',
    headers: {
      ...bearer(token),
      'x-wake-sender': 'cmwmcp:sender-token-0123456789',
    },
    payload: { to: 'bob', body: 'mcp with a proof' },
  });
  expect(created.statusCode).toBe(201);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers).not.toHaveProperty('x-wake-sender');
  expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({
    source: 'agent:mcp',
    fromAgent: 'mcp',
  });
});

test("POST /messages drops a bot's proof that names another bot", async () => {
  const alice = await register('alice');
  await register('bob');
  const sent = await app.inject({
    method: 'POST',
    url: '/messages',
    headers: {
      ...bearer(alice.token),
      'x-wake-sender': 'cmwbob:sender-token-0123456789',
    },
    payload: { to: 'bob', body: 'borrowed proof, direct' },
  });
  expect(sent.statusCode).toBe(201);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers).not.toHaveProperty('x-wake-sender');
  expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({
    source: 'bot:alice',
    from: 'alice',
  });
});

test("POST /messages drops the MCP caller's proof, even naming its own target", async () => {
  const token = await mcpIdentity();
  await register('bob');
  const sent = await app.inject({
    method: 'POST',
    url: '/messages',
    headers: {
      ...bearer(token),
      'x-wake-sender': 'cmwmcp:sender-token-0123456789',
    },
    payload: { to: 'bob', body: 'mcp proof, direct' },
  });
  expect(sent.statusCode).toBe(201);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers).not.toHaveProperty('x-wake-sender');
  expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({
    source: 'agent:mcp',
    fromAgent: 'mcp',
  });
});

test('a dropped foreign proof is logged by reason, and its value never reaches the log', async () => {
  const lines: string[] = [];
  const logged = buildApp(databaseUrl, {
    doorbell: config,
    logStream: {
      write(message) {
        lines.push(message);
      },
    },
  });
  // The botId part and the token part are both secret-shaped strings, so the
  // test looks for the whole value, the token alone, and the botId alone.
  const proof = 'cmwbob:SENTINEL-FOREIGN-TOKEN-5e1f';
  try {
    await logged.ready();
    await logged.migrationsReady;
    const registerOn = async (name: string): Promise<RegisteredAgent> => {
      const response = await logged.inject({
        method: 'POST',
        url: '/agents',
        payload: { name },
      });
      expect(response.statusCode).toBe(201);
      return response.json<RegisteredAgent>();
    };
    const alice = await registerOn('alice');
    await registerOn('bob');
    const sent = await logged.inject({
      method: 'POST',
      url: '/messages',
      headers: { ...bearer(alice.token), 'x-wake-sender': proof },
      payload: { to: 'bob', body: 'foreign proof' },
    });
    expect(sent.statusCode).toBe(201);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers).not.toHaveProperty('x-wake-sender');

    const output = lines.join('\n');
    const drop = lines
      .filter((line) => line.includes('sender proof dropped'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(drop).toHaveLength(1);
    expect(drop[0]).toMatchObject({
      level: 30,
      reason: 'mismatch',
      caller: 'alice',
      callerKind: 'bot',
    });
    expect(output).toContain('incoming request');
    expect(output).not.toContain(proof);
    expect(output).not.toContain('SENTINEL-FOREIGN-TOKEN-5e1f');
    // The drop line names no part of the header. The delivery line that follows
    // does carry bob's own botId, a target field and not the proof, so the
    // botId check is limited to the drop line.
    expect(
      lines.find((line) => line.includes('sender proof dropped')),
    ).not.toContain('cmwbob');
  } finally {
    await logged.close();
  }
});

// #909: a reply used to wake the other side with no credential at all, so the
// side that had just been answered held none for a thread it was now part of.
test('a reply hands the answered side a token for its own turn', async () => {
  const alice = await register('alice');
  await await register('bob');
  const asked = await askWithToken(alice.token, 'bob', 'are you there?');
  expect(
    (await replyWithToken(asked.thread.threadId, asked.replyToken, 'yes'))
      .statusCode,
  ).toBe(201);

  const wake = JSON.parse(requests.at(-1)?.body ?? '{}');
  // The asker is woken with a credential for the thread it has just been
  // answered in, so it can read the answer without an agent token.
  expect(wake.event).toBe('reply');
  expect(wake.from).toBe('bob');
  expect(wake.to).toBe('alice');
  expect(typeof wake.replyToken).toBe('string');
  expect(wake.replyToken.length).toBeGreaterThan(20);
  // Never in the text a routine logs.
  expect(wake.detail).not.toContain(wake.replyToken);
  // An ask takes one answer, so its answer is not answerable: no ref, no hint.
  expect(wake.ref).toBe('');
  expect(wake.detail).toBe(`reply on thread ${asked.thread.threadId}: yes`);

  const read = await app.inject({
    method: 'GET',
    url: `/threads/${asked.thread.threadId}`,
    headers: { 'x-wake-reply-token': wake.replyToken },
  });
  expect(read.statusCode).toBe(200);
});

test('a token minted for the answered side cannot answer the ask again', async () => {
  const alice = await register('alice');
  await await register('bob');
  const asked = await askWithToken(alice.token, 'bob', 'once?');
  expect(
    (await replyWithToken(asked.thread.threadId, asked.replyToken, 'first'))
      .statusCode,
  ).toBe(201);

  // Replaying the token that was already spent says the thread is answered,
  // not that the credential is invalid: that is the honest reason.
  const replay = await replyWithToken(
    asked.thread.threadId,
    asked.replyToken,
    'second answer',
  );
  expect(replay.statusCode).toBe(409);
  expect(replay.json().error).toBe('thread already answered');

  // The fresh token belongs to the asker, and an asker cannot answer its own ask.
  const wake = JSON.parse(requests.at(-1)?.body ?? '{}');
  const ownAsk = await replyWithToken(
    asked.thread.threadId,
    String(wake.replyToken),
    'mine',
  );
  expect(ownAsk.statusCode).toBe(409);
  expect(ownAsk.json().error).toBe('the asker cannot answer its own ask');
});

test('a thread conversation keeps both sides able to answer, turn after turn', async () => {
  const alice = await register('alice');
  await await register('bob');
  const opened = await askWithToken(alice.token, 'bob', 'standup?', 'thread');

  expect(
    (await replyWithToken(opened.thread.threadId, opened.replyToken, 'yes'))
      .statusCode,
  ).toBe(201);
  const bobWake = JSON.parse(requests.at(-1)?.body ?? '{}');
  // A thread stays open, so this reply IS answerable and names its thread.
  expect(bobWake.ref).toBe(`api-thread:${opened.thread.threadId}`);
  expect(bobWake.detail).toContain(`thread ${opened.thread.threadId}`);
  expect(typeof bobWake.replyToken).toBe('string');

  const back = await replyWithToken(
    opened.thread.threadId,
    String(bobWake.replyToken),
    'on my way',
  );
  expect(back.statusCode).toBe(201);

  const aliceWake = JSON.parse(requests.at(-1)?.body ?? '{}');
  expect(aliceWake.ref).toBe(`api-thread:${opened.thread.threadId}`);
  expect(typeof aliceWake.replyToken).toBe('string');
  const again = await replyWithToken(
    opened.thread.threadId,
    String(aliceWake.replyToken),
    'good',
  );
  expect(again.statusCode).toBe(201);
});

test('a reply that cannot mint its token still lands', async () => {
  const alice = await register('alice');
  await await register('bob');
  const asked = await askWithToken(alice.token, 'bob', 'degraded?');
  // Fail only the mint: the burn clears the hash first, so this trigger fires
  // when the hash goes from NULL back to a value and touches nothing else.
  await admin.query(`CREATE FUNCTION fail_909() RETURNS trigger AS $$
                   BEGIN RAISE EXCEPTION 'mint refused for #909'; END;
                   $$ LANGUAGE plpgsql`);
  await admin.query(`CREATE TRIGGER fail_909_mint BEFORE UPDATE ON threads
                      FOR EACH ROW WHEN (OLD.reply_token_hash IS NULL AND NEW.reply_token_hash IS NOT NULL)
                      EXECUTE FUNCTION fail_909()`);
  try {
    const answered = await replyWithToken(
      asked.thread.threadId,
      asked.replyToken,
      'still here',
    );
    // The credential was spent and the answer was stored: the token is a bonus.
    expect(answered.statusCode).toBe(201);
    expect(answered.json().seq).toBe(2);
    const wake = JSON.parse(requests.at(-1)?.body ?? '{}');
    expect(wake.replyToken).toBeNull();
  } finally {
    await admin.query('DROP TRIGGER IF EXISTS fail_909_mint ON threads');
    await admin.query('DROP FUNCTION IF EXISTS fail_909()');
  }
});
