
import mongoose from 'mongoose';

const securityEventSchema = new mongoose.Schema(
  {
    timestamp: {
      type: Date,
      default: Date.now,
      index: true,
    },
    eventType: {
      type: String,
      required: true,
      trim: true,
    },
    outcome: {
      type: String,
      required: true,
      enum: ['success', 'failure', 'rejected'],
    },
    reason: {
      type: String,
      default: '',
      trim: true,
    },
    userHash: {
      type: String,
      default: null,
    },
    route: {
      type: String,
      default: '',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

securityEventSchema.index(
  { timestamp: 1 },
  { expireAfterSeconds: 90 * 24 * 60 * 60 }
);

const SecurityEvent =
  mongoose.models.SecurityEvent ||
  mongoose.model('SecurityEvent', securityEventSchema);

export default SecurityEvent;
