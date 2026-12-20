import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import passport, { googleEnabled } from '../config/passport.js';
import {
  register,
  verifyOtp,
  loginSendOtp,
  loginVerifyOtp,
  refresh,
  logout,
  getMe,
} from '../controllers/authController.js';
import { protect } from '../middleware/authMiddleware.js';
import { authLimiter, refreshLimiter, oauthCallbackLimiter } from '../middleware/rateLimiter.js';
import { ErrorResponse } from '../middleware/errorMiddleware.js';
import OAuthState from '../models/OAuthState.js';
import { generateAccessToken, generateRefreshToken, hashToken } from '../utils/jwt.js';
import { recordSecurityEvent } from '../utils/securityEvent.js';

const router = express.Router();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const getOAuthStateCookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/api/auth/google/callback',
});

export const initiateGoogleAuth = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return next(new ErrorResponse('Authentication service temporarily unavailable', 503));
    }

    const state = crypto.randomBytes(32).toString('hex');
    const browserSecret = crypto.randomBytes(32).toString('hex');

    await OAuthState.create({
      _id: hashToken(state),
      bindingHash: hashToken(browserSecret),
      expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
    });

    res.cookie('oauthState', browserSecret, {
      ...getOAuthStateCookieOptions(),
      maxAge: OAUTH_STATE_TTL_MS,
    });

    return passport.authenticate('google', {
      scope: ['profile', 'email'],
      prompt: 'select_account',
      session: false,
      state,
    })(req, res, next);
  } catch (error) {
    return next(error);
  }
};

export const verifyOAuthState = async (req, res, next) => {
  try {
    const state = typeof req.query?.state === 'string' ? req.query.state : '';
    const browserSecret = typeof req.cookies?.oauthState === 'string' ? req.cookies.oauthState : '';

    res.clearCookie('oauthState', getOAuthStateCookieOptions());

    if (!state || !browserSecret) {
      await recordSecurityEvent({
        eventType: 'oauth_state_failure',
        reason: 'missing_oauth_state',
        route: '/api/auth/google/callback',
      });
      return next(new ErrorResponse('Invalid or expired OAuth state', 403));
    }

    if (mongoose.connection.readyState !== 1) {
      return next(new ErrorResponse('Authentication service temporarily unavailable', 503));
    }

    const consumed = await OAuthState.findOneAndDelete({
      _id: hashToken(state),
      bindingHash: hashToken(browserSecret),
      expiresAt: { $gt: new Date() },
    });

    if (!consumed) {
      await recordSecurityEvent({
        eventType: 'oauth_state_failure',
        reason: 'invalid_or_reused_oauth_state',
        route: '/api/auth/google/callback',
      });
      return next(new ErrorResponse('Invalid or expired OAuth state', 403));
    }

    return next();
  } catch (error) {
    return next(error);
  }
};

// Keep email sign-in available when Google credentials are absent.
router.use('/google', (req, res, next) => {
  if (!googleEnabled) {
    return next(new ErrorResponse('Google sign-in is unavailable', 503));
  }
  return next();
});

router.get('/google', initiateGoogleAuth);
router.get('/google/callback', oauthCallbackLimiter, verifyOAuthState, passport.authenticate('google', {
  failureRedirect: `${process.env.CLIENT_URL || 'http://localhost:5173'}/login?error=auth_failed`,
  session: false,
}), async (req, res, next) => {
  try {
    const accessToken = generateAccessToken(req.user);
    const refreshToken = generateRefreshToken(req.user);

    if (!req.user.refreshTokens || !Array.isArray(req.user.refreshTokens)) {
      req.user.refreshTokens = [];
    }
    req.user.refreshTokens.push(hashToken(refreshToken));
    if (req.user.refreshTokens.length > 5) {
      req.user.refreshTokens.shift();
    }
    if (typeof req.user.save === 'function') {
      await req.user.save();
    }

    // Set during the cross-site redirect back from Google, so sameSite must be 'lax';
    // OTP sign-in (same-site POST in authController.js) uses 'strict'.
    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.cookie('oauthToken', accessToken, {
      httpOnly: false, // client JS needs to read it
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 120000, // 2 mins
    });

    res.redirect(`${process.env.CLIENT_URL || 'http://localhost:5173'}/login`);
  } catch (error) {
    console.error('Google OAuth Callback Error:', error?.message || 'unknown_error');
    res.redirect(`${process.env.CLIENT_URL || 'http://localhost:5173'}/login?error=auth_failed`);
  }
});

// Public Auth Endpoints with rate-limiting
router.post('/register', authLimiter, register);
router.post('/verify-otp', authLimiter, verifyOtp);
router.post('/login/send-otp', authLimiter, loginSendOtp);
router.post('/login/verify-otp', authLimiter, loginVerifyOtp);
router.post('/refresh', refreshLimiter, refresh);

// Protected Auth Endpoints
router.post('/logout', protect, logout);
router.get('/me', protect, getMe);

export default router;
