import mongoose from 'mongoose';

// ISP-03 3.3: one counter document per budget window, shared by every server instance.
// _id names the window, for example "user:<userId>:day:2026-12-17", "app:day:2026-12-17"
// or "app:minute:2026-12-17T13:45".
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
