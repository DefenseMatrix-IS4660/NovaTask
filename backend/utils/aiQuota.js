import { randomUUID } from 'node:crypto';
import AiUsage from '../models/AiUsage.js';

// ISP-03 3.4: fixed values from the policy
const USER_DAILY_CAP = 20;
const PROVIDER_RESERVE_PERCENT = 10;
// Daily counts are kept for the weekly usage review and follow-up (ISP-03 3.7)
const DAY_COUNTER_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MINUTE_COUNTER_RETENTION_MS = 60 * 60 * 1000;
// Google resets the Gemini API daily quota at midnight Pacific time
const DEFAULT_QUOTA_TIME_ZONE = 'America/Los_Angeles';

class BudgetSpentError extends Error {
  constructor(scope) {
    super(`AI budget spent: ${scope}`);
    this.scope = scope;
  }
}

const positiveInteger = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

// A configured override can lower a budget but never raise it above the policy value
const lowerOf = (policyValue, override) => {
  const number = positiveInteger(override);
  return number ? Math.min(policyValue, number) : policyValue;
};

const isValidTimeZone = (timeZone) => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return true;
  } catch {
    return false;
  }
};

/**
 * ISP-03 3.4 and 3.5: budgets are calculated from the verified Gemini limits and the
 * expected number of users recorded in configuration. Returns null when they have not
 * been recorded, and Gemini is then not called.
 */
export const loadAiBudgets = (env = process.env) => {
  const providerDaily = positiveInteger(env.GEMINI_DAILY_LIMIT);
  const providerMinute = positiveInteger(env.GEMINI_MINUTE_LIMIT);
  const expectedUsers = positiveInteger(env.AI_EXPECTED_USERS);
  const timeZone = env.GEMINI_QUOTA_TIME_ZONE || DEFAULT_QUOTA_TIME_ZONE;

  if (!providerDaily || !providerMinute || !expectedUsers || !isValidTimeZone(timeZone)) {
    return null;
  }

  // Usable allowance: the verified daily limit minus a 10 percent reserve
  const usable = providerDaily - Math.ceil((providerDaily * PROVIDER_RESERVE_PERCENT) / 100);

  const budgets = {
    // Fixed by the policy: the lower of 20 and the usable allowance divided by the expected users
    userDaily: Math.min(USER_DAILY_CAP, Math.floor(usable / expectedUsers)),
    // The application budgets must not exceed these values, so configuration may only lower them
    appDaily: lowerOf(usable, env.AI_APP_DAILY_BUDGET),
    // Must stay below the provider's per-minute limit
    appMinute: lowerOf(providerMinute - 1, env.AI_APP_MINUTE_BUDGET),
    timeZone,
  };

  if (budgets.userDaily < 1 || budgets.appDaily < 1 || budgets.appMinute < 1) {
    return null;
  }
  return budgets;
};

// The provider's day (YYYY-MM-DD in the quota time zone), so daily budgets reset with Gemini's quota
export const dayWindow = (now, timeZone = DEFAULT_QUOTA_TIME_ZONE) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type) => parts.find((p) => p.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

// The per-minute budget is a rolling 60-second window held in one document
export const APP_MINUTE_ID = 'app:minute';
const MINUTE_MS = 60 * 1000;

/**
 * ISP-03 3.3: reserve one unit from the user's daily budget and the application's daily and
 * per-minute budgets in one MongoDB transaction, all or none, before Gemini is called.
 * The per-minute budget counts the calls reserved in the last 60 seconds, so no 60-second
 * period can exceed it, whatever the provider's window alignment.
 *
 * Returns one of:
 *   { status: 'reserved', reservation }  Gemini may be called
 *   { status: 'user_limit' }             the user's daily budget is spent (HTTP 429)
 *   { status: 'app_limit', scope }       an application budget is spent (local parser)
 *   { status: 'unavailable', reason }    budgets not configured, MongoDB down or the
 *                                        transaction failed (local parser, Gemini not called)
 */
export const reserveAiUnits = async (
  userId,
  { budgets = loadAiBudgets(), now: fixedNow, model = AiUsage } = {}
) => {
  if (!budgets) {
    return { status: 'unavailable', reason: 'budgets_not_configured' };
  }
  if (model.db.readyState !== 1) {
    return { status: 'unavailable', reason: 'database_unavailable' };
  }

  const user = String(userId);
  let reservation;

  let session;
  try {
    session = await model.db.startSession();
    await session.withTransaction(async () => {
      // Read the time on every attempt, so a retried transaction counts in the current windows
      const now = fixedNow ?? new Date();
      const day = dayWindow(now, budgets.timeZone);
      const dayExpiry = new Date(now.getTime() + DAY_COUNTER_RETENTION_MS);

      // The user's budget is checked first, so a spent user budget always gives HTTP 429
      const dayCounters = [
        { _id: `user:${user}:day:${day}`, scope: 'user_day', user, window: day, limit: budgets.userDaily, expiresAt: dayExpiry },
        { _id: `app:day:${day}`, scope: 'app_day', user: null, window: day, limit: budgets.appDaily, expiresAt: dayExpiry },
      ];

      for (const { _id, limit, ...fields } of dayCounters) {
        // Create the day's counter if it does not exist yet
        await model.updateOne(
          { _id },
          { $setOnInsert: { ...fields, count: 0 } },
          { upsert: true, session }
        );
        // Take one unit only while the counter is below its limit
        const reserved = await model.findOneAndUpdate(
          { _id, count: { $lt: limit } },
          { $inc: { count: 1 } },
          { new: true, session }
        );
        if (!reserved) {
          // Aborts the transaction, so units already taken in this request are rolled back
          throw new BudgetSpentError(fields.scope);
        }
      }

      // Application per-minute budget: the calls reserved in the last 60 seconds
      await model.updateOne(
        { _id: APP_MINUTE_ID },
        {
          $setOnInsert: {
            scope: 'app_minute',
            user: null,
            window: 'last 60 seconds',
            calls: [],
            expiresAt: new Date(now.getTime() + MINUTE_COUNTER_RETENTION_MS),
          },
        },
        { upsert: true, session }
      );
      const minute = await model.findById(APP_MINUTE_ID).session(session).lean();
      const recent = (minute.calls || []).filter((call) => call.at.getTime() > now.getTime() - MINUTE_MS);
      if (recent.length >= budgets.appMinute) {
        throw new BudgetSpentError('app_minute');
      }
      const callId = randomUUID();
      // A concurrent reservation that wrote this document first makes this transaction retry
      await model.updateOne(
        { _id: APP_MINUTE_ID },
        {
          $set: {
            calls: [...recent, { id: callId, at: now }],
            count: recent.length + 1,
            expiresAt: new Date(now.getTime() + MINUTE_COUNTER_RETENTION_MS),
          },
        },
        { session }
      );

      // The units this request holds, so it can release only its own
      reservation = { ids: dayCounters.map((counter) => counter._id), minuteCallId: callId, released: false };
    });

    return { status: 'reserved', reservation };
  } catch (error) {
    if (error instanceof BudgetSpentError) {
      return error.scope === 'user_day'
        ? { status: 'user_limit', scope: error.scope }
        : { status: 'app_limit', scope: error.scope };
    }
    console.error('[AI QUOTA] Reservation failed:', error.message);
    return { status: 'unavailable', reason: 'reservation_failed' };
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

/**
 * ISP-03 3.3: give back the units of one reservation, only when the Gemini request was never
 * sent. A reservation is released at most once.
 */
export const releaseAiUnits = async (reservation, { model = AiUsage } = {}) => {
  if (!reservation || reservation.released) {
    return false;
  }
  reservation.released = true;

  let session;
  try {
    session = await model.db.startSession();
    await session.withTransaction(async () => {
      await model.updateMany(
        { _id: { $in: reservation.ids }, count: { $gt: 0 } },
        { $inc: { count: -1 } },
        { session }
      );
      // Remove only this request's call from the rolling minute window
      await model.updateOne(
        { _id: APP_MINUTE_ID, 'calls.id': reservation.minuteCallId },
        { $pull: { calls: { id: reservation.minuteCallId } }, $inc: { count: -1 } },
        { session }
      );
    });
    return true;
  } catch (error) {
    console.error('[AI QUOTA] Release failed:', error.message);
    return false;
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};
