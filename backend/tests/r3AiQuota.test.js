// R3 / ISP-03 verification: tests T07 to T10 (risk assessment Table 15) and the extra checks
// proposed in the R3 threat model (partial reservation failure, Gemini outage, shared limiter).
// Runs against an in-memory MongoDB replica set, because the reservation uses a transaction.
import { test, before, after, beforeEach } from 'node:test';
import { testSigningKeys } from './support/signingKeys.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

import User from '../models/User.js';
import AiUsage, { AiUsageSchema } from '../models/AiUsage.js';
import { loadAiBudgets, reserveAiUnits, releaseAiUnits, APP_MINUTE_ID } from '../utils/aiQuota.js';
import { MongoRateLimitStore } from '../middleware/rateLimitStore.js';
import { generateAccessToken } from '../utils/jwt.js';

const GEMINI_HOST = 'https://generativelanguage.googleapis.com/';
const BUDGET_ENV = ['GEMINI_DAILY_LIMIT', 'GEMINI_MINUTE_LIMIT', 'AI_EXPECTED_USERS',
  'AI_APP_DAILY_BUDGET', 'AI_APP_MINUTE_BUDGET', 'GEMINI_QUOTA_TIME_ZONE'];

const realFetch = globalThis.fetch;
const gemini = { calls: [], outage: false };

let replSet;
let server;
let baseUrl;
let secondInstance;
let tokenA;
let tokenB;

// Gemini is replaced by a stub that records every call
const stubFetch = async (url, options = {}) => {
  if (String(url).startsWith(GEMINI_HOST)) {
    gemini.calls.push({ url: String(url), headers: options.headers });
    if (gemini.outage) {
      return new Response('Service Unavailable', { status: 503 });
    }
    return Response.json({
      candidates: [{ content: { parts: [{ functionCall: { name: 'navigatePage', args: { page: 'tasks' } } }] } }],
    });
  }
  return realFetch(url, options);
};

const setBudgetEnv = (values) => {
  for (const name of BUDGET_ENV) delete process.env[name];
  Object.assign(process.env, values);
};

const postVoice = (token, transcript = 'open my tasks', path = '/api/voice/process') =>
  realFetch(baseUrl + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ transcript }),
  });

const countOf = async (id) => (await AiUsage.findById(id).lean())?.count ?? 0;
// Calls held in the rolling 60-second window
const minuteCalls = async () => (await AiUsage.findById(APP_MINUTE_ID).lean())?.calls?.length ?? 0;

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// Starts server.js as its own process (a separate server instance) with Gemini stubbed
const startServerProcess = async (env) => {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    ['--import', new URL('./support/geminiStub.js', import.meta.url).href, 'server.js'],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child.stderr.resume();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server process did not start')), 30_000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('Server running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server process exited with code ${code}`));
    });
  });
  return { child, url: `http://127.0.0.1:${port}` };
};

before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const uri = replSet.getUri('novatask_r3_test');

  Object.assign(process.env, {
    MONGODB_URI: uri,
    VERCEL: '1', // import the app without starting its own listener
    NODE_ENV: 'test',
    GOOGLE_CLIENT_ID: 'test-google-client-id',
    ...testSigningKeys(),
    GEMINI_API_KEY: 'test-gemini-key',
  });
  globalThis.fetch = stubFetch;

  const { default: app } = await import('../server.js');
  await AiUsage.init();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const userA = await User.create({ name: 'R3 Tester A', email: 'r3.tester.a@example.com', isVerified: true });
  const userB = await User.create({ name: 'R3 Tester B', email: 'r3.tester.b@example.com', isVerified: true });
  tokenA = generateAccessToken(userA);
  tokenB = generateAccessToken(userB);

  // A second Mongoose connection stands in for a second server instance
  secondInstance = new mongoose.Mongoose();
  await secondInstance.connect(uri);
});

after(async () => {
  globalThis.fetch = realFetch;
  server?.close();
  await secondInstance?.disconnect();
  await mongoose.disconnect();
  await replSet?.stop();
});

beforeEach(async () => {
  gemini.calls = [];
  gemini.outage = false;
  setBudgetEnv({ GEMINI_DAILY_LIMIT: '1000', GEMINI_MINUTE_LIMIT: '100', AI_EXPECTED_USERS: '10' });
  await AiUsage.deleteMany({});
  await mongoose.connection.collection('ratelimithits').deleteMany({});
});

// ---------------------------------------------------------------- T07 and SR3.2

test('T07: the voice endpoint returns 401 without sign-in and Gemini is not called', async () => {
  const res = await postVoice(null);

  assert.equal(res.status, 401);
  assert.equal(gemini.calls.length, 0);
  assert.equal(await AiUsage.countDocuments(), 0);
});

test('SR3.2: the voice route is no longer mounted outside /api', async () => {
  const res = await postVoice(tokenA, 'open my tasks', '/voice/process');

  assert.equal(res.status, 404);
  assert.equal(gemini.calls.length, 0);
});

// ---------------------------------------------------------------- T08 and SR3.7

test('T08: a spent user budget returns 429 and Gemini is not called', async () => {
  // usable = 40 - 10% = 36; user budget = min(20, 36 / 12) = 3
  setBudgetEnv({ GEMINI_DAILY_LIMIT: '40', GEMINI_MINUTE_LIMIT: '100', AI_EXPECTED_USERS: '12' });

  for (let i = 0; i < 3; i += 1) {
    const res = await postVoice(tokenA);
    assert.equal(res.status, 200);
  }
  assert.equal(gemini.calls.length, 3);

  const res = await postVoice(tokenA);
  const body = await res.json();
  assert.equal(res.status, 429);
  assert.match(body.error, /daily voice assistant limit/i);
  assert.equal(gemini.calls.length, 3);
});

test('SR3.7: the Gemini key is sent in the x-goog-api-key header, never in the URL', async () => {
  const res = await postVoice(tokenA);

  assert.equal(res.status, 200);
  assert.equal(gemini.calls.length, 1);
  assert.doesNotMatch(gemini.calls[0].url, /key=/);
  assert.equal(gemini.calls[0].headers['x-goog-api-key'], 'test-gemini-key');
});

// ---------------------------------------------------------------- T09

test('T09: two instances share the application minute budget and calls resume in the next minute', async () => {
  const AiUsageOnSecond = secondInstance.model('AiUsage', AiUsageSchema);
  const budgets = { userDaily: 100, appDaily: 7, appMinute: 5, timeZone: 'America/Los_Angeles' };
  const minuteOne = new Date('2030-06-17T10:00:10Z');
  const minuteTwo = new Date('2030-06-17T10:01:10Z');

  const burst = (now) =>
    Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        reserveAiUnits(`user-${i}`, { budgets, now, model: i % 2 === 0 ? AiUsage : AiUsageOnSecond })
      )
    );

  const first = await burst(minuteOne);
  assert.equal(first.filter((r) => r.status === 'reserved').length, 5);
  assert.ok(first.filter((r) => r.status !== 'reserved').every((r) => r.scope === 'app_minute'));
  assert.equal(await minuteCalls(), 5);

  // 60 seconds later the minute budget is free again, but only 2 of the 7 daily units remain
  const second = await burst(minuteTwo);
  assert.equal(second.filter((r) => r.status === 'reserved').length, 2);
  assert.ok(second.filter((r) => r.status !== 'reserved').every((r) => r.scope === 'app_day'));
  assert.equal(await countOf('app:day:2030-06-17'), 7);
});

test('T09: the minute budget holds across a clock-minute boundary (rolling 60 seconds)', async () => {
  const budgets = { userDaily: 100, appDaily: 100, appMinute: 1, timeZone: 'America/Los_Angeles' };

  assert.equal((await reserveAiUnits('user-a', { budgets, now: new Date('2030-06-17T10:00:59.990Z') })).status, 'reserved');
  // 20 ms later, in the next clock minute: still within 60 seconds of the first call
  const early = await reserveAiUnits('user-b', { budgets, now: new Date('2030-06-17T10:01:00.010Z') });
  assert.equal(early.status, 'app_limit');
  assert.equal(early.scope, 'app_minute');
  // More than 60 seconds after the first call
  assert.equal((await reserveAiUnits('user-b', { budgets, now: new Date('2030-06-17T10:02:00.000Z') })).status, 'reserved');
});

test('T09: two instances share one user daily budget under simultaneous requests', async () => {
  const AiUsageOnSecond = secondInstance.model('AiUsage', AiUsageSchema);
  const budgets = { userDaily: 3, appDaily: 100, appMinute: 50, timeZone: 'America/Los_Angeles' };
  const now = new Date('2030-06-17T10:00:10Z');

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      reserveAiUnits('same-user', { budgets, now, model: i % 2 === 0 ? AiUsage : AiUsageOnSecond })
    )
  );

  assert.equal(results.filter((r) => r.status === 'reserved').length, 3);
  assert.equal(results.filter((r) => r.status === 'user_limit').length, 7);
  assert.equal(await countOf('user:same-user:day:2030-06-17'), 3);
});

test('T09: simultaneous requests through the API make no extra Gemini call within the minute', async () => {
  process.env.AI_APP_MINUTE_BUDGET = '3';

  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, i) => postVoice(i % 2 === 0 ? tokenA : tokenB, 'open dashboard'))
  );
  const bodies = await Promise.all(responses.map((res) => res.json()));

  assert.ok(responses.every((res) => res.status === 200));
  assert.equal(gemini.calls.length, 3);
  // The other five were answered by the local parser
  assert.equal(bodies.filter((body) => body.parameters.page === 'dashboard').length, 5);
});

test('T09: two server processes share the minute budget, so no extra Gemini call is made', async () => {
  const env = {
    ...process.env,
    GEMINI_DAILY_LIMIT: '1000',
    GEMINI_MINUTE_LIMIT: '100',
    AI_EXPECTED_USERS: '10',
    AI_APP_MINUTE_BUDGET: '3',
  };
  delete env.VERCEL; // each process starts its own listener
  delete env.NODE_TEST_CONTEXT;

  const servers = await Promise.all([startServerProcess(env), startServerProcess(env)]);
  try {
    const stubCalls = mongoose.connection.collection('geministubcalls');
    await stubCalls.deleteMany({});

    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        realFetch(`${servers[i % 2].url}/api/voice/process`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${i % 2 === 0 ? tokenA : tokenB}` },
          body: JSON.stringify({ transcript: 'open dashboard' }),
        })
      )
    );

    assert.ok(responses.every((res) => res.status === 200));
    // Across both processes, Gemini received exactly the 3 calls the minute budget allows
    assert.equal(await stubCalls.countDocuments(), 3);
    assert.equal(await minuteCalls(), 3);
  } finally {
    for (const { child } of servers) child.kill();
  }
});

// ---------------------------------------------------------------- T10

test('T10: a spent application budget stops Gemini calls and the local parser still answers', async () => {
  process.env.AI_APP_DAILY_BUDGET = '2';

  assert.equal((await postVoice(tokenA)).status, 200);
  assert.equal((await postVoice(tokenA)).status, 200);
  assert.equal(gemini.calls.length, 2);

  const res = await postVoice(tokenB, 'open dashboard');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.action, 'navigatePage');
  assert.deepEqual(body.parameters, { page: 'dashboard' });
  assert.equal(gemini.calls.length, 2);
});

// ---------------------------------------------------------------- extra checks (threat model)

test('Partial reservation failure: units already taken are rolled back (all or none)', async () => {
  const budgets = { userDaily: 10, appDaily: 10, appMinute: 1, timeZone: 'America/Los_Angeles' };
  const now = new Date('2030-06-17T10:00:10Z');

  assert.equal((await reserveAiUnits('first-user', { budgets, now })).status, 'reserved');
  const second = await reserveAiUnits('second-user', { budgets, now });

  assert.equal(second.status, 'app_limit');
  assert.equal(second.scope, 'app_minute');
  // The second user's unit and the second app-day unit were rolled back with the transaction
  assert.equal(await countOf('user:second-user:day:2030-06-17'), 0);
  assert.equal(await countOf('app:day:2030-06-17'), 1);
  assert.equal(await minuteCalls(), 1);
});

// Rollback of a partly made reservation is checked by the partial reservation test above. The
// controller treats any 'unavailable' result like the SR3.5 case: local parser, no Gemini call.
test('Session start failure: nothing is reserved and the result is unavailable', async () => {
  const failingModel = {
    db: {
      readyState: 1,
      startSession: async () => {
        throw new Error('transaction numbers are only allowed on a replica set member');
      },
    },
  };
  const budgets = { userDaily: 10, appDaily: 10, appMinute: 10, timeZone: 'America/Los_Angeles' };

  const result = await reserveAiUnits('any-user', { budgets, model: failingModel });

  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'reservation_failed');
  // A failed release reports false instead of throwing
  assert.equal(await releaseAiUnits({ ids: ['x'], minuteCallId: 'y', released: false }, { model: failingModel }), false);
});

test('Release gives back only the request\'s own units, once', async () => {
  const budgets = { userDaily: 10, appDaily: 10, appMinute: 10, timeZone: 'America/Los_Angeles' };
  const now = new Date('2030-06-17T10:00:10Z');

  await reserveAiUnits('other-user', { budgets, now });
  const mine = await reserveAiUnits('my-user', { budgets, now });

  assert.equal(await releaseAiUnits(mine.reservation), true);
  assert.equal(await releaseAiUnits(mine.reservation), false);
  assert.equal(await countOf('user:my-user:day:2030-06-17'), 0);
  assert.equal(await countOf('user:other-user:day:2030-06-17'), 1);
  assert.equal(await countOf('app:day:2030-06-17'), 1);
  assert.equal(await minuteCalls(), 1);
});

test('Gemini outage: the local parser answers and the sent request still counts as used', async () => {
  gemini.outage = true;

  const res = await postVoice(tokenA, 'open dashboard');
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.action, 'navigatePage');
  assert.equal(gemini.calls.length, 1);
  assert.equal(await AiUsage.countDocuments({ scope: 'user_day', count: 1 }), 1);
});

// Over HTTP, a request while MongoDB is down already fails the sign-in check (401). This checks
// the quota helper itself; the controller's handling of an unavailable result (local parser, no
// Gemini call) is covered by the SR3.5 test below.
test('Quota store unavailable: the reservation helper refuses without touching MongoDB', async () => {
  const disconnected = new mongoose.Mongoose();
  const model = disconnected.model('AiUsage', AiUsageSchema);
  const budgets = { userDaily: 10, appDaily: 10, appMinute: 10, timeZone: 'America/Los_Angeles' };

  const result = await reserveAiUnits('any-user', { budgets, model });

  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'database_unavailable');
});

test('SR3.5: Gemini is not called until the provider limits are recorded in configuration', async () => {
  setBudgetEnv({});

  const res = await postVoice(tokenA, 'open dashboard');
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.action, 'navigatePage');
  assert.equal(gemini.calls.length, 0);
});

test('SR3.4: budgets follow the policy formula and configuration can only lower them', () => {
  const base = { GEMINI_DAILY_LIMIT: '250', GEMINI_MINUTE_LIMIT: '10', AI_EXPECTED_USERS: '6' };

  // usable = 250 - 10% = 225; user = min(20, 225 / 6); minute stays below 10
  assert.deepEqual(loadAiBudgets(base), {
    userDaily: 20, appDaily: 225, appMinute: 9, timeZone: 'America/Los_Angeles',
  });
  assert.equal(loadAiBudgets({ ...base, AI_EXPECTED_USERS: '30' }).userDaily, 7);

  const overrides = loadAiBudgets({
    ...base, AI_USER_DAILY_BUDGET: '50', AI_APP_DAILY_BUDGET: '5000', AI_APP_MINUTE_BUDGET: '3',
  });
  // The user budget ignores configuration; application budgets can only be lowered
  assert.equal(overrides.userDaily, 20);
  assert.equal(overrides.appDaily, 225);
  assert.equal(overrides.appMinute, 3);

  assert.equal(loadAiBudgets({ GEMINI_DAILY_LIMIT: '250' }), null);
});

test('SR3.4: daily budgets reset at midnight Pacific time, with the provider quota', async () => {
  const budgets = { userDaily: 1, appDaily: 100, appMinute: 50, timeZone: 'America/Los_Angeles' };

  // 07:30 and 07:59 UTC are still 16 December in California (UTC-8); 08:01 UTC is 17 December.
  // Test dates are in the future so MongoDB's expiry (TTL) cannot remove the counters mid-test.
  assert.equal((await reserveAiUnits('night-user', { budgets, now: new Date('2030-12-17T07:30:00Z') })).status, 'reserved');
  assert.equal((await reserveAiUnits('night-user', { budgets, now: new Date('2030-12-17T07:59:00Z') })).status, 'user_limit');
  assert.equal((await reserveAiUnits('night-user', { budgets, now: new Date('2030-12-17T08:01:00Z') })).status, 'reserved');
});

test('SR3.2: two instances share one rate limiter count', async () => {
  const storeA = new MongoRateLimitStore({ prefix: 'test:' });
  const storeB = new MongoRateLimitStore({ prefix: 'test:' });
  storeA.init({ windowMs: 60_000 });
  storeB.init({ windowMs: 60_000 });

  assert.equal((await storeA.increment('203.0.113.5')).totalHits, 1);
  assert.equal((await storeB.increment('203.0.113.5')).totalHits, 2);
  assert.equal((await storeA.get('203.0.113.5')).totalHits, 2);

  await storeB.decrement('203.0.113.5');
  assert.equal((await storeA.get('203.0.113.5')).totalHits, 1);

  // An ended window starts again from one
  await mongoose.connection.collection('ratelimithits').updateOne(
    { _id: 'test:203.0.113.5' },
    { $set: { resetAt: new Date(Date.now() - 1000) } }
  );
  assert.equal((await storeB.increment('203.0.113.5')).totalHits, 1);

  await storeA.resetKey('203.0.113.5');
  assert.equal(await storeB.get('203.0.113.5'), undefined);

  storeA.fallback.shutdown?.();
  storeB.fallback.shutdown?.();
});

test('SR3.2: while MongoDB is unavailable or failing, the limiter still counts (per instance)', async () => {
  const offline = new MongoRateLimitStore({ prefix: 'test:', model: { db: { readyState: 0 } } });
  offline.init({ windowMs: 60_000 });
  assert.equal((await offline.increment('198.51.100.7')).totalHits, 1);
  assert.equal((await offline.increment('198.51.100.7')).totalHits, 2);
  await offline.decrement('198.51.100.7');
  assert.equal((await offline.get('198.51.100.7')).totalHits, 1);
  await offline.resetKey('198.51.100.7');
  assert.equal(await offline.get('198.51.100.7'), undefined);

  const fail = async () => {
    throw new Error('connection reset');
  };
  const failing = new MongoRateLimitStore({
    prefix: 'test:',
    model: {
      db: { readyState: 1 },
      collection: { findOne: fail, findOneAndUpdate: fail, updateOne: fail, deleteOne: fail },
    },
  });
  failing.init({ windowMs: 60_000 });
  assert.equal((await failing.increment('198.51.100.8')).totalHits, 1);
  assert.equal((await failing.get('198.51.100.8')).totalHits, 1);
  await failing.decrement('198.51.100.8');
  await failing.resetKey('198.51.100.8');

  offline.fallback.shutdown?.();
  failing.fallback.shutdown?.();
});

test('SR3.2: the general API limit stays at 100 unless the scan environment raises it', async () => {
  const { apiRateLimitMax } = await import('../middleware/rateLimiter.js');
  assert.equal(apiRateLimitMax({}), 100);
  assert.equal(apiRateLimitMax({ API_RATE_LIMIT_MAX: '100000' }), 100000);
  for (const value of ['0', '-5', 'abc', '', '9007199254740993']) {
    assert.equal(apiRateLimitMax({ API_RATE_LIMIT_MAX: value }), 100, `value ${value}`);
  }
});
