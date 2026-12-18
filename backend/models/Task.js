import mongoose from 'mongoose';

const TaskSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: [true, 'Please add a task title'],
      trim: true,
      maxlength: [100, 'Title cannot be more than 100 characters'],
    },
    description: {
      type: String,
      trim: true,
      maxlength: [5000, 'Description cannot be more than 5000 characters'],
      default: '',
    },
    status: {
      type: String,
      enum: ['todo', 'in_progress', 'review', 'done'],
      default: 'todo',
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high'],
      default: 'medium',
    },
    category: {
      type: String,
      enum: ['development', 'design', 'marketing', 'finance', 'operations', 'general'],
      default: 'general',
    },
    dueDate: {
      type: Date,
      default: null,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    position: {
      type: Number,
      default: 0, // For sorting Kanban and list views
    },
    assignee: {
      name: { type: String, default: null },
      email: { type: String, lowercase: true, trim: true, default: null },
      avatar: { type: String, default: null },
    },
    assignees: [{
      name: { type: String, default: null },
      email: { type: String, lowercase: true, trim: true, default: null },
      avatar: { type: String, default: null },
    }],
  },
  {
    timestamps: true,
  }
);

export default mongoose.model('Task', TaskSchema);
