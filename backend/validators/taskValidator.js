import mongoose from 'mongoose';
import { z } from 'zod';

export const TASK_STATUSES = ['todo', 'in_progress', 'review', 'done'];
export const TASK_PRIORITIES = ['low', 'medium', 'high'];
export const TASK_CATEGORIES = ['development', 'design', 'marketing', 'finance', 'operations', 'general'];
export const MAX_TASK_DESCRIPTION_LENGTH = 5000;
export const MAX_TASK_SEARCH_LENGTH = 100;
export const MAX_TASK_PAGE_SIZE = 50;

export const objectIdSchema = z
  .string()
  .length(24, 'Invalid task ID')
  .regex(/^[a-f\d]{24}$/i, 'Invalid task ID');

export const taskIdSchema = z.union([
  z.instanceof(mongoose.Types.ObjectId),
  objectIdSchema.transform((val) => new mongoose.Types.ObjectId(val)),
]);

const assigneeSchema = z.object({
  _id: objectIdSchema.optional(),
  name: z.string().trim().max(100, 'Assignee name cannot exceed 100 characters').nullable().optional(),
  email: z
    .string()
    .trim()
    .email('Assignee must have a valid email address')
    .max(254, 'Assignee email cannot exceed 254 characters')
    .transform((val) => val.toLowerCase()),
  avatar: z.string().max(2048, 'Assignee avatar URL cannot exceed 2048 characters').nullable().optional(),
}).strict();

export const createTaskSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(100, 'Title cannot exceed 100 characters'),
  description: z
    .string()
    .max(MAX_TASK_DESCRIPTION_LENGTH, `Description cannot exceed ${MAX_TASK_DESCRIPTION_LENGTH} characters`)
    .optional(),
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  category: z.enum(TASK_CATEGORIES).optional(),
  dueDate: z
    .string()
    .refine((val) => !Number.isNaN(Date.parse(val)), 'Invalid due date')
    .optional()
    .nullable(),
  position: z.number().int().min(0).max(100000).optional(),
  assignee: assigneeSchema.optional().nullable(),
  assignees: z.array(assigneeSchema).max(50, 'Cannot assign more than 50 members').optional().nullable(),
}).strict();

export const updateTaskSchema = createTaskSchema.partial().strict();

const positiveIntParam = (max, label) =>
  z
    .union([
      z.string().regex(/^\d+$/, `${label} must be a positive integer`).transform(Number),
      z.number().int(),
    ])
    .refine((val) => Number.isSafeInteger(val) && val >= 1 && val <= max, {
      message: `${label} must be between 1 and ${max}`,
    });

const hasControlChars = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f) {
      return true;
    }
  }
  return false;
};

export const taskQuerySchema = z.object({
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  category: z.enum(TASK_CATEGORIES).optional(),
  search: z
    .string()
    .refine((val) => !hasControlChars(val), 'Search query cannot contain control characters')
    .transform((val) => val.trim())
    .refine(
      (val) => val.length <= MAX_TASK_SEARCH_LENGTH,
      `Search query cannot exceed ${MAX_TASK_SEARCH_LENGTH} characters`
    )
    .optional(),
  page: positiveIntParam(10000, 'Page').optional(),
  limit: positiveIntParam(MAX_TASK_PAGE_SIZE, 'Limit').optional(),
}).strict();

const bulkIdsSchema = z
  .array(objectIdSchema)
  .min(1, 'Task IDs are required')
  .max(100, 'Cannot process more than 100 tasks at once');

export const bulkTasksSchema = z.discriminatedUnion('action', [
  z.object({
    ids: bulkIdsSchema,
    action: z.literal('delete'),
  }).strict(),
  z.object({
    ids: bulkIdsSchema,
    action: z.literal('update_status'),
    value: z.enum(TASK_STATUSES),
  }).strict(),
  z.object({
    ids: bulkIdsSchema,
    action: z.literal('update_priority'),
    value: z.enum(TASK_PRIORITIES),
  }).strict(),
  z.object({
    ids: bulkIdsSchema,
    action: z.literal('update_category'),
    value: z.enum(TASK_CATEGORIES),
  }).strict(),
]);

export const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

