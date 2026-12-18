import crypto from 'crypto';
import mongoose from 'mongoose';
import SecurityEvent from '../models/SecurityEvent.js';

const FALLBACK_LOG_KEY = 'novatask-security-event-pseudonym-key';

export const pseudonymizeUserId = (userId) => {
  if (!userId) {
    return null;
  }
  const key = process.env.SECURITY_LOG_KEY || process.env.JWT_REFRESH_SECRET || FALLBACK_LOG_KEY;
  return crypto.createHmac('sha256', key).update(String(userId)).digest('hex');
};

/**
 * Record an authentication or session security event without logging raw tokens or PII.
 */
export const recordSecurityEvent = async ({ eventType, reason, userId = null, route = '' }) => {
  const userHash = pseudonymizeUserId(userId);
  if (mongoose.connection.readyState !== 1) {
    console.warn(`[SECURITY EVENT] ${eventType}: ${reason}`);
    return null;
  }

  try {
    return await SecurityEvent.create({
      eventType,
      reason,
      userHash,
      route,
    });
  } catch (error) {
    console.error('[SECURITY EVENT] Failed to persist security event:', error.message);
    return null;
  }
};
