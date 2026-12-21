// ISP-06 6.5: replies to register, send-code and verify-code requests must not reveal whether an
// account exists. Covers T21 (same reply for registered and unregistered addresses, including
// when email sending fails), the otp_delivery_failure security event and T6-07 (verification
// replies). Mail goes to an in-memory stub only; every address is a synthetic example.com one.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import crypto from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import nodemailer from 'nodemailer';

import { errorHandler } from '../middleware/errorMiddleware.js';
import User from '../models/User.js';
import SecurityEvent from '../models/SecurityEvent.js';
import {
  register,
  verifyOtp,
  loginSendOtp,
  loginVerifyOtp,
} from '../controllers/authController.js';
import { pseudonymizeUserId } from '../utils/securityEvent.js';
import { testSigningKeys } from './support/signingKeys.js';

const GENERIC_SEND_REPLY = {
  status: 200,
  body: {
    success: true,
    message: 'If the account is eligible, a verification code has been sent.',
  },
};
const GENERIC_VERIFY_REPLY = {
  status: 400,
  body: { success: false, error: 'Invalid or expired OTP code' },
};
const SMTP_ENV_NAMES = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS'];

let mongoServer;
let server;
let baseUrl;
let otpKey;
let originalSmtpEnv;

const hmacOtp = (otp) =>
  crypto.createHmac('sha256', Buffer.from(otpKey, 'base64')).update(otp).digest('hex');

const post = async (path, body) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

// In-memory mailbox in place of the SMTP transport. Setting `failing` simulates an SMTP outage.
const stubMail = (t) => {
  const mailbox = { failing: false, attempted: [], delivered: [] };
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(message) {
      mailbox.attempted.push(message);
      if (mailbox.failing) throw new Error('SMTP connection refused (test stub)');
      mailbox.delivered.push(message);
    },
  }));
  return mailbox;
};

// Moves the last send outside the 60 second resend cooldown
const endResendCooldown = (userId) =>
  User.updateOne({ _id: userId }, { otpLastSentAt: new Date(Date.now() - 61_000) });

const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

before(async () => {
  otpKey = crypto.randomBytes(32).toString('base64');
  process.env.OTP_HMAC_KEY = otpKey;
  Object.assign(process.env, testSigningKeys());
  process.env.NODE_ENV = 'test';
  originalSmtpEnv = Object.fromEntries(SMTP_ENV_NAMES.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '587',
    SMTP_USER: 'sender@example.com',
    SMTP_PASS: crypto.randomBytes(16).toString('hex'),
  });

  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri('r6_equal_replies_test'));

  // The controllers are mounted without authLimiter (15 requests per 15 minutes per address),
  // so the repeated requests below test the replies and not the limiter
  const app = express();
  app.use(express.json());
  app.post('/api/auth/register', register);
  app.post('/api/auth/verify-otp', verifyOtp);
  app.post('/api/auth/login/send-otp', loginSendOtp);
  app.post('/api/auth/login/verify-otp', loginVerifyOtp);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await User.deleteMany({});
  await SecurityEvent.deleteMany({});
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
  await mongoServer?.stop();
  for (const name of SMTP_ENV_NAMES) {
    if (originalSmtpEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalSmtpEnv[name];
  }
});

test('T21: register and send-code replies are identical for every account state, with mail up, down or on cooldown', async (t) => {
  const mail = stubMail(t);
  const verified = await User.create({
    name: 'T21 Verified',
    email: 't21.verified@example.com',
    isVerified: true,
  });
  const pendingA = await User.create({ name: 'T21 Pending A', email: 't21.pending.a@example.com' });
  const pendingB = await User.create({ name: 'T21 Pending B', email: 't21.pending.b@example.com' });

  const replies = [];
  const request = async (label, path, body, { mailDown = false } = {}) => {
    mail.failing = mailDown;
    replies.push({ label, reply: await post(path, body) });
  };
  const sendCode = '/api/auth/login/send-otp';
  const registerPath = '/api/auth/register';

  await request('send-code: unknown address', sendCode, { email: 't21.unknown@example.com' });
  await request('send-code: registered account, mail up', sendCode, { email: verified.email });
  await endResendCooldown(verified._id);
  await request('send-code: registered account, mail down', sendCode, { email: verified.email }, { mailDown: true });
  await request('send-code: registered account on resend cooldown', sendCode, { email: verified.email });

  await request('register: new address, mail up', registerPath, { name: 'T21 New', email: 't21.new.up@example.com' });
  await request('register: new address, mail down', registerPath, { name: 'T21 New', email: 't21.new.down@example.com' }, { mailDown: true });
  await request('register: unverified account, mail up', registerPath, { name: pendingA.name, email: pendingA.email });
  await request('register: unverified account, mail down', registerPath, { name: pendingB.name, email: pendingB.email }, { mailDown: true });
  await request('register: unverified account on resend cooldown', registerPath, { name: pendingA.name, email: pendingA.email });
  await request('register: verified account, mail up', registerPath, { name: verified.name, email: verified.email });
  await request('register: verified account, mail down', registerPath, { name: verified.name, email: verified.email }, { mailDown: true });

  // Full status and body: the unknown address gets the generic reply and every other case matches it
  const [unknown] = replies;
  assert.deepEqual(unknown.reply, GENERIC_SEND_REPLY);
  for (const { label, reply } of replies) {
    assert.deepEqual(reply, unknown.reply, label);
  }

  // Each case took the intended path: three codes delivered, three deliveries failed, and no
  // email for the cooldown cases or the verified account on register
  const newDown = await User.findOne({ email: 't21.new.down@example.com' });
  assert.deepEqual(
    mail.attempted.map(({ to }) => to),
    [verified.email, verified.email, 't21.new.up@example.com', newDown.email, pendingA.email, pendingB.email]
  );
  assert.deepEqual(
    mail.delivered.map(({ to }) => to),
    [verified.email, 't21.new.up@example.com', pendingA.email]
  );
  const failures = await SecurityEvent.find({ eventType: 'otp_delivery_failure' }).sort({ _id: 1 }).lean();
  assert.deepEqual(
    failures.map(({ reason, userHash }) => ({ reason, userHash })),
    [verified, newDown, pendingB].map((user) => ({
      reason: 'send_failed',
      userHash: pseudonymizeUserId(user._id),
    }))
  );
});

test('ISP-06 6.5: a failed delivery writes an otp_delivery_failure event with a pseudonym and no address, code or token', async (t) => {
  const mail = stubMail(t);
  mail.failing = true;
  const user = await User.create({
    name: 'Delivery Event',
    email: 'delivery.event.r6@example.com',
    isVerified: true,
  });

  const reply = await post('/api/auth/login/send-otp', { email: user.email });
  assert.deepEqual(reply, GENERIC_SEND_REPLY);

  const code = mail.attempted[0]?.html.match(/>(\d{6})<\/span>/)?.[1];
  assert.match(code, /^\d{6}$/);
  const stored = await User.findById(user._id).select('+otp.verifier');

  const events = await SecurityEvent.find().lean();
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.eventType, 'otp_delivery_failure');
  assert.equal(event.outcome, 'failure');
  assert.equal(event.reason, 'send_failed');
  assert.equal(event.userHash, pseudonymizeUserId(user._id));
  assert.match(event.userHash, /^[a-f0-9]{64}$/);

  const serialized = JSON.stringify(event);
  for (const value of [user.email, 'delivery.event.r6', '@', code, stored.otp.verifier, String(user._id)]) {
    assert.equal(serialized.includes(value), false, 'the event must not contain this value');
  }
  assert.doesNotMatch(serialized, /token|preview/i);
});

test('ISP-06 6.5: a failed resend claim gets the generic reply and writes a resend_claim_failed event', async (t) => {
  const mail = stubMail(t);
  const user = await User.create({
    name: 'Claim Failure',
    email: 'claim.failure.r6@example.com',
    isVerified: true,
  });
  // claimOtpResend reads the user with findById; make that read fail as during a database fault
  t.mock.method(User, 'findById', () => ({
    select: () => Promise.reject(new Error('database read failed (test stub)')),
  }));

  const registered = await post('/api/auth/login/send-otp', { email: user.email });
  const unknown = await post('/api/auth/login/send-otp', { email: 'claim.unknown.r6@example.com' });
  assert.deepEqual(registered, GENERIC_SEND_REPLY);
  assert.deepEqual(unknown, GENERIC_SEND_REPLY);
  assert.equal(mail.attempted.length, 0);

  const events = await SecurityEvent.find().lean();
  assert.deepEqual(
    events.map(({ eventType, outcome, reason, userHash }) => ({ eventType, outcome, reason, userHash })),
    [{
      eventType: 'otp_delivery_failure',
      outcome: 'failure',
      reason: 'resend_claim_failed',
      userHash: pseudonymizeUserId(user._id),
    }]
  );
});

test('T6-07: unknown-address, wrong-code and blocked-account verification replies match in status, body and timing', async (t) => {
  t.mock.method(console, 'error', () => {}); // errorHandler logs every 400
  const known = await User.create({
    name: 'T6-07 Known',
    email: 't607.known@example.com',
    isVerified: true,
  });
  known.otp = { verifier: hmacOtp('135790'), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
  await known.save();

  const blocked = await User.create({
    name: 'T6-07 Blocked',
    email: 't607.blocked@example.com',
    isVerified: true,
  });
  blocked.otp = { verifier: hmacOtp('112233'), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
  blocked.otpLockedUntil = new Date(Date.now() + 10 * 60 * 1000);
  await blocked.save();

  const scenarios = [
    { label: 'unknown address', body: { email: 't607.unknown@example.com', otp: '000000' } },
    { label: 'wrong code', body: { email: known.email, otp: '000000' } },
    // The correct code for a blocked account is still refused
    { label: 'blocked account', body: { email: blocked.email, otp: '112233' } },
  ];
  const routes = ['/api/auth/login/verify-otp', '/api/auth/verify-otp'];
  const rounds = 20;

  for (const route of routes) {
    const samples = new Map(scenarios.map(({ label }) => [label, []]));
    // Round 0 is a warm-up and is not measured; the order rotates each round
    for (let round = 0; round <= rounds; round += 1) {
      for (let i = 0; i < scenarios.length; i += 1) {
        const { label, body } = scenarios[(round + i) % scenarios.length];
        // Keeps the wrong-code account below the lockout threshold between samples
        await User.updateOne({ _id: known._id }, { otpAttempts: 0, $unset: { otpLockedUntil: '' } });
        const start = process.hrtime.bigint();
        const reply = await post(route, body);
        const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
        assert.deepEqual(reply, GENERIC_VERIFY_REPLY, `${route} ${label}`);
        if (round > 0) samples.get(label).push(elapsedMs);
      }
    }

    const medians = scenarios.map(({ label }) => ({ label, ms: median(samples.get(label)) }));
    const spread = Math.max(...medians.map(({ ms }) => ms)) - Math.min(...medians.map(({ ms }) => ms));
    t.diagnostic(
      `${route} median of ${rounds} samples: ` +
      medians.map(({ label, ms }) => `${label} ${ms.toFixed(2)} ms`).join(', ') +
      `; spread ${spread.toFixed(2)} ms`
    );
    assert.ok(spread < 500, `${route} median spread ${spread} ms`);
  }

  // The blocked account stayed blocked and the known account never reached the lockout
  const blockedAfter = await User.findById(blocked._id).select('+otpLockedUntil');
  assert.ok(blockedAfter.otpLockedUntil > new Date());
  const knownAfter = await User.findById(known._id).select('+otpLockedUntil');
  assert.ok(!knownAfter.otpLockedUntil);
});
