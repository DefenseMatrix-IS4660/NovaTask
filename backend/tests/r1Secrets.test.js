import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { signingKeys } from '../config/secrets.js';
import { testSigningKeys } from './support/signingKeys.js';
import User from '../models/User.js';
import {
  generateAccessToken, generateRefreshToken, verifyAccessToken, verifyRefreshToken, hashToken,
} from '../utils/jwt.js';

const runNode = promisify(execFile);
const cwd = fileURLToPath(new URL('..', import.meta.url));
let mongo;
let server;
let url;
let user;

before(async () => {
  mongo = await MongoMemoryServer.create();
  Object.assign(process.env, testSigningKeys(), {
    VERCEL: '1', NODE_ENV: 'test', MONGODB_URI: mongo.getUri('r1_test'),
    SMTP_HOST: 'localhost', SMTP_PORT: '2525', SMTP_USER: 'sender@example.com',
    SMTP_PASS: randomBytes(32).toString('base64'), OTP_HMAC_KEY: randomBytes(32).toString('base64'),
    GOOGLE_CLIENT_ID: 'CHANGE_ME', GOOGLE_CLIENT_SECRET: 'CHANGE_ME',
  });
  const { default: app } = await import('../server.js');
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port + '/api/auth';
  user = await User.create({ name: 'R1 Tester', email: 'r1@example.com', isVerified: true });
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

test('T01: missing, placeholder, malformed, short and identical keys are rejected', () => {
  const keys = testSigningKeys();
  assert.equal(signingKeys(keys).access.length, 32);
  const invalid = [
    undefined, '', 'CHANGE_ME', randomBytes(31).toString('base64'),
    Buffer.alloc(32).toString('base64'), keys.JWT_ACCESS_SECRET + '!',
    Buffer.from('CHANGE_ME'.repeat(5)).toString('base64'),
  ];
  for (const name of Object.keys(keys)) {
    for (const value of invalid) {
      assert.throws(() => signingKeys({ ...keys, [name]: value }), new RegExp(name));
    }
  }
  assert.throws(() => signingKeys({ ...keys, JWT_REFRESH_SECRET: keys.JWT_ACCESS_SECRET }), /must differ/);
});

test('T01: local and Vercel entry points both fail before serving with a missing key', async () => {
  for (const entry of ['server.js', '../api/server.js']) {
    const env = { ...process.env, JWT_ACCESS_SECRET: '', PORT: '0' };
    if (entry === 'server.js') delete env.VERCEL;
    await assert.rejects(runNode(process.execPath, [entry], { env, cwd, timeout: 10000 }), error => {
      assert.match(error.stderr, /JWT_ACCESS_SECRET requires/);
      assert.doesNotMatch(error.stdout, /MongoDB Connected|on port/);
      return true;
    });
  }
});

test('R1: Google sign-in and callback are disabled without configured credentials', async () => {
  for (const path of ['/google', '/google/callback']) {
    const response = await fetch(url + path, { redirect: 'manual' });
    assert.equal(response.status, 503);
  }
});

const profile = token => fetch(url + '/me', { headers: { Authorization: 'Bearer ' + token } });
const post = (path, body) => fetch(url + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('T02: the protected API accepts a valid access token and rejects invalid credentials', async () => {
  const access = generateAccessToken(user);
  assert.equal(verifyAccessToken(access).purpose, 'access');
  assert.equal((await profile(access)).status, 200);
  const { access: key } = signingKeys();
  const claims = { id: user.id, purpose: 'access' };
  const invalid = [
    jwt.sign(claims, randomBytes(32), { expiresIn: '1h' }),
    jwt.sign(claims, key, { algorithm: 'HS384', expiresIn: '1h' }),
    jwt.sign(claims, key, { algorithm: 'HS512', expiresIn: '1h' }),
    jwt.sign(claims, key, { expiresIn: -1 }),
    jwt.sign(claims, key),
    jwt.sign({ id: user.id }, key, { expiresIn: '1h' }),
    jwt.sign({ ...claims, purpose: 'refresh' }, key, { expiresIn: '1h' }),
    generateRefreshToken(user),
  ];
  for (const token of invalid) {
    assert.equal(verifyAccessToken(token), null);
    assert.equal((await profile(token)).status, 401);
  }
});

test('T02: refresh rejects incorrect purpose even with a valid signature and stored hash', async () => {
  const { refresh } = signingKeys();
  const token = jwt.sign({ id: user.id, purpose: 'access' }, refresh, { expiresIn: '1h' });
  await User.updateOne({ _id: user._id }, { refreshTokens: [hashToken(token)] });
  assert.equal(verifyRefreshToken(token), null);
  assert.equal((await post('/refresh', { refreshToken: token })).status, 401);
});

test('R1 rotation drill: revoke old sessions, rotate keys and sign in again', async (t) => {
  const oldAccess = generateAccessToken(user);
  const oldRefresh = generateRefreshToken(user);
  const hashes = [hashToken(oldRefresh), hashToken(generateRefreshToken(user))];
  await User.updateOne({ _id: user._id }, { refreshTokens: hashes });
  await User.create({ name: 'Second', email: 'other@example.com', refreshTokens: [hashes[1]] });

  const script = 'scripts/revoke-sessions.js';
  const env = { ...process.env, MONGODB_URI: mongo.getUri('r1_test') };
  await assert.rejects(runNode(process.execPath, [script], { cwd, env }), /confirm-all/);
  assert.equal(await User.countDocuments({ 'refreshTokens.0': { $exists: true } }), 2);
  Object.assign(process.env, testSigningKeys());
  assert.equal((await profile(oldAccess)).status, 401);
  await runNode(process.execPath, [script, '--confirm-all'], { cwd, env });
  assert.equal(await User.countDocuments({ 'refreshTokens.0': { $exists: true } }), 0);
  assert.equal((await post('/refresh', { refreshToken: oldRefresh })).status, 401);

  // Exercise the normal sign-in path, with an in-memory mailbox and no outbound email.
  let otp;
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail({ html }) {
      otp = html.match(/>\s*(\d{6})\s*</)?.[1];
    },
  }));
  const request = await post('/login/send-otp', { email: user.email });
  assert.equal(request.status, 200);
  assert.ok(otp);
  const login = await post('/login/verify-otp', { email: user.email, otp });
  assert.equal(login.status, 200);
  const { accessToken } = await login.json();
  assert.equal((await profile(accessToken)).status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const renewed = await fetch(url + '/refresh', { method: 'POST', headers: { cookie } });
  assert.equal(renewed.status, 200);
});
