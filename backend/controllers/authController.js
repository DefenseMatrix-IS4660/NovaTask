import mongoose from 'mongoose';
import crypto from 'crypto';
import { z } from 'zod';
import User from '../models/User.js';
import UserSettings from '../models/UserSettings.js';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken, hashToken } from '../utils/jwt.js';
import { ErrorResponse } from '../middleware/errorMiddleware.js';
import { registerSchema, verifyOtpSchema, loginSendOtpSchema, loginVerifyOtpSchema } from '../validators/authValidator.js';
import ActivityLog from '../models/ActivityLog.js';
import Notification from '../models/Notification.js';
import * as mockStore from '../utils/mockStore.js';
import { sendEmail } from '../utils/email.js';
import { recordSecurityEvent } from '../utils/securityEvent.js';

const OTP_VALIDITY_MS = 10 * 60 * 1000;
const OTP_FAILURE_LIMIT = 5;
const OTP_LOCKOUT_MS = 15 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_RESEND_LIMIT = 5;
const OTP_RESEND_WINDOW_MS = 60 * 60 * 1000;
const OTP_SEND_GENERIC_MESSAGE = 'If the account is eligible, a verification code has been sent.';
const OTP_VERIFY_GENERIC_ERROR = 'Invalid or expired OTP code';

const stripBase64Padding = (value) => {
  let result = value;
  while (result.endsWith('=')) {
    result = result.slice(0, -1);
  }
  return result;
};

// Generate a cryptographically secure six-digit OTP
const generateOTP = () => {
  return crypto.randomInt(100000, 1000000).toString();
};

// Get the separately managed OTP HMAC key
const getOtpHmacKey = () => {
  const key = process.env.OTP_HMAC_KEY;

  if (!key) {
    throw new Error('OTP_HMAC_KEY is not configured');
  }

  const keyBuffer = Buffer.from(key, 'base64');
  const canonicalKey = stripBase64Padding(keyBuffer.toString('base64'));
  const suppliedKey = stripBase64Padding(key.trim());

  if (suppliedKey !== canonicalKey || keyBuffer.length !== 32) {
    throw new Error('OTP_HMAC_KEY must decode to exactly 32 bytes');
  }

  return keyBuffer;
};

// Generate an HMAC-SHA-256 verifier
const hashOTP = (otp) => {
  return crypto
    .createHmac('sha256', getOtpHmacKey())
    .update(otp)
    .digest('hex');
};

// Compare OTP verifiers using constant-time comparison
const verifyOTP = (otp, storedVerifier) => {
  if (
    typeof storedVerifier !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(storedVerifier)
  ) {
    return false;
  }

  const expected = Buffer.from(hashOTP(otp), 'hex');
  const actual = Buffer.from(storedVerifier, 'hex');

  return (
    actual.length === expected.length &&
    crypto.timingSafeEqual(actual, expected)
  );
};

const consumeOtpAtomically = async (user, expectedVerifier) => {
  return User.findOneAndUpdate(
    {
      _id: user._id,
      'otp.verifier': expectedVerifier,
      'otp.expiresAt': { $gt: new Date() },
    },
    {
      $set: { isVerified: true, otpAttempts: 0 },
      $unset: { otp: '', otpLockedUntil: '' },
    },
    { new: true, runValidators: true }
  );
};

const recordOtpFailureAtomically = async (userId) => {
  const now = new Date();
  const lockedUntil = new Date(now.getTime() + OTP_LOCKOUT_MS);

  return User.findOneAndUpdate(
    {
      _id: userId,
      $or: [
        { otpLockedUntil: { $exists: false } },
        { otpLockedUntil: null },
        { otpLockedUntil: { $lte: now } },
      ],
    },
    [
      {
        $set: {
          _otpAttemptCount: {
            $add: [{ $ifNull: ['$otpAttempts', 0] }, 1],
          },
        },
      },
      {
        $set: {
          otpAttempts: '$_otpAttemptCount',
          otpLockedUntil: {
            $cond: [
              { $gte: ['$_otpAttemptCount', OTP_FAILURE_LIMIT] },
              lockedUntil,
              { $ifNull: ['$otpLockedUntil', null] },
            ],
          },
          otp: {
            $cond: [
              { $gte: ['$_otpAttemptCount', OTP_FAILURE_LIMIT] },
              {},
              '$otp',
            ],
          },
        },
      },
      { $unset: '_otpAttemptCount' },
    ],
    { new: true }
  );
};

export const claimOtpResend = async (userId) => {
  const now = Date.now();
  const cutoff = new Date(now - OTP_RESEND_WINDOW_MS);
  const cooldownCutoff = new Date(now - OTP_RESEND_COOLDOWN_MS);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const user = await User.findById(userId)
      .select('+otpLastSentAt +otpResendTimestamps');
    if (!user) return { allowed: false, unavailable: false };

    const lastSentAt = user.otpLastSentAt ? new Date(user.otpLastSentAt).getTime() : 0;
    if (lastSentAt > cooldownCutoff.getTime()) {
      return { allowed: false, unavailable: false };
    }

    const timestamps = (user.otpResendTimestamps || [])
      .map((timestamp) => new Date(timestamp).getTime())
      .filter((timestamp) => timestamp >= cutoff.getTime());
    if (timestamps.length >= OTP_RESEND_LIMIT) {
      return { allowed: false, unavailable: false };
    }

    const sentAt = new Date(now);
    const claimed = await User.findOneAndUpdate(
      {
        _id: userId,
        otpLastSentAt: user.otpLastSentAt || null,
        otpResendTimestamps: user.otpResendTimestamps || [],
      },
      [
        {
          $set: {
            otpLastSentAt: sentAt,
            otpResendTimestamps: {
              $concatArrays: [
                {
                  $filter: {
                    input: { $ifNull: ['$otpResendTimestamps', []] },
                    as: 'timestamp',
                    cond: { $gte: ['$$timestamp', cutoff] },
                  },
                },
                [sentAt],
              ],
            },
          },
        },
      ],
      { new: true }
    );
    if (claimed) return { allowed: true, unavailable: false };
  }

  return { allowed: false, unavailable: false };
};

const objectIdSchema = z.string().length(24).regex(/^[a-f\d]{24}$/i);

// @desc    Register a user (Step 1: Name and Email, sends OTP)
// @route   POST /api/auth/register
// @access  Public
export const register = async (req, res, next) => {
  try {
    const validation = registerSchema.safeParse(req.body);
    if (!validation.success) {
      const errorMsg = validation.error.errors.map(err => err.message).join(', ');
      return next(new ErrorResponse(errorMsg, 400));
    }

    const { name, email } = validation.data;
    const normalizedEmail = email.toLowerCase();
    const isDbConnected = mongoose.connection.readyState === 1;

    if (!isDbConnected) {
      return next(new ErrorResponse('OTP sending is temporarily unavailable', 503));
    }

    let user;
    user = await User.findOne({ email: normalizedEmail });

    if (user && user.isVerified) {
      return res.status(200).json({
        success: true,
        message: OTP_SEND_GENERIC_MESSAGE,
      });
    }

    if (!user) {
      user = await User.create({ name, email: normalizedEmail });
    } else {
      user.name = name;
    }

    let resendClaim;
    try {
      resendClaim = await claimOtpResend(user._id);
    } catch {
      return next(new ErrorResponse('OTP sending is temporarily unavailable', 503));
    }
    if (!resendClaim.allowed) {
      return next(new ErrorResponse('Please wait before requesting another OTP', 429));
    }

    const otpCode = generateOTP();
    const otpExpires = new Date(Date.now() + OTP_VALIDITY_MS);
    const otpVerifier = hashOTP(otpCode);

    user.otp = {
      verifier: otpVerifier,
      expiresAt: otpExpires,
    };
    await user.save();

    // Send real/Ethereal email containing the verification OTP
    await sendEmail({
      email: normalizedEmail,
      subject: 'NovaTask - Verify Your Email',
      html: `
        <div style="font-family: sans-serif; max-width: 500px; margin: auto; padding: 20px; border: 1px solid #e4e4e7; border-radius: 12px; background: #ffffff;">
          <h2 style="color: #6366f1; text-align: center; margin-bottom: 20px;">Verify Your Email Address</h2>
          <p>Hi ${name || 'User'},</p>
          <p>Thank you for signing up for NovaTask Workspace. To complete your registration, please enter the following One-Time Password (OTP) verification code:</p>
          <div style="text-align: center; margin: 30px 0;">
            <span style="font-family: monospace; font-size: 32px; font-weight: bold; letter-spacing: 4px; background: #f4f4f5; padding: 12px 24px; border-radius: 8px; color: #09090b; border: 1px solid #e4e4e7; display: inline-block;">${otpCode}</span>
          </div>
          <p style="color: #71717a; font-size: 12px; text-align: center;">This code is valid for 10 minutes. If you did not request this code, please ignore this email.</p>
        </div>
      `
    });

    res.status(200).json({
      success: true,
      message: OTP_SEND_GENERIC_MESSAGE,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify OTP (Step 2: Confirm OTP code)
// @route   POST /api/auth/verify-otp
// @access  Public
export const verifyOtp = async (req, res, next) => {
  try {
    const validation = verifyOtpSchema.safeParse(req.body);
    if (!validation.success) {
      const errorMsg = validation.error.errors.map(err => err.message).join(', ');
      return next(new ErrorResponse(errorMsg, 400));
    }

    const { email, otp } = validation.data;
    const normalizedEmail = email.toLowerCase();
    const isDbConnected = mongoose.connection.readyState === 1;

    if (!isDbConnected) {
      return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
    }

    let user;
    try {
      user = await User.findOne({ email: normalizedEmail })
        .select('+otp.verifier +otp.expiresAt +otpAttempts +otpLockedUntil');
    } catch {
      return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
    }

    if (!user) {
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }

    const now = new Date();
    if (user.otpLockedUntil && new Date(user.otpLockedUntil).getTime() > now.getTime()) {
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }

const isExpired =
  !user.otp?.expiresAt ||
  new Date(user.otp.expiresAt).getTime() <= now.getTime();

const isCodeMatch = user.otp
  ? verifyOTP(otp, user.otp.verifier)
  : false;

    if (!user.otp || isExpired || !isCodeMatch) {
      try {
        const failedState = await recordOtpFailureAtomically(user._id);
        await recordSecurityEvent({
          eventType: failedState?.otpAttempts >= OTP_FAILURE_LIMIT ? 'otp_account_lockout' : 'otp_verification_failed',
          outcome: failedState?.otpAttempts >= OTP_FAILURE_LIMIT ? 'rejected' : 'failure',
          reason: 'otp_verification_failed',
          userId: user._id,
        });
      } catch {
        return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
      }
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }

    // Success! Verify user and log in immediately (no password required)
    let consumedUser;
    try {
      consumedUser = await consumeOtpAtomically(user, user.otp.verifier);
    } catch {
      return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
    }
    if (!consumedUser) {
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }
    user = consumedUser;
    await recordSecurityEvent({
      eventType: 'sign_in_success',
      outcome: 'success',
      reason: 'otp_registration',
      userId: user._id,
    });

    const refreshToken = generateRefreshToken(user);
    user.refreshTokens = [hashToken(refreshToken)];

    if (isDbConnected) {
      await user.save();
      // Ensure settings and activity logs are populated
      const settingsExist = await UserSettings.findOne({ user: user._id });
      if (!settingsExist) {
        await UserSettings.create({ user: user._id });
      }
      await ActivityLog.create({
        user: user._id,
        action: 'user_register',
        details: 'User account created and verified successfully via passwordless registration.',
      });
    } else {
      await mockStore.saveUser(user);
      await mockStore.getSettings(user._id);
      await mockStore.createActivity(user._id, 'user_register', 'User account created and verified successfully via passwordless registration.');
    }

    const accessToken = generateAccessToken(user);

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.status(200).json({
      success: true,
      message: 'OTP verified successfully. Registration completed.',
      accessToken,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        avatar: user.avatar || '',
        isVerified: user.isVerified,
      },
    });
  } catch (error) {
    next(error);
  }
};



// @desc    Refresh access token
// @route   POST /api/auth/refresh
// @access  Public
export const refresh = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      await recordSecurityEvent({
        eventType: 'token_refresh_failure',
        reason: 'db_unavailable',
        route: '/api/auth/refresh',
      });
      return next(new ErrorResponse('Authentication service temporarily unavailable', 503));
    }

    const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken;
    if (!refreshToken || typeof refreshToken !== 'string') {
      await recordSecurityEvent({
        eventType: 'token_refresh_failure',
        reason: 'missing_token',
        route: '/api/auth/refresh',
      });
      return next(new ErrorResponse('No refresh token provided', 401));
    }

    const decoded = verifyRefreshToken(refreshToken);
    const parsedId = objectIdSchema.safeParse(decoded?.id);
    if (!parsedId.success) {
      await recordSecurityEvent({
        eventType: 'token_refresh_failure',
        reason: 'invalid_token',
        userId: typeof decoded?.id === 'string' ? decoded.id : null,
        route: '/api/auth/refresh',
      });
      return next(new ErrorResponse('Invalid refresh token', 401));
    }

    const userId = new mongoose.Types.ObjectId(parsedId.data);
    const oldHash = hashToken(refreshToken);
    const newRefreshToken = generateRefreshToken({ _id: userId });
    const newHash = hashToken(newRefreshToken);

    // Replace the old refresh token hash atomically in one conditional update
    const updatedUser = await User.findOneAndUpdate(
      { _id: { $eq: userId }, refreshTokens: { $eq: oldHash } },
      [
        {
          $set: {
            refreshTokens: {
              $slice: [
                {
                  $concatArrays: [
                    {
                      $filter: {
                        input: { $ifNull: ['$refreshTokens', []] },
                        as: 'tokenHash',
                        cond: { $ne: ['$$tokenHash', oldHash] },
                      },
                    },
                    [newHash],
                  ],
                },
                -5,
              ],
            },
          },
        },
      ],
      { new: true }
    );

    if (!updatedUser) {
      await recordSecurityEvent({
        eventType: 'token_refresh_failure',
        reason: 'token_not_active',
        userId: decoded.id,
        route: '/api/auth/refresh',
      });
      return next(new ErrorResponse('Token is not active or user not found', 401));
    }

    const newAccessToken = generateAccessToken(updatedUser);

    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.status(200).json({
      success: true,
      accessToken: newAccessToken,
    });
  } catch (error) {
    await recordSecurityEvent({
      eventType: 'token_refresh_failure',
      reason: 'refresh_error',
      route: '/api/auth/refresh',
    });
    next(error);
  }
};

// @desc    Logout user
// @route   POST /api/auth/logout
// @access  Private
export const logout = async (req, res, next) => {
  try {
    const refreshToken = req.cookies.refreshToken;
    const isDbConnected = mongoose.connection.readyState === 1;

    if (refreshToken) {
      let user;
      if (isDbConnected) {
        user = await User.findById(req.user._id);
      } else {
        user = await mockStore.findUserById(req.user._id);
      }
      
      if (user) {
        user.refreshTokens = user.refreshTokens.filter(t => t !== hashToken(refreshToken));
        if (isDbConnected) {
          await user.save();
        } else {
          await mockStore.saveUser(user);
        }
      }
    }

    if (isDbConnected) {
      await ActivityLog.create({
        user: req.user._id,
        action: 'user_logout',
        details: 'User logged out.',
      });
    } else {
      await mockStore.createActivity(req.user._id, 'user_logout', 'User logged out.');
    }

    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
    });

    res.status(200).json({
      success: true,
      message: 'Logged out successfully',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get authenticated user info
// @route   GET /api/auth/me
// @access  Private
export const getMe = async (req, res, next) => {
  try {
    const isDbConnected = mongoose.connection.readyState === 1;
    let user, settings;

    if (isDbConnected) {
      user = await User.findById(req.user._id);
      settings = await UserSettings.findOne({ user: req.user._id });
      if (!settings) {
        settings = await UserSettings.create({
          user: req.user._id,
          theme: 'dark',
          highContrast: false,
          reducedMotion: false,
        });
      }
      if (!settings.members || settings.members.length === 0) {
        settings.members = [
          {
            name: user.name || 'Workspace Owner',
            email: user.email,
            avatar: user.avatar || null,
            role: 'owner',
            status: 'active'
          }
        ];
        await settings.save();
      }

      // Check if we need to create a team invitation notification
      const pendingNotif = await Notification.findOne({ user: user._id, title: 'Workspace Team Invitation' });
      if (!pendingNotif) {
        const inviteSettings = await UserSettings.findOne({ "members.email": user.email.toLowerCase() });
        if (inviteSettings) {
          const inviter = await User.findById(inviteSettings.user);
          await Notification.create({
            user: user._id,
            title: 'Workspace Team Invitation',
            message: `You have been invited by ${inviter?.name || inviter?.email || 'a team member'} to join their workspace.`,
            type: 'system',
          });
        }
      }
    } else {
      user = await mockStore.findUserById(req.user._id);
      settings = await mockStore.getSettings(req.user._id);

      const mockNotifs = await mockStore.getNotifications(user._id);
      const pendingNotif = mockNotifs.find(n => n.title === 'Workspace Team Invitation');
      if (!pendingNotif) {
        const inviteSettings = await mockStore.findPendingInvite(user.email);
        if (inviteSettings) {
          const inviter = await mockStore.findUserById(inviteSettings.user);
          await mockStore.createNotification(
            user._id,
            'Workspace Team Invitation',
            `You have been invited by ${inviter?.name || inviter?.email || 'a team member'} to join their workspace.`
          );
        }
      }
    }

    res.status(200).json({
      success: true,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        avatar: user.avatar || '',
        isVerified: user.isVerified,
        createdAt: user.createdAt,
      },
      settings,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Send Login OTP (Passwordless Step 1)
// @route   POST /api/auth/login/send-otp
// @access  Public
export const loginSendOtp = async (req, res, next) => {
  try {
    const validation = loginSendOtpSchema.safeParse(req.body);
    if (!validation.success) {
      const errorMsg = validation.error.errors.map(err => err.message).join(', ');
      return next(new ErrorResponse(errorMsg, 400));
    }

    const { email } = validation.data;
    const normalizedEmail = email.toLowerCase();
    const isDbConnected = mongoose.connection.readyState === 1;

    if (!isDbConnected) {
      return next(new ErrorResponse('OTP sending is temporarily unavailable', 503));
    }

    let user;
    user = await User.findOne({ email: normalizedEmail });

    if (!user) {
      return res.status(200).json({
        success: true,
        message: OTP_SEND_GENERIC_MESSAGE,
      });
    }

    let resendClaim;
    try {
      resendClaim = await claimOtpResend(user._id);
    } catch {
      return next(new ErrorResponse('OTP sending is temporarily unavailable', 503));
    }
    if (!resendClaim.allowed) {
      return next(new ErrorResponse('Please wait before requesting another OTP', 429));
    }

    const otpCode = generateOTP();
const otpExpires = new Date(Date.now() + OTP_VALIDITY_MS);
const otpVerifier = hashOTP(otpCode);

user.otp = {
  verifier: otpVerifier,
  expiresAt: otpExpires,
};

    await user.save();

    // Send email via nodemailer
    await sendEmail({
      email: normalizedEmail,
      subject: 'NovaTask - Login Verification Code',
      html: `
        <div style="font-family: sans-serif; max-width: 500px; margin: auto; padding: 20px; border: 1px solid #e4e4e7; border-radius: 12px; background: #ffffff;">
          <h2 style="color: #6366f1; text-align: center; margin-bottom: 20px;">Your Login Verification Code</h2>
          <p>Hi ${user.name || 'User'},</p>
          <p>Use the following One-Time Password (OTP) code to log in to your NovaTask Workspace:</p>
          <div style="text-align: center; margin: 30px 0;">
            <span style="font-family: monospace; font-size: 32px; font-weight: bold; letter-spacing: 4px; background: #f4f4f5; padding: 12px 24px; border-radius: 8px; color: #09090b; border: 1px solid #e4e4e7; display: inline-block;">${otpCode}</span>
          </div>
          <p style="color: #71717a; font-size: 12px; text-align: center;">This code is valid for 10 minutes. If you did not request this login code, please secure your account.</p>
        </div>
      `
    });

    res.status(200).json({
      success: true,
      message: OTP_SEND_GENERIC_MESSAGE,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify Login OTP (Passwordless Step 2)
// @route   POST /api/auth/login/verify-otp
// @access  Public
export const loginVerifyOtp = async (req, res, next) => {
  try {
    const validation = loginVerifyOtpSchema.safeParse(req.body);
    if (!validation.success) {
      const errorMsg = validation.error.errors.map(err => err.message).join(', ');
      return next(new ErrorResponse(errorMsg, 400));
    }

    const { email, otp } = validation.data;
    const normalizedEmail = email.toLowerCase();
    const isDbConnected = mongoose.connection.readyState === 1;

    if (!isDbConnected) {
      return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
    }

    let user;
    try {
      user = await User.findOne({ email: normalizedEmail })
        .select('+otp.verifier +otp.expiresAt +otpAttempts +otpLockedUntil');
    } catch {
      return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
    }

    if (!user) {
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }

    const now = new Date();
    if (user.otpLockedUntil && new Date(user.otpLockedUntil).getTime() > now.getTime()) {
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }

    const isExpired = !user.otp?.expiresAt ||
      new Date(user.otp.expiresAt).getTime() <= Date.now();
    const isCodeMatch = user.otp ? verifyOTP(otp, user.otp.verifier) : false;

    if (!user.otp || isExpired || !isCodeMatch) {
      try {
        const failedState = await recordOtpFailureAtomically(user._id);
        await recordSecurityEvent({
          eventType: failedState?.otpAttempts >= OTP_FAILURE_LIMIT ? 'otp_account_lockout' : 'otp_verification_failed',
          outcome: failedState?.otpAttempts >= OTP_FAILURE_LIMIT ? 'rejected' : 'failure',
          reason: 'otp_verification_failed',
          userId: user._id,
        });
      } catch {
        return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
      }
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }

    // Success! Clear OTP and mark verified (if not already)
    let consumedUser;
    try {
      consumedUser = await consumeOtpAtomically(user, user.otp.verifier);
    } catch {
      return next(new ErrorResponse('OTP verification is temporarily unavailable', 503));
    }
    if (!consumedUser) {
      return next(new ErrorResponse(OTP_VERIFY_GENERIC_ERROR, 400));
    }
    user = consumedUser;
    await recordSecurityEvent({
      eventType: 'sign_in_success',
      outcome: 'success',
      reason: 'otp_login',
      userId: user._id,
    });

    const refreshToken = generateRefreshToken(user);
    user.refreshTokens = [hashToken(refreshToken)]; // Reset active refresh tokens list on new OTP verify for security

    if (isDbConnected) {
      await user.save();
      await ActivityLog.create({
        user: user._id,
        action: 'user_login',
        details: 'User logged in successfully via passwordless email OTP.',
      });
    } else {
      await mockStore.saveUser(user);
      await mockStore.createActivity(user._id, 'user_login', 'User logged in successfully via passwordless email OTP.');
    }

    const accessToken = generateAccessToken(user);

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.status(200).json({
      success: true,
      accessToken,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        avatar: user.avatar || '',
        isVerified: user.isVerified,
      },
    });
  } catch (error) {
    next(error);
  }
};

