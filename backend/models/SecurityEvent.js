import mongoose from 'mongoose';

const RETENTION_SECONDS = 90 * 24 * 60 * 60; // 90 days

const SecurityEventSchema = new mongoose.Schema(
  {
    eventType: {
      type: String,
      required: true,
      enum: [
        'token_refresh_failure',
        'oauth_state_failure',
        'google_id_mismatch',
        'oauth_unverified_email',
        'rate_limit_store_unavailable',
      ],
    },
    reason: {
      type: String,
      required: true,
    },
    userHash: {
      type: String,
      default: null,
    },
    route: {
      type: String,
      default: '',
    },
    createdAt: {
      type: Date,
      default: Date.now,
      expires: RETENTION_SECONDS,
    },
  },
  { versionKey: false }
);

const SecurityEvent =
  mongoose.models.SecurityEvent || mongoose.model('SecurityEvent', SecurityEventSchema);

export default SecurityEvent;
