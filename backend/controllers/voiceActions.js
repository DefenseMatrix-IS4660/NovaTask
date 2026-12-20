import mongoose from 'mongoose';
import { z } from 'zod';
import PendingAction from '../models/PendingAction.js';
import Task from '../models/Task.js';
import { createTaskSchema } from '../validators/taskValidator.js';
import { createTask, updateTask, deleteTask } from './taskController.js';
import { recordSecurityEvent } from '../utils/securityEvent.js';

const title = z.string().trim().min(1).max(100);
const objectId = z.string().length(24).regex(/^[a-f\d]{24}$/i)
  .transform(value => new mongoose.Types.ObjectId(value));
const empty = z.object({}).strict();
const target = empty.extend({ taskTitle: title });
const fields = {
  title, description: z.string().trim().max(5000),
  priority: createTaskSchema.shape.priority.unwrap(),
  category: createTaskSchema.shape.category.unwrap(),
  status: createTaskSchema.shape.status.unwrap(),
  dueDate: z.string().datetime({ offset: true }).or(z.string().date()),
};

export const voiceInput = empty.extend({
  transcript: z.string().trim().min(1).max(4000),
  context: empty.extend({ taskId: objectId.optional(), taskTitle: title }).optional(),
});

const schemas = new Map(Object.entries({
  navigatePage: empty.extend({ page: z.enum(['dashboard', 'tasks', 'settings', 'profile', 'login', 'register']) }),
  loginOAuth: empty.extend({ provider: z.literal('google') }),
  loginEmail: empty, openTaskModal: empty, logout: empty,
  askSelectTaskToEdit: empty, askSelectTaskToDelete: empty,
  askEditDetails: target, askDeleteConfirmation: target, deleteTask: target,
  createTask: empty.extend({
    title, description: fields.description.optional(),
    priority: fields.priority.optional(), category: fields.category.optional(),
  }),
  updateTask: z.discriminatedUnion('field', Object.entries(fields).map(([field, value]) =>
    target.extend({ field: z.literal(field), value }))),
}));

function audit(action, decision) {
  console.info('[ISP-04]', { action: schemas.has(action) ? action : 'unknown', decision });
  if (decision === 'rejected') {
    void recordSecurityEvent({
      eventType: 'assistant_action_rejected',
      outcome: 'rejected',
      reason: schemas.has(action) ? action : 'unknown',
    });
  }
}

export function rejectVoice(res, action, status = 400) {
  audit(action, 'rejected');
  const error = status === 410 ? 'Proposal expired or unavailable.' : 'Voice action unavailable. Please try again.';
  return res.status(status).json({ success: false, error });
}

const messages = {
  loginEmail: 'Opening email sign in.', loginOAuth: 'Opening Google sign in.',
  openTaskModal: 'Opening new task dialog.', askEditDetails: 'What would you like to change?',
  askSelectTaskToEdit: 'Which task would you like to edit?',
  askSelectTaskToDelete: 'Which task would you like to delete?',
};

function resolveTarget(user, taskTitle, taskId) {
  // Only validated scalar values and server-defined equality predicates reach MongoDB.
  if (taskId !== undefined && !(taskId instanceof mongoose.Types.ObjectId)) {
    throw new TypeError('Invalid task identifier');
  }
  const literalTitle = title.parse(taskTitle);
  const filter = taskId === undefined
    ? { user, title: { $eq: literalTitle } }
    : { user, title: { $eq: literalTitle }, _id: taskId };
  return Task.find(filter).collation({ locale: 'en', strength: 2 }).select('title').limit(2).lean();
}

// Constrain explicit date edits independently of the provider's chosen tool.
function matchesRequest({ transcript, context }, action, parameters) {
  if (/\b(due date|deadline|change date|set date|reschedule)\b/i.test(transcript)
      && !/^(create|add|new|delete|remove)\b/i.test(transcript)) {
    if (action !== 'updateTask' || parameters.field !== 'dueDate') return false;
    if (context && parameters.taskTitle.toLowerCase() !== context.taskTitle.toLowerCase()) return false;
  }
  return true;
}

async function storeProposal(res, user, action, parameters, taskId) {
  const pending = await PendingAction.create({ user, action, taskId, parameters });
  audit(action, 'proposed');
  return res.json({
    action: 'confirmAction', pendingId: pending._id, expiresAt: pending.expiresAt,
    operation: action, taskId: pending.taskId, parameters, response: 'Review and confirm this action.',
  });
}

export async function propose(user, input, res, intent) {
  const action = intent.action === 'askDeleteConfirmation' ? 'deleteTask' : intent.action;
  const parsed = schemas.get(action)?.safeParse(intent.parameters);
  if (!parsed?.success) return rejectVoice(res, action);
  const parameters = parsed.data;
  if (!matchesRequest(input, action, parameters)) return rejectVoice(res, action);
  try {
    if (action === 'navigatePage' || (Object.hasOwn(messages, action) && action !== 'askEditDetails')) {
      return res.json({ action, parameters, response: messages[action] ?? 'Opening ' + parameters.page + '.' });
    }
    if (mongoose.connection.readyState !== 1) return rejectVoice(res, action, 503);
    if (!(user instanceof mongoose.Types.ObjectId)) return rejectVoice(res, action, 403);
    let task;
    if (parameters.taskTitle) {
      const matches = await resolveTarget(user, parameters.taskTitle, input.context?.taskId);
      if (!matches.length) return rejectVoice(res, action, 404);
      if (matches.length > 1) {
        audit(action, 'ambiguous');
        return res.json({ action: 'none', parameters: {}, response: 'Several tasks match. Please give one a unique title and try again.' });
      }
      [task] = matches;
      parameters.taskTitle = task.title;
      if (action === 'askEditDetails') {
        return res.json({ action, parameters: { taskId: task._id, ...parameters }, response: messages[action] });
      }
    }
    return await storeProposal(res, user, action, parameters, task?._id);
  } catch {
    return rejectVoice(res, action, 503);
  }
}

const handlers = { createTask, updateTask, deleteTask };

async function executeStored(user, res, pending) {
  const { action } = pending;
  const params = schemas.get(action).parse(pending.parameters);
  if (action === 'logout') {
    audit(action, 'confirmed');
    return res.json({ success: true, action });
  }
  if (mongoose.connection.readyState !== 1 || (action !== 'createTask' && !pending.taskId)) {
    return rejectVoice(res, action, 503);
  }
  const body = action === 'updateTask' ? { [params.field]: params.value } : params;
  // Use the same owner checks, validators, Kanban ordering and activity logs as /tasks.
  const request = { user, params: { id: pending.taskId }, body };
  res.once('finish', () => {
    if (res.statusCode < 300) audit(action, 'confirmed');
  });
  return await handlers[action](request, res, err => rejectVoice(res, action, err.statusCode || 503));
}

export const decide = (cancel) => async (req, res) => {
  let action;
  try {
    if (!req.is('application/json')) return rejectVoice(res, action, 415);
    const pendingId = objectId.safeParse(req.params.id);
    if (!pendingId.success || !empty.safeParse(req.body).success || Object.keys(req.query).length) {
      return rejectVoice(res, action);
    }
    if (mongoose.connection.readyState !== 1) return rejectVoice(res, action, 503);
    if (!(req.user._id instanceof mongoose.Types.ObjectId)) return rejectVoice(res, action, 403);
    const owner = { _id: pendingId.data, user: req.user._id };
    const pending = await PendingAction.findOneAndUpdate(
      { ...owner, used: false, expiresAt: { $gt: new Date() } },
      { $set: { used: true } }, { new: true }
    ).lean();
    if (!pending) {
      const previous = await PendingAction.findOne(owner).select('action').lean();
      return rejectVoice(res, previous?.action, 410);
    }
    action = pending.action;
    if (cancel) {
      audit(action, 'cancelled');
      return res.json({ success: true, cancelled: true });
    }
    return await executeStored(req.user, res, pending);
  } catch {
    return rejectVoice(res, action, 503);
  }
};
