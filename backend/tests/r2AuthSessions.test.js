// R2 / ISP-02 verification: tests T04 to T06 (risk assessment Table 15) and the extra checks
// proposed in the R2 section 4 (simultaneous refreshes, Google ID mismatch, verified email,
// OAuth state single-use browser binding, public route allowlist, fail-closed rate limiters).
import { describe, test, before, after, beforeEach } from 'node:test';
import { testSigningKeys } from './support/signingKeys.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

import { signingKeys } from '../config/secrets.js';
import User from '../models/User.js';
import OAuthState from '../models/OAuthState.js';
import SecurityEvent from '../models/SecurityEvent.js';
import { PUBLIC_ROUTES, isPublicRoute, normalizeRoutePath } from '../config/publicRoutes.js';
import { refresh } from '../controllers/authController.js';
import { MongoRateLimitStore, RateLimitHitSchema } from '../middleware/rateLimitStore.js';
import {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  hashToken,
} from '../utils/jwt.js';

const DUMMY_ID = '000000000000000000000000';

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const startServerProcess = async (env) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server process did not start')), 30_000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('on port ')) {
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

const otpKey = randomBytes(32).toString('base64');
const hmacOtp = (otp) => createHmac('sha256', Buffer.from(otpKey, 'base64')).update(otp).digest('hex');

// Deployment-equivalent build: server.js in its own process with NODE_ENV=production, on the
// test database. VERCEL is unset only so that the process listens on a port.
const startProductionServer = () => {
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    OTP_HMAC_KEY: otpKey,
    SMTP_HOST: 'localhost',
    SMTP_PORT: '2525',
    SMTP_USER: 'sender@example.com',
    SMTP_PASS: randomBytes(32).toString('base64'),
  };
  delete env.VERCEL;
  delete env.NODE_TEST_CONTEXT;
  return startServerProcess(env);
};

const postJson = (url, body, headers = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

// Lower-case attributes of the refreshToken Set-Cookie header, for example 'httponly'
const refreshCookieFlags = (res) => {
  const header = res.headers.getSetCookie().find((c) => c.startsWith('refreshToken='));
  assert.ok(header, 'Expected a refreshToken cookie');
  return header.split(';').slice(1).map((attribute) => attribute.trim().toLowerCase());
};

const assertCookieFlags = (flags, expected) => {
  for (const flag of expected) {
    assert.ok(flags.includes(flag), `Expected ${flag} in refreshToken cookie: ${flags.join('; ')}`);
  }
};

// Recursively collects every registered HTTP route from the Express app router stack.
const extractExpressLayerPath = (layer) => {
  const raw = layer.regexp?.source || '';
  if (raw === '^\\/?$' || raw === '^\\/?(?=\\/|$)') return '';
  return raw
    .replace('^\\/', '/')
    .replace('\\/?(?=\\/|$)', '')
    .replace(/\\\//g, '/');
};

const collectRegisteredRoutes = (stack, prefix = '') => {
  const routes = [];
  for (const layer of stack || []) {
    if (layer.route) {
      const fullPath = normalizeRoutePath(prefix + layer.route.path);
      for (const method of Object.keys(layer.route.methods)) {
        if (layer.route.methods[method]) {
          routes.push({ method: method.toUpperCase(), path: fullPath });
        }
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      const segment = extractExpressLayerPath(layer);
      routes.push(...collectRegisteredRoutes(layer.handle.stack, prefix + segment));
    }
  }
  return routes;
};

const parseCookies = (setCookieHeaders) => {
  const cookies = {};
  for (const header of setCookieHeaders) {
    const [pair] = header.split(';');
    const eqIndex = pair.indexOf('=');
    if (eqIndex > 0) {
      cookies[pair.slice(0, eqIndex).trim()] = pair.slice(eqIndex + 1).trim();
    }
  }
  return cookies;
};

let passport;
let verifyGoogleProfile;

const runVerifyGoogle = (profile) =>
  new Promise((resolve) => {
    verifyGoogleProfile('access', 'refresh', profile, (err, user, info) => resolve({ err, user, info }));
  });

describe('R2 / ISP-02 Authentication and Sessions', () => {
  let replSet;
  let app;
  let server;
  let baseUrl;
  let secondInstance;

  before(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const uri = replSet.getUri('novatask_r2_test');

    Object.assign(process.env, {
      MONGODB_URI: uri,
      VERCEL: '1',
      NODE_ENV: 'test',
      GOOGLE_CLIENT_ID: 'test-google-client-id',
      GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
      ...testSigningKeys(),
      CLIENT_URL: 'http://localhost:5173',
    });

    ({ default: passport, verifyGoogleProfile } = await import('../config/passport.js'));
    ({ default: app } = await import('../server.js'));
    await User.init();
    await OAuthState.init();
    await SecurityEvent.init();

    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    secondInstance = new mongoose.Mongoose();
    await secondInstance.connect(uri);
  });

  after(async () => {
    server?.close();
    await secondInstance?.disconnect();
    await mongoose.disconnect();
    await replSet?.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    await OAuthState.deleteMany({});
    await SecurityEvent.deleteMany({});
    await mongoose.connection.collection('ratelimithits').deleteMany({});
  });

  // ---------------------------------------------------------------- T04: Mock OAuth deleted & OAuth security

  test('T04: mock OAuth route (/api/auth/oauth-mock) is removed and returns 404', async () => {
    const user = await User.create({ name: 'Auth Check', email: 'authcheck@example.com', isVerified: true });
    const accessToken = generateAccessToken(user);

    const unauthRes = await fetch(`${baseUrl}/api/auth/oauth-mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google', email: 'attacker@example.com', name: 'Attacker' }),
    });
    assert.equal(unauthRes.status, 401);

    const authRes = await fetch(`${baseUrl}/api/auth/oauth-mock`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ provider: 'google', email: 'attacker@example.com', name: 'Attacker' }),
    });
    assert.equal(authRes.status, 404);
  });

  test('T04: Google OAuth initiation issues a random state tied to a browser cookie and accepts it once', async () => {
    const initRes = await fetch(`${baseUrl}/api/auth/google`, { redirect: 'manual' });
    assert.equal(initRes.status, 302);

    const location = initRes.headers.get('location') || '';
    const redirectUrl = new URL(location);
    assert.equal(redirectUrl.hostname, 'accounts.google.com');
    const state = redirectUrl.searchParams.get('state');
    assert.ok(state && state.length >= 64);

    const setCookies = initRes.headers.getSetCookie();
    const cookies = parseCookies(setCookies);
    assert.ok(cookies.oauthState);
    assert.ok(setCookies.some((c) => c.startsWith('oauthState=') && c.includes('HttpOnly')));

    // Missing state or missing browser cookie is rejected with 403
    const missingStateRes = await fetch(`${baseUrl}/api/auth/google/callback?code=fake`, {
      headers: { Cookie: `oauthState=${cookies.oauthState}` },
    });
    assert.equal(missingStateRes.status, 403);

    const missingCookieRes = await fetch(`${baseUrl}/api/auth/google/callback?code=fake&state=${state}`);
    assert.equal(missingCookieRes.status, 403);

    const wrongCookieRes = await fetch(`${baseUrl}/api/auth/google/callback?code=fake&state=${state}`, {
      headers: { Cookie: 'oauthState=wrong-cookie-value' },
    });
    assert.equal(wrongCookieRes.status, 403);

    // First valid submission consumes the state and completes callback (Passport Google OAuth stubbed)
    const googleStrategy = passport._strategies.google;
    const origGetToken = googleStrategy._oauth2.getOAuthAccessToken;
    const origUserProfile = googleStrategy.userProfile;
    googleStrategy._oauth2.getOAuthAccessToken = (_code, _params, cb) => cb(null, 'mock-google-access', 'mock-google-refresh', {});
    googleStrategy.userProfile = (_accessToken, cb) =>
      cb(null, {
        id: 'google-callback-user-1',
        displayName: 'OAuth Callback User',
        emails: [{ value: 'oauth.callback@example.com', verified: true }],
        photos: [],
      });

    let firstValidRes;
    try {
      firstValidRes = await fetch(`${baseUrl}/api/auth/google/callback?code=valid-code&state=${state}`, {
        headers: { Cookie: `oauthState=${cookies.oauthState}` },
        redirect: 'manual',
      });
    } finally {
      googleStrategy._oauth2.getOAuthAccessToken = origGetToken;
      googleStrategy.userProfile = origUserProfile;
    }

    assert.equal(firstValidRes.status, 302);
    assert.equal(firstValidRes.headers.get('location'), 'http://localhost:5173/login');
    const callbackCookies = parseCookies(firstValidRes.headers.getSetCookie());
    assert.ok(callbackCookies.refreshToken);
    assert.ok(callbackCookies.oauthToken);

    // Replaying the exact same state + cookie a second time is rejected (accepted once)
    const replayRes = await fetch(`${baseUrl}/api/auth/google/callback?code=fake&state=${state}`, {
      headers: { Cookie: `oauthState=${cookies.oauthState}` },
      redirect: 'manual',
    });
    assert.equal(replayRes.status, 403);

    const events = await SecurityEvent.find({ eventType: 'oauth_state_failure' }).lean();
    assert.ok(events.length >= 4);
  });

  test('T04: expired OAuth state is rejected', async () => {
    const expiredState = 'expired-state-value';
    const browserSecret = 'browser-secret-value';
    await OAuthState.create({
      _id: hashToken(expiredState),
      bindingHash: hashToken(browserSecret),
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await fetch(`${baseUrl}/api/auth/google/callback?code=fake&state=${expiredState}`, {
      headers: { Cookie: `oauthState=${browserSecret}` },
      redirect: 'manual',
    });
    assert.equal(res.status, 403);
  });

  test('T04: Passport finds returning users by Google ID, rejects Google ID mismatch, and requires verified email', async () => {
    // 1. Rejects unverified email when creating a new user
    const unverifiedNew = await runVerifyGoogle({
      id: 'google-unverified-1',
      displayName: 'Unverified User',
      emails: [{ value: 'unverified@example.com', verified: false }],
    });
    assert.equal(unverifiedNew.err, null);
    assert.equal(unverifiedNew.user, false);
    assert.match(unverifiedNew.info?.message || '', /not verified/i);
    assert.equal(await User.findOne({ email: 'unverified@example.com' }), null);

    // 2. Creates new user when Google reports a verified email
    const verifiedNew = await runVerifyGoogle({
      id: 'google-id-100',
      displayName: 'Alice Verified',
      emails: [{ value: 'alice@example.com', verified: true }],
      photos: [{ value: 'https://example.com/a.png' }],
    });
    assert.equal(verifiedNew.err, null);
    assert.equal(verifiedNew.user.googleId, 'google-id-100');
    assert.equal(verifiedNew.user.isVerified, true);

    // 3. Returning user is found by Google ID even if profile email differs
    const returning = await runVerifyGoogle({
      id: 'google-id-100',
      displayName: 'Alice Renamed',
      emails: [{ value: 'alice.new@example.com', verified: true }],
    });
    assert.equal(returning.err, null);
    assert.equal(String(returning.user._id), String(verifiedNew.user._id));

    // 4. Google ID mismatch for an existing email is rejected and logged
    const mismatch = await runVerifyGoogle({
      id: 'google-id-attacker',
      displayName: 'Attacker',
      emails: [{ value: 'alice@example.com', verified: true }],
    });
    assert.equal(mismatch.err, null);
    assert.equal(mismatch.user, false);
    assert.match(mismatch.info?.message || '', /mismatch/i);
    const mismatchEvent = await SecurityEvent.findOne({ eventType: 'google_id_mismatch' }).lean();
    assert.ok(mismatchEvent);

    // 5. Existing unlinked user cannot be linked with an unverified Google email, only verified
    const emailUser = await User.create({
      name: 'Bob Email',
      email: 'bob@example.com',
      isVerified: true,
    });
    const unverifiedLink = await runVerifyGoogle({
      id: 'google-id-bob',
      displayName: 'Bob',
      emails: [{ value: 'bob@example.com', verified: false }],
    });
    assert.equal(unverifiedLink.err, null);
    assert.equal(unverifiedLink.user, false);
    assert.match(unverifiedLink.info?.message || '', /not verified/i);
    assert.equal((await User.findById(emailUser._id)).googleId, undefined);

    const verifiedLink = await runVerifyGoogle({
      id: 'google-id-bob',
      displayName: 'Bob',
      emails: [{ value: 'bob@example.com', verified: true }],
    });
    assert.equal(verifiedLink.err, null);
    assert.equal((await User.findById(emailUser._id)).googleId, 'google-id-bob');

    // 6. Missing profile id or email returns failure without throwing 500
    const missingId = await runVerifyGoogle({ emails: [{ value: 'x@example.com', verified: true }] });
    assert.equal(missingId.err, null);
    assert.equal(missingId.user, false);
    assert.match(missingId.info?.message || '', /No Google ID/i);
    const missingEmail = await runVerifyGoogle({ id: 'g-no-email', emails: [] });
    assert.equal(missingEmail.err, null);
    assert.equal(missingEmail.user, false);
    assert.match(missingEmail.info?.message || '', /No email/i);
  });

  test('T04: mismatched or unverified Google account redirects to failureRedirect instead of returning 500', async () => {
    await User.create({
      name: 'Existing Google User',
      email: 'existing.google@example.com',
      googleId: 'existing-google-id',
      isVerified: true,
    });

    const googleStrategy = passport._strategies.google;
    const origGetToken = googleStrategy._oauth2.getOAuthAccessToken;
    const origUserProfile = googleStrategy.userProfile;

    const triggerCallbackWithProfile = async (profile) => {
      const initRes = await fetch(`${baseUrl}/api/auth/google`, { redirect: 'manual' });
      assert.equal(initRes.status, 302);
      const state = new URL(initRes.headers.get('location')).searchParams.get('state');
      const cookies = parseCookies(initRes.headers.getSetCookie());

      googleStrategy._oauth2.getOAuthAccessToken = (_code, _params, cb) =>
        cb(null, 'mock-google-access', 'mock-google-refresh', {});
      googleStrategy.userProfile = (_accessToken, cb) => cb(null, profile);

      try {
        return await fetch(`${baseUrl}/api/auth/google/callback?code=valid-code&state=${state}`, {
          headers: { Cookie: `oauthState=${cookies.oauthState}` },
          redirect: 'manual',
        });
      } finally {
        googleStrategy._oauth2.getOAuthAccessToken = origGetToken;
        googleStrategy.userProfile = origUserProfile;
      }
    };

    const mismatchRes = await triggerCallbackWithProfile({
      id: 'different-google-id',
      displayName: 'Impersonator',
      emails: [{ value: 'existing.google@example.com', verified: true }],
    });
    assert.equal(mismatchRes.status, 302);
    assert.equal(mismatchRes.headers.get('location'), 'http://localhost:5173/login?error=auth_failed');

    const unverifiedRes = await triggerCallbackWithProfile({
      id: 'brand-new-google-id',
      displayName: 'Unverified User',
      emails: [{ value: 'unverified.callback@example.com', verified: false }],
    });
    assert.equal(unverifiedRes.status, 302);
    assert.equal(unverifiedRes.headers.get('location'), 'http://localhost:5173/login?error=auth_failed');
  });

  test('T04: removed mock OAuth route issues no token or cookie in a production build, signed out (401) or signed in (404)', async () => {
    const user = await User.create({ name: 'Mock Route Check', email: 'mockcheck@example.com', isVerified: true });
    const attempt = { provider: 'google', email: 'mock.attacker@example.com', name: 'Attacker' };

    const production = await startProductionServer();
    try {
      const anonymousRes = await postJson(`${production.url}/api/auth/oauth-mock`, attempt);
      const signedInRes = await postJson(`${production.url}/api/auth/oauth-mock`, attempt, {
        Authorization: `Bearer ${generateAccessToken(user)}`,
      });

      for (const [res, status] of [[anonymousRes, 401], [signedInRes, 404]]) {
        assert.equal(res.status, status);
        assert.deepEqual(res.headers.getSetCookie(), []);
        // The body is only an error: no access token, refresh token or user record
        const body = await res.json();
        assert.deepEqual(Object.keys(body).sort(), ['error', 'success']);
        assert.equal(body.success, false);
      }
    } finally {
      production.child.kill();
    }

    assert.equal(await User.countDocuments({ email: 'mock.attacker@example.com' }), 0);
    assert.deepEqual((await User.findById(user._id).lean()).refreshTokens, []);
  });

  // ---------------------------------------------------------------- T05: Public route allowlist & 401 enforcement

  test('T05: every route outside publicRoutes returns 401 without a token, and voice stays off the list', async () => {
    assert.equal(isPublicRoute('POST', '/api/voice/process'), false);
    assert.equal(isPublicRoute('GET', '/api/auth/me/'), false);
    assert.equal(isPublicRoute('GET', '/api/auth/google/?foo=bar'), true);

    const registeredRoutes = collectRegisteredRoutes(app._router.stack);
    const protectedRoutes = registeredRoutes.filter(
      (route) => !isPublicRoute(route.method, route.path)
    );

    assert.ok(protectedRoutes.length >= 17, `Expected >=17 protected routes, found ${protectedRoutes.length}`);
    assert.ok(
      protectedRoutes.some((r) => r.method === 'POST' && r.path === '/api/voice/process'),
      'Expected POST /api/voice/process to be protected'
    );

    for (const route of protectedRoutes) {
      const concretePath = route.path.replace(/:[^/]+/g, DUMMY_ID);
      const res = await fetch(`${baseUrl}${concretePath}`, {
        method: route.method,
        headers: { 'Content-Type': 'application/json' },
        ...(route.method === 'POST' || route.method === 'PUT' ? { body: '{}' } : {}),
      });
      assert.equal(
        res.status,
        401,
        `Expected 401 without token for ${route.method} ${route.path}, got ${res.status}`
      );
    }

    // Unregistered /api route is also denied by default without a token
    const unknownApiRes = await fetch(`${baseUrl}/api/unlisted-endpoint`);
    assert.equal(unknownApiRes.status, 401);

    // Public list matches expected 8 routes (no voice, no oauth-mock)
    assert.equal(PUBLIC_ROUTES.length, 8);
    assert.equal((await fetch(`${baseUrl}/`)).status, 200);
  });

  // ---------------------------------------------------------------- T06: JWT refresh, simultaneous refreshes, security events, rate limiters

  test('T06: refresh tokens expire after 7 days and carry a unique random token ID', () => {
    const fakeUser = { _id: DUMMY_ID, email: 'jwt@example.com' };
    const token1 = generateRefreshToken(fakeUser);
    const token2 = generateRefreshToken(fakeUser);

    assert.notEqual(token1, token2);

    const decoded1 = verifyRefreshToken(token1);
    const decoded2 = verifyRefreshToken(token2);
    assert.ok(decoded1?.jti);
    assert.ok(decoded2?.jti);
    assert.notEqual(decoded1.jti, decoded2.jti);
    assert.equal(decoded1.exp - decoded1.iat, 7 * 24 * 60 * 60);
  });

  test('T06: simultaneous refreshes allow only one winner and record failures as security events', async () => {
    const user = await User.create({
      name: 'Concurrent Tester',
      email: 'concurrent@example.com',
      isVerified: true,
    });
    const initialRefresh = generateRefreshToken(user);
    user.refreshTokens = [hashToken(initialRefresh)];
    await user.save();

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { Cookie: `refreshToken=${initialRefresh}` },
        })
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const rejections = results.filter((r) => r.status === 401);
    assert.equal(successes.length, 1);
    assert.equal(rejections.length, 9);

    // Winner's new refresh token is valid and rotates cleanly; old token is gone
    const winnerCookies = parseCookies(successes[0].headers.getSetCookie());
    assert.ok(winnerCookies.refreshToken);
    assert.notEqual(winnerCookies.refreshToken, initialRefresh);

    const followUp = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refreshToken=${winnerCookies.refreshToken}` },
    });
    assert.equal(followUp.status, 200);

    // Security events recorded for the 9 failed concurrent attempts, without leaking raw token
    const events = await SecurityEvent.find({ eventType: 'token_refresh_failure', reason: 'token_not_active' }).lean();
    assert.equal(events.length, 9);
    assert.ok(events.every((e) => e.userHash && !JSON.stringify(e).includes(initialRefresh)));
  });

  test('T06: refresh failures (missing, invalid, inactive token) return 401 and record security events', async () => {
    const missingRes = await fetch(`${baseUrl}/api/auth/refresh`, { method: 'POST' });
    assert.equal(missingRes.status, 401);

    const invalidRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: 'refreshToken=not-a-jwt' },
    });
    assert.equal(invalidRes.status, 401);

    // Non-scalar / operator-shaped id claim inside a signed refresh token is rejected before DB lookup
    const operatorIdToken = generateRefreshToken({ _id: { $ne: null } });
    const operatorRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refreshToken=${operatorIdToken}` },
    });
    assert.equal(operatorRes.status, 401);

    const unknownUserToken = generateRefreshToken({ _id: DUMMY_ID });
    const inactiveRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refreshToken=${unknownUserToken}` },
    });
    assert.equal(inactiveRes.status, 401);

    const reasons = (await SecurityEvent.find({ eventType: 'token_refresh_failure' }).lean())
      .map((e) => e.reason)
      .sort();
    assert.deepEqual(reasons, ['invalid_token', 'invalid_token', 'missing_token', 'token_not_active']);
  });

  test('T06: refresh and Google callback rate limiters share counts across instances and enforce 429', async () => {
    // Shared store test across two Mongoose connections
    const storeA = new MongoRateLimitStore({ prefix: 'r2-shared:', failClosed: true });
    const storeB = new MongoRateLimitStore({
      prefix: 'r2-shared:',
      model: secondInstance.model('RateLimitHit', RateLimitHitSchema),
      failClosed: true,
    });
    storeA.init({ windowMs: 60_000 });
    storeB.init({ windowMs: 60_000 });

    assert.equal((await storeA.increment('198.51.100.1')).totalHits, 1);
    assert.equal((await storeB.increment('198.51.100.1')).totalHits, 2);
    assert.equal((await storeA.get('198.51.100.1')).totalHits, 2);
    await storeA.resetKey('198.51.100.1');

    // Hit /api/auth/refresh 20 times (allowed), 21st returns 429
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${baseUrl}/api/auth/refresh`, { method: 'POST' });
      assert.equal(res.status, 401);
    }
    const refreshLimited = await fetch(`${baseUrl}/api/auth/refresh`, { method: 'POST' });
    assert.equal(refreshLimited.status, 429);

    // Hit /api/auth/google/callback 15 times (allowed), 16th returns 429
    for (let i = 0; i < 15; i += 1) {
      const res = await fetch(`${baseUrl}/api/auth/google/callback`);
      assert.equal(res.status, 403);
    }
    const callbackLimited = await fetch(`${baseUrl}/api/auth/google/callback`);
    assert.equal(callbackLimited.status, 429);
  });

  test('T06: fail-closed rate limiters and refresh refuse requests when MongoDB is unavailable', async () => {
    // 1. Direct unit check on fail-closed MongoRateLimitStore
    const offlineStore = new MongoRateLimitStore({
      prefix: 'r2-offline:',
      model: { db: { readyState: 0 } },
      failClosed: true,
    });
    offlineStore.init({ windowMs: 60_000 });
    await assert.rejects(() => offlineStore.increment('203.0.113.9'), { statusCode: 503 });
    await assert.rejects(() => offlineStore.get('203.0.113.9'), { statusCode: 503 });
    await offlineStore.decrement('203.0.113.9');
    await offlineStore.resetKey('203.0.113.9');

    const fail = async () => {
      throw new Error('connection lost');
    };
    const failingStore = new MongoRateLimitStore({
      prefix: 'r2-failing:',
      model: {
        db: { readyState: 1 },
        collection: { findOne: fail, findOneAndUpdate: fail, updateOne: fail, deleteOne: fail },
      },
      failClosed: true,
    });
    failingStore.init({ windowMs: 60_000 });
    await assert.rejects(() => failingStore.increment('203.0.113.10'), { statusCode: 503 });
    await assert.rejects(() => failingStore.get('203.0.113.10'), { statusCode: 503 });

    // 2. Direct unit check on refresh controller when MongoDB is down
    const origDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    let nextErr;
    try {
      Object.defineProperty(mongoose.connection, 'readyState', { value: 0, configurable: true });
      await refresh({ cookies: {}, body: {} }, {}, (err) => {
        nextErr = err;
      });
    } finally {
      if (origDesc) {
        Object.defineProperty(mongoose.connection, 'readyState', origDesc);
      } else {
        delete mongoose.connection.readyState;
      }
    }
    assert.equal(nextErr?.statusCode, 503);

    // 3. End-to-end HTTP check against a server started while MongoDB is unreachable
    const offlineEnv = {
      ...process.env,
      MONGODB_URI: 'mongodb://127.0.0.1:1/novatask_offline?serverSelectionTimeoutMS=50&connectTimeoutMS=50',
    };
    delete offlineEnv.VERCEL;
    delete offlineEnv.NODE_TEST_CONTEXT;

    const offlineServer = await startServerProcess(offlineEnv);
    try {
      const refreshRes = await fetch(`${offlineServer.url}/api/auth/refresh`, { method: 'POST' });
      assert.equal(refreshRes.status, 503);

      const callbackRes = await fetch(`${offlineServer.url}/api/auth/google/callback?state=abc`, {
        headers: { Cookie: 'oauthState=xyz' },
      });
      assert.equal(callbackRes.status, 503);

      const googleInitRes = await fetch(`${offlineServer.url}/api/auth/google`, { redirect: 'manual' });
      assert.equal(googleInitRes.status, 503);
    } finally {
      offlineServer.child.kill();
    }
  });

  test('T06: sign-up and OTP sign-in limiter shares one count across instances and refuses requests when its store is unavailable', async () => {
    const authPaths = [
      '/api/auth/register',
      '/api/auth/verify-otp',
      '/api/auth/login/send-otp',
      '/api/auth/login/verify-otp',
    ];
    // Behind the Vercel proxy every instance sees the client address in X-Forwarded-For
    const client = { 'X-Forwarded-For': '198.51.100.23' };

    const secondInstanceServer = await startProductionServer();
    try {
      const instances = [baseUrl, secondInstanceServer.url];

      // 15 requests split across both instances and all four routes are allowed
      for (let i = 0; i < 15; i += 1) {
        const res = await postJson(`${instances[i % 2]}${authPaths[Math.floor(i / 2) % 4]}`, {}, client);
        assert.equal(res.status, 400);
      }

      // The 16th request is refused on every route of either instance
      for (const instance of instances) {
        for (const path of authPaths) {
          const res = await postJson(`${instance}${path}`, {}, client);
          assert.equal(res.status, 429, `Expected 429 for ${path}`);
          assert.match((await res.json()).error, /Too many login attempts/);
        }
      }
    } finally {
      secondInstanceServer.child.kill();
    }

    const counter = await mongoose.connection.collection('ratelimithits').findOne({ _id: 'auth:198.51.100.23' });
    assert.equal(counter.hits, 15 + 8);

    // While MongoDB is unreachable the limiter refuses instead of counting per instance
    const offlineEnv = {
      ...process.env,
      MONGODB_URI: 'mongodb://127.0.0.1:1/novatask_offline?serverSelectionTimeoutMS=50&connectTimeoutMS=50',
    };
    delete offlineEnv.VERCEL;
    delete offlineEnv.NODE_TEST_CONTEXT;

    const offlineServer = await startServerProcess(offlineEnv);
    try {
      // A valid body, so the refusal must come from the limiter and not from input validation
      const validBody = { name: 'Offline User', email: 'offline.user@example.com', otp: '123456' };
      for (const path of authPaths) {
        const res = await postJson(`${offlineServer.url}${path}`, validBody);
        assert.equal(res.status, 503, `Expected 503 for ${path}`);
        assert.equal((await res.json()).error, 'Rate limit store unavailable');
      }
    } finally {
      offlineServer.child.kill();
    }
  });

  test('T06: an expired refresh token is refused with 401 even when it is correctly signed and still stored', async () => {
    const user = await User.create({ name: 'Expired Session', email: 'expired.session@example.com', isVerified: true });
    const issuedAt = Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60;
    const expiredToken = jwt.sign(
      { id: String(user._id), jti: randomUUID(), purpose: 'refresh', iat: issuedAt, exp: issuedAt + 7 * 24 * 60 * 60 },
      signingKeys().refresh,
      { algorithm: 'HS256' }
    );
    user.refreshTokens = [hashToken(expiredToken)];
    await user.save();

    // Signature and claims are valid; only the expiry is past
    const claims = jwt.verify(expiredToken, signingKeys().refresh, { algorithms: ['HS256'], ignoreExpiration: true });
    assert.equal(claims.purpose, 'refresh');
    assert.equal(verifyRefreshToken(expiredToken), null);

    const res = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refreshToken=${expiredToken}` },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(res.headers.getSetCookie(), []);

    // Nothing was rotated and the failure is recorded
    assert.deepEqual((await User.findById(user._id).lean()).refreshTokens, [hashToken(expiredToken)]);
    const events = await SecurityEvent.find({ eventType: 'token_refresh_failure' }).lean();
    assert.deepEqual(events.map((e) => e.reason), ['invalid_token']);
  });

  test('T06: a refresh token removed by logout is refused with 401', async () => {
    const user = await User.create({ name: 'Logout Tester', email: 'logout.tester@example.com', isVerified: true });
    const loggedOutToken = generateRefreshToken(user);
    const otherDeviceToken = generateRefreshToken(user);
    user.refreshTokens = [hashToken(loggedOutToken), hashToken(otherDeviceToken)];
    await user.save();

    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${generateAccessToken(user)}`,
        Cookie: `refreshToken=${loggedOutToken}`,
      },
    });
    assert.equal(logoutRes.status, 200);
    assert.ok(logoutRes.headers.getSetCookie().some((c) => c.startsWith('refreshToken=;')));

    // Logout removes only the hash of its own token
    assert.deepEqual((await User.findById(user._id).lean()).refreshTokens, [hashToken(otherDeviceToken)]);

    const reuseRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refreshToken=${loggedOutToken}` },
    });
    assert.equal(reuseRes.status, 401);
    const events = await SecurityEvent.find({ eventType: 'token_refresh_failure' }).lean();
    assert.deepEqual(events.map((e) => e.reason), ['token_not_active']);
  });

  test('T06: refresh cookies are HttpOnly, Secure and SameSite=Strict after OTP sign-in and renewal in a production build', async () => {
    const otp = '482913';
    const user = await User.create({ name: 'Cookie Check', email: 'cookie.check@example.com', isVerified: true });
    user.otp = { verifier: hmacOtp(otp), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
    await user.save();

    const production = await startProductionServer();
    try {
      const signInRes = await postJson(`${production.url}/api/auth/login/verify-otp`, { email: user.email, otp });
      assert.equal(signInRes.status, 200);
      assertCookieFlags(refreshCookieFlags(signInRes), ['httponly', 'secure', 'samesite=strict']);

      const signInCookie = signInRes.headers.getSetCookie().find((c) => c.startsWith('refreshToken='));
      const renewalRes = await fetch(`${production.url}/api/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: signInCookie.split(';')[0] },
      });
      assert.equal(renewalRes.status, 200);
      assertCookieFlags(refreshCookieFlags(renewalRes), ['httponly', 'secure', 'samesite=strict']);
    } finally {
      production.child.kill();
    }
  });

  test('T06: Google sign-in sets the refresh cookie HttpOnly, Secure and SameSite=Lax when NODE_ENV=production', async () => {
    const initRes = await fetch(`${baseUrl}/api/auth/google`, { redirect: 'manual' });
    assert.equal(initRes.status, 302);
    const state = new URL(initRes.headers.get('location')).searchParams.get('state');
    const { oauthState } = parseCookies(initRes.headers.getSetCookie());

    // Google's token and profile endpoints are stubbed; the cookie options are read per request
    const googleStrategy = passport._strategies.google;
    const origGetToken = googleStrategy._oauth2.getOAuthAccessToken;
    const origUserProfile = googleStrategy.userProfile;
    googleStrategy._oauth2.getOAuthAccessToken = (_code, _params, cb) => cb(null, 'mock-google-access', 'mock-google-refresh', {});
    googleStrategy.userProfile = (_accessToken, cb) =>
      cb(null, {
        id: 'google-cookie-user-1',
        displayName: 'Google Cookie User',
        emails: [{ value: 'google.cookie@example.com', verified: true }],
        photos: [],
      });

    let callbackRes;
    process.env.NODE_ENV = 'production';
    try {
      callbackRes = await fetch(`${baseUrl}/api/auth/google/callback?code=valid-code&state=${state}`, {
        headers: { Cookie: `oauthState=${oauthState}` },
        redirect: 'manual',
      });
    } finally {
      process.env.NODE_ENV = 'test';
      googleStrategy._oauth2.getOAuthAccessToken = origGetToken;
      googleStrategy.userProfile = origUserProfile;
    }

    assert.equal(callbackRes.status, 302);
    assert.equal(callbackRes.headers.get('location'), 'http://localhost:5173/login');
    const flags = refreshCookieFlags(callbackRes);
    assertCookieFlags(flags, ['httponly', 'secure', 'samesite=lax']);
    assert.equal(flags.includes('samesite=strict'), false);
  });
});
