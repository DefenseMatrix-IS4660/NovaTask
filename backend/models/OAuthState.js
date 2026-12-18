import mongoose from 'mongoose';

const OAuthStateSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    bindingHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false }
);

// Remove expired OAuth states automatically
OAuthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const OAuthState =
  mongoose.models.OAuthState || mongoose.model('OAuthState', OAuthStateSchema);

export default OAuthState;
