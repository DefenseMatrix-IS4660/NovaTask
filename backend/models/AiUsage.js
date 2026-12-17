import mongoose from 'mongoose';

const AiCallSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false }
);

// ISP-03 3.3: budget counters shared by every server instance.
// Daily counters: one document per day, for example "user:<userId>:day:2026-12-17" and
// "app:day:2026-12-17". Per-minute budget: one document, "app:minute", holding the Gemini
// calls reserved in the last 60 seconds (a rolling window).
export const AiUsageSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    scope: {
      type: String,
      enum: ['user_day', 'app_day', 'app_minute'],
      required: true,
    },
    user: { type: String, default: null },
    window: { type: String, required: true },
    count: { type: Number, default: 0, min: 0 },
    calls: { type: [AiCallSchema], default: undefined },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false }
);

// MongoDB removes a counter once its retention period ends
AiUsageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Weekly usage review (ISP-03 3.7)
AiUsageSchema.index({ scope: 1, window: 1 });

const AiUsage = mongoose.models.AiUsage || mongoose.model('AiUsage', AiUsageSchema);

export default AiUsage;
