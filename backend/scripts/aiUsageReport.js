// ISP-03 3.7 / SR3.8: weekly review of the AI usage counts by the policy owner.
// Run from the backend folder:  node scripts/aiUsageReport.js [days]   (default 7)
// Users are listed by account ID only.
import 'dotenv/config';
import mongoose from 'mongoose';
import AiUsage from '../models/AiUsage.js';
import { loadAiBudgets, dayWindow } from '../utils/aiQuota.js';

const days = Number.parseInt(process.argv[2], 10) || 7;
const budgets = loadAiBudgets();
const timeZone = budgets?.timeZone;
// Count back whole calendar days from today's quota day, so clock changes cannot shift the range
const [year, month, day] = dayWindow(new Date(), timeZone).split('-').map(Number);
const firstDay = new Date(Date.UTC(year, month - 1, day - (days - 1))).toISOString().slice(0, 10);

await mongoose.connect(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/novatask');

try {
  console.log(`AI usage review: ${days} days from ${firstDay} (${timeZone || 'America/Los_Angeles'} days)`);
  console.log(
    budgets
      ? `Budgets: user ${budgets.userDaily}/day, application ${budgets.appDaily}/day and ${budgets.appMinute}/minute`
      : 'Budgets: not configured, so Gemini is not being called'
  );

  const appDays = await AiUsage.find({ scope: 'app_day', window: { $gte: firstDay } }).sort({ window: 1 }).lean();
  console.log('\nApplication requests to Gemini per day');
  if (appDays.length === 0) console.log('  none');
  for (const day of appDays) {
    const limit = budgets ? ` of ${budgets.appDaily}` : '';
    console.log(`  ${day.window}  ${day.count}${limit}`);
  }

  const users = await AiUsage.aggregate([
    { $match: { scope: 'user_day', window: { $gte: firstDay } } },
    {
      $group: {
        _id: '$user',
        total: { $sum: '$count' },
        activeDays: { $sum: 1 },
        busiestDay: { $max: '$count' },
      },
    },
    { $sort: { total: -1 } },
    { $limit: 10 },
  ]);
  console.log('\nHeaviest users (account ID, total, active days, busiest day)');
  if (users.length === 0) console.log('  none');
  for (const user of users) {
    const reached = budgets && user.busiestDay >= budgets.userDaily ? '  reached the daily budget' : '';
    console.log(`  ${user._id}  ${user.total}  ${user.activeDays}  ${user.busiestDay}${reached}`);
  }
} finally {
  await mongoose.disconnect();
}
