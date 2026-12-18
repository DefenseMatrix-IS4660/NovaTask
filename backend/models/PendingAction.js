import mongoose from 'mongoose';

const { Schema } = mongoose;
const schema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  action: { type: String, enum: ['createTask', 'updateTask', 'deleteTask', 'logout'], required: true },
  taskId: { type: Schema.Types.ObjectId, ref: 'Task' },
  parameters: { type: Schema.Types.Mixed, required: true },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, default: function () { return new Date(this.createdAt.getTime() + 120000); } },
  used: { type: Boolean, default: false },
}, { minimize: false });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.index({ user: 1, used: 1, expiresAt: 1 });

export default mongoose.model('PendingAction', schema);
