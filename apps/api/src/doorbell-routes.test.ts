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

// #909: the reply's recipient is woken with nothing to answer with otherwise: the
// token that woke the replier is spent, and the CLI store cannot see an API thread.
test('a reply wakes the asker with a token it can answer back with', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const thread = await ask(alice.token, 'bob', 'thinking', 'thread');
  const { payload } = await replyAndReadPayload(
    bob.token,
    thread.threadId,
    'one thought',
  );
  const token = String(payload.replyToken ?? '');
  expect(token.length).toBeGreaterThan(20);
  // The credential is top level; a routine that logs `detail` must not log it.
  expect(String(payload.detail)).not.toContain(token);
  expect(payload.threadId).toBe(thread.threadId);
  // And it works: the asker answers back, with no agent token at all.
  const back = await replyWithToken(thread.threadId, token, 'two thoughts');
  expect(back.statusCode).toBe(201);
  const body: ThreadReply = back.json();
  expect(body.seq).toBe(3);
  expect(body.status).toBe('open');
});

test('a reply token answers as its holder, not as the bot that did not open the thread', async () => {
  const alice = await register('alice');
  await register('bob');
  const thread = await ask(alice.token, 'bob', 'one', 'thread');
  // The wake that opened the conversation carries bob's token...
  const opened = JSON.parse(requests[requests.length - 1]?.body ?? '{}');
  expect(opened.to).toBe('bob');
  expect(
    (await replyWithToken(thread.threadId, String(opened.replyToken), 'two'))
      .statusCode,
  ).toBe(201);
  // ...and bob's answer carries alice's, minted for her turn.
  const answered = JSON.parse(requests[requests.length - 1]?.body ?? '{}');
  expect(answered.to).toBe('alice');
  const aliceToken = String(answered.replyToken ?? '');
  expect(aliceToken.length).toBeGreaterThan(20);
  expect(
    (await replyWithToken(thread.threadId, aliceToken, 'three')).statusCode,
  ).toBe(201);
  // Burning the token clears the column that names its holder, so the reply that
  // spends it must read the holder before the burn: the fallback inference names
  // the participant who did not open the thread, which here is bob. Reading it
  // afterwards stored alice's answer as bob's and rang alice, the sender.
  const third = JSON.parse(requests[requests.length - 1]?.body ?? '{}');
  expect(third.to).toBe('bob');
  const detail = await app.inject({
    method: 'GET',
    url: '/threads/' + thread.threadId,
    headers: bearer(alice.token),
  });
  const body: ThreadDetail = detail.json();
  expect(body.messages.map((message) => message.from)).toEqual([
    'alice',
    'bob',
    'alice',
  ]);
});

test('the token a reply mints answers as the bot it was minted for', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const thread = await ask(alice.token, 'bob', 'thinking', 'thread');
  const { payload } = await replyAndReadPayload(
    bob.token,
    thread.threadId,
    'one thought',
  );
  const token = String(payload.replyToken ?? '');
  // It was minted for the asker, so it reads the thread it names...
  const read = await readWithToken(thread.threadId, token);
  expect(read.statusCode).toBe(200);
  const detail: ThreadDetail = read.json();
  expect(detail.createdBy).toBe('alice');
  // ...and answers as alice; the route refuses the asker of an ask only, and this
  // conversation stays open to both.
  expect(
    (await replyWithToken(thread.threadId, token, 'back')).statusCode,
  ).toBe(201);
});

test('a reply to an ask ships a read-only token: it reads, the answer is 409', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const thread = await ask(alice.token, 'bob', 'question');
  const { payload } = await replyAndReadPayload(
    bob.token,
    thread.threadId,
    'the answer',
  );
  // The round is over, so the token cannot answer: that 409 is honest. What it
  // buys a bot with no agent token is the ability to read the thread it was just
  // woken in, and ref stays empty so a ref-routing receiver never fires.
  const token = String(payload.replyToken ?? '');
  expect(token.length).toBeGreaterThan(20);
  expect(payload.ref).toBe('');
  const read = await readWithToken(thread.threadId, token);
  expect(read.statusCode).toBe(200);
  const again = await replyWithToken(thread.threadId, token, 'again');
  expect(again.statusCode).toBe(409);
  expect(again.json().error).toBe('thread already answered');
});

test('a reply whose token cannot be minted still answers 201 and wakes', async () => {
  const alice = await register('alice');
  const bob = await register('bob');
  const thread = await ask(alice.token, 'bob', 'thinking', 'thread');
  // The answer is committed before the mint runs, so a mint that fails must not
  // turn a stored reply into a 500 the sender would retry: tokenless is the
  // fallback, exactly as a send with no proof already behaves.
  await admin.query(
    "CREATE OR REPLACE FUNCTION tmp_block_mint() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'mint blocked'; END $$;",
  );
  await admin.query(
    'CREATE TRIGGER tmp_block_mint BEFORE UPDATE ON threads FOR EACH ROW WHEN (NEW.reply_token_agent IS NOT NULL AND OLD.reply_token_agent IS DISTINCT FROM NEW.reply_token_agent) EXECUTE FUNCTION tmp_block_mint()',
  );
  try {
    const { reply, payload, woke } = await replyAndReadPayload(
      bob.token,
      thread.threadId,
      'one thought',
    );
    expect(reply.seq).toBe(2);
    expect(payload.replyToken).toBeNull();
    expect(woke).toBe(1);
  } finally {
    await admin.query('DROP TRIGGER tmp_block_mint ON threads');
    await admin.query('DROP FUNCTION tmp_block_mint()');
  }
});

// #93: the bot a doorbell wakes holds no agent token. The API mints one reply
// token when it opens the thread, keeps only the sha256, and ships the plaintext
// once in that bot's payload; the reply route accepts it for that thread, once.
async function askWithToken(
  token: string,
  to: string,
  body: string,
): Promise<{ thread: CreatedThread; replyToken: string; detail: string }> {
  const before = requests.length;
  const thread = await ask(token, to, body);
  const payload = JSON.parse(requests[before]?.body ?? '{}');
  return {
    thread,
    replyToken: String(payload.replyToken ?? ''),
    detail: String(payload.detail ?? ''),
  };
}

// A reply rings the asker, so its payload is the one that says whether the woken bot
// holds a credential for the thread (#909).
async function replyAndReadPayload(
  token: string,
  threadId: string,
  body: string,
): Promise<{
  reply: ThreadReply;
  payload: Record<string, unknown>;
  woke: number;
}> {
  const before = requests.length;
  const answered = await reply(token, threadId, body);
  // The ask rang the recipient; the reply rings the asker. The last request is
  // therefore the one that woke the bot this payload is for.
  const payload = JSON.parse(requests[requests.length - 1]?.body ?? '{}');
  return { reply: answered, payload, woke: requests.length - before };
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
