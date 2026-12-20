import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { signingKeys } from '../config/secrets.js';

export const hashToken = (token) => {
  return crypto.createHash('sha256').update(token).digest('hex');
};

export const generateAccessToken = (user) => jwt.sign(
  { id: user._id, email: user.email, purpose: 'access' },
  signingKeys().access,
  { algorithm: 'HS256', expiresIn: '1h' }
);

export const generateRefreshToken = (user) => jwt.sign(
  { id: user._id, jti: crypto.randomUUID(), purpose: 'refresh' },
  signingKeys().refresh,
  { algorithm: 'HS256', expiresIn: '7d' }
);

const verifyToken = (token, purpose) => {
  const key = signingKeys()[purpose];
  try {
    const claims = jwt.verify(token, key, { algorithms: ['HS256'] });
    return claims.purpose === purpose && typeof claims.id === 'string' && Number.isFinite(claims.exp)
      ? claims
      : null;
  } catch {
    return null;
  }
};

export const verifyAccessToken = (token) => verifyToken(token, 'access');
export const verifyRefreshToken = (token) => verifyToken(token, 'refresh');
