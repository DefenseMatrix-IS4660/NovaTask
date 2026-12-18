import rateLimit from 'express-rate-limit';
import { MongoRateLimitStore } from './rateLimitStore.js';

export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: {
    success: false,
    error: 'Too many requests from this IP, please try again after 15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  // ISP-03 3.2: one count per client shared by all server instances
  store: new MongoRateLimitStore({ prefix: 'api:' }),
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // Limit each IP to 15 login/register attempts per windowMs
  message: {
    success: false,
    error: 'Too many login attempts from this IP, please try again after 15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ISP-02: shared store limiters that fail closed when MongoDB is unavailable
const createStrictAuthLimiter = ({ prefix, max, error }) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    message: {
      success: false,
      error,
    },
    standardHeaders: true,
    legacyHeaders: false,
    store: new MongoRateLimitStore({ prefix, failClosed: true }),
  });

export const refreshLimiter = createStrictAuthLimiter({
  prefix: 'auth-refresh:',
  max: 20,
  error: 'Too many token refresh attempts from this IP, please try again after 15 minutes',
});

export const oauthCallbackLimiter = createStrictAuthLimiter({
  prefix: 'auth-google-callback:',
  max: 15,
  error: 'Too many OAuth callback attempts from this IP, please try again after 15 minutes',
});
