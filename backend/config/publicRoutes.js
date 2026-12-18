import { protect } from '../middleware/authMiddleware.js';

/**
 * ISP-02: Explicit allowlist of routes accessible without an access token.
 * Every other /api route (including /api/voice/process) requires authentication.
 */
export const PUBLIC_ROUTES = Object.freeze([
  Object.freeze({ method: 'GET', path: '/' }),
  Object.freeze({ method: 'GET', path: '/api/auth/google' }),
  Object.freeze({ method: 'GET', path: '/api/auth/google/callback' }),
  Object.freeze({ method: 'POST', path: '/api/auth/register' }),
  Object.freeze({ method: 'POST', path: '/api/auth/verify-otp' }),
  Object.freeze({ method: 'POST', path: '/api/auth/login/send-otp' }),
  Object.freeze({ method: 'POST', path: '/api/auth/login/verify-otp' }),
  Object.freeze({ method: 'POST', path: '/api/auth/refresh' }),
]);

export const normalizeRoutePath = (rawPath) => {
  const withoutQuery = String(rawPath || '').split('?')[0];
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery || '/';
};

export const isPublicRoute = (method, rawPath) => {
  const normalizedMethod = String(method || '').toUpperCase();
  const normalizedPath = normalizeRoutePath(rawPath);
  return PUBLIC_ROUTES.some(
    (route) => route.method === normalizedMethod && route.path === normalizedPath
  );
};

export const requireAuthUnlessPublic = (req, res, next) => {
  if (req.method === 'OPTIONS' || isPublicRoute(req.method, req.originalUrl)) {
    return next();
  }
  return protect(req, res, next);
};
