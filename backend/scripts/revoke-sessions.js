import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/User.js';

if (!process.argv.includes('--confirm-all') || !process.env.MONGODB_URI) {
  console.error('Set MONGODB_URI and pass --confirm-all to revoke all refresh sessions.');
  process.exitCode = 1;
} else {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    const result = await User.updateMany(
      { 'refreshTokens.0': { $exists: true } },
      { $set: { refreshTokens: [] } }
    );
    console.log('Accounts with refresh sessions revoked:', result.modifiedCount);
  } catch {
    console.error('Session revocation failed. Check database access before retrying.');
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
