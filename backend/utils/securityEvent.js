import crypto from 'crypto';
import mongoose from 'mongoose';
import SecurityEvent from '../models/SecurityEvent.js';

export const pseudonymizeUserId = (userId) => {
  if (!userId) {
    return null;
  }
  const key = process.env.SECURITY_LOG_KEY || process.env.JWT_REFRESH_SECRET;
  if (!key) return null;
  return crypto.createHmac('sha256', key).update(String(userId)).digest('hex');
};

/**
 * Record an authentication or session security event without logging raw tokens or PII.
 */
export const recordSecurityEvent = async ({
  eventType,
  outcome = 'failure',
  reason = '',
  userId = null,
  route = '',
}) => {
  const userHash = pseudonymizeUserId(userId);
  if (mongoose.connection.readyState !== 1) {
    console.warn('Security event not recorded', { eventType, reason });
    return null;
  }

  try {
    return await SecurityEvent.create({
      timestamp: new Date(),
      eventType,
      outcome,
      reason,
      userHash,
      route,
    });
  } catch {
    return null;
  }
};
