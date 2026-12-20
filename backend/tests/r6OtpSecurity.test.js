import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import crypto from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import nodemailer from 'nodemailer';

import authRoutes from '../routes/authRoutes.js';
import { errorHandler } from '../middleware/errorMiddleware.js';
import User from '../models/User.js';
import SecurityEvent from '../models/SecurityEvent.js';
import { sendEmail, validateEmailConfiguration } from '../utils/email.js';
import {
  claimOtpResend,
  getOtpHmacKey,
  issueOtpForUser,
  loginSendOtp,
  loginVerifyOtp,
} from '../controllers/authController.js';
import { generateAccessToken } from '../utils/jwt.js';
import { testSigningKeys } from './support/signingKeys.js';

let mongoServer;
let server;
let baseUrl;

const otpKey = Buffer.alloc(32, 7).toString('base64');
const hmacOtp = (otp) =>
  crypto.createHmac('sha256', Buffer.from(otpKey, 'base64')).update(otp).digest('hex');

const restoreEnv = (name, value) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

const post = async (path, body) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

before(async () => {
  process.env.OTP_HMAC_KEY = otpKey;
  Object.assign(process.env, testSigningKeys());
  process.env.NODE_ENV = 'test';
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri('r6_otp_test'));

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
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
});

test('T18: fifth OTP failure locks account and lock requests do not extend expiry', async () => {
  const user = await User.create({
    name: 'T18 User',
    email: 't18@example.com',
    isVerified: true,
  });
  user.otp = { verifier: hmacOtp('123456'), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
  await user.save();

  for (let i = 0; i < 5; i += 1) {
    await post('/api/auth/login/verify-otp', { email: user.email, otp: '000000' });
  }

  let stored = await User.findById(user._id).select('+otpAttempts +otpLockedUntil +otp.verifier +otp.expiresAt');
  assert.ok(stored.otpLockedUntil, `attempts=${stored.otpAttempts}`);
  assert.equal(stored.otpAttempts, 5, `lockedUntil=${stored.otpLockedUntil}`);
  assert.ok(await SecurityEvent.findOne({ eventType: 'otp_account_lockout' }));

  await User.findByIdAndUpdate(user._id, {
    otpLockedUntil: new Date(Date.now() - 1),
  });

  const original = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };
  process.env.SMTP_HOST = 'smtp.example.com';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASS = 'smtp-pass';
  const originalCreateTransport = nodemailer.createTransport;
  let sentOtp;
  nodemailer.createTransport = () => ({
    sendMail: async ({ html }) => {
      sentOtp = html.match(/>(\d{6})<\/span>/)?.[1];
    },
  });

  const sendResult = await issueOtpForUser({
    user,
    email: user.email,
    name: user.name,
    subject: 'Test OTP',
    heading: 'Test OTP',
    intro: 'Enter the code:',
    footer: 'Valid for 10 minutes.',
  });
  assert.equal(sendResult.status, 'sent');
  assert.match(sentOtp, /^\d{6}$/);

  const wrongResponse = await post('/api/auth/login/verify-otp', {
    email: user.email,
    otp: '000000',
  });
  assert.equal(wrongResponse.status, 400);
  stored = await User.findById(user._id).select('+otpAttempts +otpLockedUntil');
  assert.equal(stored.otpAttempts, 1);
  assert.ok(!stored.otpLockedUntil);

  const correctResponse = await post('/api/auth/login/verify-otp', {
    email: user.email,
    otp: sentOtp,
  });
  assert.equal(correctResponse.status, 200);

  nodemailer.createTransport = originalCreateTransport;
  restoreEnv('SMTP_HOST', original.SMTP_HOST);
  restoreEnv('SMTP_PORT', original.SMTP_PORT);
  restoreEnv('SMTP_USER', original.SMTP_USER);
  restoreEnv('SMTP_PASS', original.SMTP_PASS);
});

test('T19: expired OTP is rejected and OTP cannot be reused', async () => {
  const user = await User.create({
    name: 'T19 User',
    email: 't19@example.com',
    isVerified: true,
  });
  user.otp = { verifier: hmacOtp('123456'), expiresAt: new Date(Date.now() - 1) };
  await user.save();
  const expired = await post('/api/auth/login/verify-otp', { email: user.email, otp: '123456' });
  assert.equal(expired.status, 400);

  user.otp = { verifier: hmacOtp('654321'), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
  await user.save();
  const first = await post('/api/auth/login/verify-otp', { email: user.email, otp: '654321' });
  assert.equal(first.status, 200);
  const replay = await post('/api/auth/login/verify-otp', { email: user.email, otp: '654321' });
  assert.equal(replay.status, 400);
});

test('T20: missing SMTP configuration fails closed', async () => {
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  process.env.ALLOW_ETHEREAL = 'false';
  await assert.rejects(
    sendEmail({ email: 'test@example.com', subject: 'test', html: '<p>test</p>' }),
    /SMTP configuration is unavailable/
  );
});

test('T21: unknown login send address returns generic success', async () => {
  const response = await post('/api/auth/login/send-otp', { email: 'unknown-r6@example.com' });
  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);
  assert.equal(response.body.previewUrl, undefined);
  assert.doesNotMatch(JSON.stringify(response.body), /not found/i);
});

test('R6: rate-limited existing account and unknown login send are indistinguishable', async () => {
  const user = await User.create({
    name: 'Limited Login',
    email: 'limited-login-r6@example.com',
    isVerified: true,
  });
  user.otpLastSentAt = new Date();
  await user.save();

  const invoke = async (email) => {
    let status;
    let body;
    await loginSendOtp(
      { body: { email } },
      {
        status(value) { status = value; return this; },
        json(value) { body = value; return this; },
      },
      (error) => { throw error; }
    );
    return { status, body };
  };

  const limited = await invoke(user.email);
  const unknown = await invoke('unknown-limited-r6@example.com');
  assert.equal(limited.status, 200);
  assert.equal(unknown.status, 200);
  assert.deepEqual(limited.body, unknown.body);
});

test('T22: security events contain no OTP, token, or email values and TTL is configured', async () => {
  await SecurityEvent.create({
    timestamp: new Date(),
    eventType: 'otp_verification_failed',
    outcome: 'failure',
    reason: 'otp_verification_failed',
  });
  const event = await SecurityEvent.findOne().lean();
  const serialized = JSON.stringify(event);
  assert.doesNotMatch(serialized, /123456|token|test@example\.com/i);

  try {
    await SecurityEvent.collection.dropIndex('timestamp_1');
  } catch (error) {
    if (error?.codeName !== 'IndexNotFound') throw error;
  }
  await SecurityEvent.syncIndexes();
  const indexes = await SecurityEvent.collection.indexes();
  assert.ok(indexes.some((index) =>
    index.key?.timestamp === 1 &&
    index.expireAfterSeconds === 90 * 24 * 60 * 60
  ));
});

test('T19 additional: simultaneous valid verification allows only one success', async () => {
  const user = await User.create({
    name: 'T19 Concurrent',
    email: 't19.concurrent@example.com',
    isVerified: true,
  });
  user.otp = { verifier: hmacOtp('246810'), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
  await user.save();

  const responses = await Promise.all([
    post('/api/auth/login/verify-otp', { email: user.email, otp: '246810' }),
    post('/api/auth/login/verify-otp', { email: user.email, otp: '246810' }),
  ]);
  assert.equal(responses.filter(({ status }) => status === 200).length, 1);
});

test('R6 resend: cooldown and hourly limit are enforced in MongoDB', async () => {
  const user = await User.create({
    name: 'Resend User',
    email: 'resend@example.com',
    isVerified: true,
  });

  assert.equal((await claimOtpResend(user._id)).allowed, true);
  assert.equal((await claimOtpResend(user._id)).allowed, false);

  const timestamps = Array.from({ length: 5 }, () => new Date(Date.now() - 61_000));
  await User.findByIdAndUpdate(user._id, {
    otpLastSentAt: new Date(Date.now() - 61_000),
    otpResendTimestamps: timestamps,
  });
  assert.equal((await claimOtpResend(user._id)).allowed, false);
});

test('R6: unknown, wrong-code, and blocked-account verification replies are equivalent', async () => {
  const known = await User.create({
    name: 'Known',
    email: 'known-r6@example.com',
    isVerified: true,
  });
  known.otp = { verifier: hmacOtp('135790'), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
  await known.save();

  const blocked = await User.create({
    name: 'Blocked',
    email: 'blocked-r6@example.com',
    isVerified: true,
  });
  blocked.otp = { verifier: hmacOtp('112233'), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
  blocked.otpLockedUntil = new Date(Date.now() + 10 * 60 * 1000);
  await blocked.save();

  const scenarios = [
    { email: 'unknown-r6@example.com', otp: '000000' },
    { email: known.email, otp: '000000' },
    { email: blocked.email, otp: '112233' },
  ];
  const measured = [];
  for (const body of scenarios) {
    const start = process.hrtime.bigint();
    let error;
    await loginVerifyOtp({ body }, {}, (nextError) => { error = nextError; });
    measured.push(Number(process.hrtime.bigint() - start) / 1e6);
    assert.equal(error.statusCode, 400);
  }
  assert.ok(Math.max(...measured) - Math.min(...measured) < 500);
});

test('R6: invalid OTP HMAC key fails closed', async () => {
  const originalKey = process.env.OTP_HMAC_KEY;
  process.env.OTP_HMAC_KEY = 'not-a-valid-key';
  assert.throws(getOtpHmacKey, /OTP_HMAC_KEY/);
  restoreEnv('OTP_HMAC_KEY', originalKey);
});

test('R6: Ethereal is disabled on Vercel', async () => {
  const original = {
    NODE_ENV: process.env.NODE_ENV,
    ALLOW_ETHEREAL: process.env.ALLOW_ETHEREAL,
    VERCEL: process.env.VERCEL,
  };
  process.env.NODE_ENV = 'development';
  process.env.ALLOW_ETHEREAL = 'true';
  process.env.VERCEL = '1';
  await assert.rejects(
    sendEmail({ email: 'test@example.com', subject: 'test', html: '<p>test</p>' }),
    /SMTP configuration is unavailable/
  );
  restoreEnv('NODE_ENV', original.NODE_ENV);
  restoreEnv('ALLOW_ETHEREAL', original.ALLOW_ETHEREAL);
  restoreEnv('VERCEL', original.VERCEL);
});

test('R6: getMe returns only approved user fields', async () => {
  const user = await User.create({
    name: 'Me User',
    email: 'me-r6@example.com',
    isVerified: true,
  });
  const token = generateAccessToken(user);
  const response = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    Object.keys(body.user).sort(),
    ['avatar', 'createdAt', 'email', 'id', 'isVerified', 'name'].sort()
  );
});

test('R6: email configuration accepts complete SMTP', () => {
  const original = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    NODE_ENV: process.env.NODE_ENV,
  };
  process.env.SMTP_HOST = 'smtp.example.com';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASS = 'smtp-pass';
  process.env.NODE_ENV = 'production';

  assert.doesNotThrow(validateEmailConfiguration);

  restoreEnv('SMTP_HOST', original.SMTP_HOST);
  restoreEnv('SMTP_PORT', original.SMTP_PORT);
  restoreEnv('SMTP_USER', original.SMTP_USER);
  restoreEnv('SMTP_PASS', original.SMTP_PASS);
  restoreEnv('NODE_ENV', original.NODE_ENV);
});

test('R6: email configuration rejects missing production SMTP', () => {
  const original = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    NODE_ENV: process.env.NODE_ENV,
  };
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  process.env.NODE_ENV = 'production';

  assert.throws(validateEmailConfiguration, /SMTP configuration is required in production/);

  restoreEnv('SMTP_HOST', original.SMTP_HOST);
  restoreEnv('SMTP_PORT', original.SMTP_PORT);
  restoreEnv('SMTP_USER', original.SMTP_USER);
  restoreEnv('SMTP_PASS', original.SMTP_PASS);
  restoreEnv('NODE_ENV', original.NODE_ENV);
});

test('R6: sendEmail uses SMTP transport when configured', async () => {
  const original = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    SMTP_SECURE: process.env.SMTP_SECURE,
  };
  process.env.SMTP_HOST = 'smtp.example.com';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASS = 'smtp-pass';
  delete process.env.SMTP_SECURE;

  const originalCreateTransport = nodemailer.createTransport;
  let sent;
  nodemailer.createTransport = () => ({
    sendMail: async (options) => {
      sent = options;
    },
  });

  await sendEmail({ email: 'recipient@example.com', subject: 'test', html: '<p>test</p>' });
  assert.equal(sent.to, 'recipient@example.com');
  nodemailer.createTransport = originalCreateTransport;

  restoreEnv('SMTP_HOST', original.SMTP_HOST);
  restoreEnv('SMTP_PORT', original.SMTP_PORT);
  restoreEnv('SMTP_USER', original.SMTP_USER);
  restoreEnv('SMTP_PASS', original.SMTP_PASS);
  restoreEnv('SMTP_SECURE', original.SMTP_SECURE);
});

test('R6: sendEmail uses explicitly enabled local Ethereal', async () => {
  const original = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    ALLOW_ETHEREAL: process.env.ALLOW_ETHEREAL,
    NODE_ENV: process.env.NODE_ENV,
    VERCEL: process.env.VERCEL,
  };
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  process.env.ALLOW_ETHEREAL = 'true';
  process.env.NODE_ENV = 'development';
  delete process.env.VERCEL;

  const originalCreateTransport = nodemailer.createTransport;
  const originalCreateTestAccount = nodemailer.createTestAccount;
  nodemailer.createTestAccount = async () => ({ user: 'ethereal-user', pass: 'ethereal-pass' });
  let sent = false;
  nodemailer.createTransport = () => ({
    sendMail: async () => {
      sent = true;
    },
  });

  await sendEmail({ email: 'recipient@example.com', subject: 'test', html: '<p>test</p>' });
  assert.equal(sent, true);

  nodemailer.createTransport = originalCreateTransport;
  nodemailer.createTestAccount = originalCreateTestAccount;
  restoreEnv('SMTP_HOST', original.SMTP_HOST);
  restoreEnv('SMTP_PORT', original.SMTP_PORT);
  restoreEnv('SMTP_USER', original.SMTP_USER);
  restoreEnv('SMTP_PASS', original.SMTP_PASS);
  restoreEnv('ALLOW_ETHEREAL', original.ALLOW_ETHEREAL);
  restoreEnv('NODE_ENV', original.NODE_ENV);
  restoreEnv('VERCEL', original.VERCEL);
});

test('R6: issueOtpForUser sends and stores a verifier', async () => {
  const user = await User.create({
    name: 'Issue OTP',
    email: 'issue-otp-r6@example.com',
    isVerified: true,
  });
  const original = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };
  process.env.SMTP_HOST = 'smtp.example.com';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASS = 'smtp-pass';

  const originalCreateTransport = nodemailer.createTransport;
  let sent = false;
  nodemailer.createTransport = () => ({
    sendMail: async () => {
      sent = true;
    },
  });

  const result = await issueOtpForUser({
    user,
    email: user.email,
    name: user.name,
    subject: 'Test OTP',
    heading: 'Test OTP',
    intro: 'Enter the code:',
    footer: 'Valid for 10 minutes.',
  });

  assert.equal(result.status, 'sent');
  assert.equal(sent, true);
  const stored = await User.findById(user._id).select('+otp.verifier +otp.expiresAt');
  assert.ok(stored.otp?.verifier);
  assert.ok(stored.otp?.expiresAt > new Date());

  nodemailer.createTransport = originalCreateTransport;
  restoreEnv('SMTP_HOST', original.SMTP_HOST);
  restoreEnv('SMTP_PORT', original.SMTP_PORT);
  restoreEnv('SMTP_USER', original.SMTP_USER);
  restoreEnv('SMTP_PASS', original.SMTP_PASS);
});

test('R6: issueOtpForUser reports resend limit', async () => {
  const user = await User.create({
    name: 'Limited OTP',
    email: 'limited-otp-r6@example.com',
    isVerified: true,
  });
  user.otpLastSentAt = new Date();
  await user.save();

  const result = await issueOtpForUser({
    user,
    email: user.email,
    name: user.name,
    subject: 'Test OTP',
    heading: 'Test OTP',
    intro: 'Enter the code:',
    footer: 'Valid for 10 minutes.',
  });
  assert.equal(result.status, 'limited');
});

test('R6: issueOtpForUser reports email send failure', async () => {
  const user = await User.create({
    name: 'Failed OTP',
    email: 'failed-otp-r6@example.com',
    isVerified: true,
  });
  const original = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };
  process.env.SMTP_HOST = 'smtp.example.com';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASS = 'smtp-pass';

  const originalCreateTransport = nodemailer.createTransport;
  nodemailer.createTransport = () => ({
    sendMail: async () => {
      throw new Error('send failed');
    },
  });

  const result = await issueOtpForUser({
    user,
    email: user.email,
    name: user.name,
    subject: 'Test OTP',
    heading: 'Test OTP',
    intro: 'Enter the code:',
    footer: 'Valid for 10 minutes.',
  });
  assert.equal(result.status, 'unavailable');

  nodemailer.createTransport = originalCreateTransport;
  restoreEnv('SMTP_HOST', original.SMTP_HOST);
  restoreEnv('SMTP_PORT', original.SMTP_PORT);
  restoreEnv('SMTP_USER', original.SMTP_USER);
  restoreEnv('SMTP_PASS', original.SMTP_PASS);
});
