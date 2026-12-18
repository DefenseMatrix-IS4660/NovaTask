import mongoose from 'mongoose';
import { MemoryStore } from 'express-rate-limit';
import { ErrorResponse } from './errorMiddleware.js';

export const RateLimitHitSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    hits: { type: Number, default: 0 },
    resetAt: { type: Date, required: true },
  },
  { versionKey: false }
);

// MongoDB removes a client's count once its window has ended
RateLimitHitSchema.index({ resetAt: 1 }, { expireAfterSeconds: 0 });

const RateLimitHit = mongoose.models.RateLimitHit || mongoose.model('RateLimitHit', RateLimitHitSchema);

/**
 * ISP-03 3.2 / SR3.2: a rate limiter store shared by every server instance, so serverless
 * instances keep one request count per client instead of one each. While MongoDB is
 * unavailable it counts in memory, as the limiter did before.
 */
export class MongoRateLimitStore {
  constructor({ prefix = 'rl:', model = RateLimitHit, failClosed = false } = {}) {
    this.prefix = prefix;
    this.model = model;
    this.localKeys = false;
    this.failClosed = failClosed;
    this.fallback = failClosed ? null : new MemoryStore();
  }

  init(options) {
    this.windowMs = options.windowMs;
    this.fallback?.init(options);
  }

  usesDatabase() {
    return this.model.db.readyState === 1;
  }

  async get(key) {
    if (!this.usesDatabase()) {
      if (this.failClosed) {
        throw new ErrorResponse('Rate limit store unavailable', 503);
      }
      return this.fallback.get(key);
    }
    try {
      const doc = await this.model.collection.findOne({ _id: this.prefix + key });
      if (!doc || doc.resetAt <= new Date()) {
        return undefined;
      }
      return { totalHits: doc.hits, resetTime: doc.resetAt };
    } catch (error) {
      console.error('[RATE LIMIT] Shared store unavailable:', error.message);
      if (this.failClosed) {
        throw new ErrorResponse('Rate limit store unavailable', 503);
      }
      return this.fallback.get(key);
    }
  }

  async increment(key) {
    if (!this.usesDatabase()) {
      if (this.failClosed) {
        throw new ErrorResponse('Rate limit store unavailable', 503);
      }
      return this.fallback.increment(key);
    }
    try {
      const now = new Date();
      // A new window starts when there is no count yet or the old window has ended
      const windowEnded = {
        $or: [{ $eq: [{ $type: '$resetAt' }, 'missing'] }, { $lte: ['$resetAt', now] }],
      };
      const doc = await this.model.collection.findOneAndUpdate(
        { _id: this.prefix + key },
        [
          {
            $set: {
              hits: { $cond: [windowEnded, 1, { $add: ['$hits', 1] }] },
              resetAt: { $cond: [windowEnded, new Date(now.getTime() + this.windowMs), '$resetAt'] },
            },
          },
        ],
        { upsert: true, returnDocument: 'after' }
      );
      return { totalHits: doc.hits, resetTime: doc.resetAt };
    } catch (error) {
      console.error('[RATE LIMIT] Shared store unavailable:', error.message);
      if (this.failClosed) {
        throw new ErrorResponse('Rate limit store unavailable', 503);
      }
      return this.fallback.increment(key);
    }
  }

  async decrement(key) {
    if (!this.usesDatabase()) {
      return this.fallback?.decrement(key);
    }
    try {
      await this.model.collection.updateOne(
        { _id: this.prefix + key, hits: { $gt: 0 } },
        { $inc: { hits: -1 } }
      );
    } catch (error) {
      console.error('[RATE LIMIT] Shared store unavailable:', error.message);
    }
  }

  async resetKey(key) {
    await this.fallback?.resetKey(key);
    if (!this.usesDatabase()) {
      return;
    }
    try {
      await this.model.collection.deleteOne({ _id: this.prefix + key });
    } catch (error) {
      console.error('[RATE LIMIT] Shared store unavailable:', error.message);
    }
  }
}
