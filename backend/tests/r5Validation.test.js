// R5 / ISP-05 verification: tests T15 to T17 (risk assessment Table 15),
// >5,000 character description check, User.js ReDoS-safe email regex, and voice body schema (T3-02).
import { describe, test, before, after, beforeEach } from 'node:test';
import { testSigningKeys } from './support/signingKeys.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

import taskRoutes from '../routes/taskRoutes.js';
import voiceRoutes from '../routes/voiceRoutes.js';
import { errorHandler } from '../middleware/errorMiddleware.js';
import {
  getTasks,
  createTask,
  updateTask,
  deleteTask,
  bulkTasksAction,
} from '../controllers/taskController.js';
import User from '../models/User.js';
import Task from '../models/Task.js';
import ActivityLog from '../models/ActivityLog.js';
import { generateAccessToken } from '../utils/jwt.js';

let mongoServer;
let server;
let baseUrl;
let owner;
let other;

const requestJson = async (path, { method = 'GET', user = owner, body } = {}) => {
  const headers = {};
  if (user) {
    headers.Authorization = `Bearer ${generateAccessToken(user)}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
};

before(async () => {
  Object.assign(process.env, testSigningKeys());
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri('r5_validation_test'));

  [owner, other] = await User.create([
    { name: 'R5 Owner', email: 'r5.owner@example.com', isVerified: true },
    { name: 'R5 Other', email: 'r5.other@example.com', isVerified: true },
  ]);

  const app = express();
  app.use(express.json());
  app.use('/api/tasks', taskRoutes);
  app.use('/api/voice', voiceRoutes);
  app.use(errorHandler);

  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await Promise.all([Task.deleteMany({}), ActivityLog.deleteMany({})]);
});

describe('R5 / ISP-05 Input Validation and NoSQL Injection Prevention', () => {
  test('T15: GET /api/tasks validates query params, rejects unknown fields, operators, and control characters, and escapes search regex', async () => {
    const invalidQueries = [
      '?unknown=1',
      '?$where=1',
      '?status=invalid_status',
      '?priority=urgent',
      '?category=invalid_cat',
      '?status[$ne]=done',
      '?search[$regex]=.*',
      '?search=%00',
      '?search=hello%00world',
      '?search=%1f',
      '?search=%0a',
      `?search=${'a'.repeat(101)}`,
      '?page=0',
      '?page=-1',
      '?page=1.5',
      '?page=abc',
      '?limit=0',
      '?limit=51',
    ];

    for (const qs of invalidQueries) {
      const res = await requestJson(`/api/tasks${qs}`);
      assert.equal(res.status, 400, `Expected 400 for query ${qs}`);
      assert.equal(res.data.success, false);
    }

    // Seed tasks for regex escaping test
    await Task.create([
      {
        user: owner._id,
        title: 'Fix [urgent].*+? bug',
        description: 'Literal metacharacters',
        status: 'todo',
        priority: 'high',
        category: 'development',
      },
      {
        user: owner._id,
        title: 'urgent123 task',
        description: 'Should not match escaped literal search',
        status: 'todo',
        priority: 'low',
        category: 'general',
      },
    ]);

    // Escaped search must match only the literal metacharacter title, not urgent123
    const searchRes = await requestJson(
      `/api/tasks?search=${encodeURIComponent('[urgent].*+?')}&status=todo&priority=high&category=development`
    );
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.data.count, 1);
    assert.equal(searchRes.data.data[0].title, 'Fix [urgent].*+? bug');
  });

  test('T16: List tasks on a large test data set: at most 50 results per page; query stops at 2 seconds', async (t) => {
    await Task.insertMany(
      Array.from({ length: 58 }, (_, i) => ({
        user: owner._id,
        title: `Paged task ${i + 1}`,
        position: i + 1,
      }))
    );

    const page1 = await requestJson('/api/tasks');
    assert.equal(page1.status, 200);
    assert.equal(page1.data.limit, 50);
    assert.equal(page1.data.count, 50);
    assert.equal(page1.data.data.length, 50);
    assert.equal(page1.data.total, 58);
    assert.equal(page1.data.totalPages, 2);

    const page2 = await requestJson('/api/tasks?page=2');
    assert.equal(page2.status, 200);
    assert.equal(page2.data.page, 2);
    assert.equal(page2.data.count, 8);
    assert.equal(page2.data.data.length, 8);

    const tooLargePage = await requestJson('/api/tasks?limit=51');
    assert.equal(tooLargePage.status, 400);

    // Verify maxTimeMS(2000) is set on both Task.find and Task.countDocuments
    const originalFind = Task.find.bind(Task);
    const originalCount = Task.countDocuments.bind(Task);
    const findMaxTimeCalls = [];
    const countMaxTimeCalls = [];

    t.mock.method(Task, 'find', (...args) => {
      const query = originalFind(...args);
      const originalMaxTime = query.maxTimeMS.bind(query);
      query.maxTimeMS = (ms) => {
        findMaxTimeCalls.push(ms);
        return originalMaxTime(ms);
      };
      return query;
    });

    t.mock.method(Task, 'countDocuments', (...args) => {
      const query = originalCount(...args);
      const originalMaxTime = query.maxTimeMS.bind(query);
      query.maxTimeMS = (ms) => {
        countMaxTimeCalls.push(ms);
        return originalMaxTime(ms);
      };
      return query;
    });

    const timedRes = await requestJson('/api/tasks?page=1&limit=10');
    assert.equal(timedRes.status, 200);
    assert.equal(timedRes.data.count, 10);
    assert.deepEqual(findMaxTimeCalls, [2000]);
    assert.deepEqual(countMaxTimeCalls, [2000]);
  });

  test("T17: Create accounts with similar addresses using '.' and '+' and assign tasks to one of them: each account sees only its own or exactly assigned tasks", async () => {
    const [dotAccount, xAccount, plusAccount] = await User.create([
      { name: 'Dot Account', email: 'a.b@example.com', isVerified: true },
      { name: 'X Account', email: 'axb@example.com', isVerified: true },
      { name: 'Plus Account', email: 'a.b+1@example.com', isVerified: true },
    ]);

    await Task.create([
      {
        user: owner._id,
        title: 'Task for a.b',
        assignee: { name: 'Dot Account', email: 'A.B@Example.COM' },
      },
      {
        user: owner._id,
        title: 'Task for a.b+1',
        assignees: [{ name: 'Plus Account', email: 'a.b+1@example.com' }],
      },
      {
        user: xAccount._id,
        title: 'Owned by axb',
      },
    ]);

    const dotRes = await requestJson('/api/tasks', { user: dotAccount });
    assert.equal(dotRes.status, 200);
    assert.deepEqual(dotRes.data.data.map((item) => item.title), ['Task for a.b']);

    const xRes = await requestJson('/api/tasks', { user: xAccount });
    assert.equal(xRes.status, 200);
    assert.deepEqual(xRes.data.data.map((item) => item.title), ['Owned by axb']);

    const plusRes = await requestJson('/api/tasks', { user: plusAccount });
    assert.equal(plusRes.status, 200);
    assert.deepEqual(plusRes.data.data.map((item) => item.title), ['Task for a.b+1']);
  });

  test('Rejects descriptions over 5,000 characters, invalid assignee emails, unknown fields, and invalid task IDs on create/update/delete', async (t) => {
    const tooLongDescription = 'x'.repeat(5001);
    const maxDescription = 'x'.repeat(5000);

    // Reject description > 5000 on create
    const longCreate = await requestJson('/api/tasks', {
      method: 'POST',
      body: { title: 'Long task', description: tooLongDescription },
    });
    assert.equal(longCreate.status, 400);

    // Reject invalid assignee emails, invalid dueDate, whitespace title, and unknown fields on create
    for (const badBody of [
      { title: '   ' },
      { title: 'Valid', description: maxDescription, extraField: 'nope' },
      { title: 'Valid', dueDate: 'not-a-date' },
      { title: 'Valid', assignee: { name: 'Bad', email: 'not-an-email' } },
      { title: 'Valid', assignees: [{ name: 'Bad', email: '' }] },
      { title: 'Valid', assignee: { email: 'a@b.com', admin: true } },
    ]) {
      const res = await requestJson('/api/tasks', { method: 'POST', body: badBody });
      assert.equal(res.status, 400, `Expected 400 for create body ${JSON.stringify(badBody)}`);
    }

    // Create valid task with 5,000-char description and uppercase/padded assignee email -> normalised
    const created = await requestJson('/api/tasks', {
      method: 'POST',
      body: {
        title: 'Boundary task',
        description: maxDescription,
        status: 'todo',
        priority: 'medium',
        category: 'general',
        dueDate: '2027-05-01T10:00:00.000Z',
        assignee: { name: 'Alex', email: '  Alex.Dev@Example.COM  ' },
        assignees: [{ name: 'Alex', email: '  Alex.Dev@Example.COM  ' }],
      },
    });
    assert.equal(created.status, 201);
    const taskId = created.data.data._id;
    assert.equal(created.data.data.description.length, 5000);
    assert.equal(created.data.data.assignee.email, 'alex.dev@example.com');
    assert.equal(created.data.data.assignees[0].email, 'alex.dev@example.com');

    // Reject >5,000 description, bad email, and unknown fields on update (updateTaskSchema built from createTaskSchema)
    for (const badUpdate of [
      { description: tooLongDescription },
      { assignee: { email: 'invalid-email' } },
      { unknownField: 'value' },
    ]) {
      const res = await requestJson(`/api/tasks/${taskId}`, {
        method: 'PUT',
        body: badUpdate,
      });
      assert.equal(res.status, 400);
    }

    // Reject invalid task IDs in PUT and DELETE before querying MongoDB
    const findOneMock = t.mock.method(Task, 'findOne');
    const deleteMock = t.mock.method(Task, 'findOneAndDelete');

    for (const badId of ['invalid-id', '123', `${taskId}0`, 'zzzzzzzzzzzzzzzzzzzzzzzz']) {
      const putRes = await requestJson(`/api/tasks/${badId}`, {
        method: 'PUT',
        body: { status: 'done' },
      });
      assert.equal(putRes.status, 400);

      const delRes = await requestJson(`/api/tasks/${badId}`, { method: 'DELETE' });
      assert.equal(delRes.status, 400);
    }
    assert.equal(findOneMock.mock.callCount(), 0);
    assert.equal(deleteMock.mock.callCount(), 0);
    findOneMock.mock.restore();
    deleteMock.mock.restore();

    // Valid update (with status change) and valid delete succeed
    const validPut = await requestJson(`/api/tasks/${taskId}`, {
      method: 'PUT',
      body: { status: 'done', assignee: { email: 'UPDATED@Example.COM' } },
    });
    assert.equal(validPut.status, 200);
    assert.equal(validPut.data.data.status, 'done');
    assert.equal(validPut.data.data.assignee.email, 'updated@example.com');

    const validDel = await requestJson(`/api/tasks/${taskId}`, { method: 'DELETE' });
    assert.equal(validDel.status, 200);
    assert.equal(await Task.findById(taskId), null);
  });

  test('Bulk route rejects invalid IDs/actions/values/extra fields, User email regex avoids ReDoS, and voice process validates body', async (t) => {
    const ownedTasks = await Task.create([
      { user: owner._id, title: 'Bulk 1', status: 'todo', priority: 'low', category: 'general' },
      { user: owner._id, title: 'Bulk 2', status: 'todo', priority: 'low', category: 'general' },
    ]);
    const foreignTask = await Task.create({
      user: other._id,
      title: 'Other user task',
      status: 'todo',
    });

    const ownedIds = ownedTasks.map((item) => item.id);

    const deleteManyMock = t.mock.method(Task, 'deleteMany');
    const updateManyMock = t.mock.method(Task, 'updateMany');

    for (const badBulk of [
      {},
      { ids: [], action: 'delete' },
      { ids: ['not-an-objectid'], action: 'delete' },
      { ids: [{ $ne: null }], action: 'delete' },
      { ids: ownedIds, action: 'delete', value: 'extra' },
      { ids: ownedIds, action: 'unknown_action', value: 'done' },
      { ids: ownedIds, action: 'update_status' },
      { ids: ownedIds, action: 'update_status', value: 'invalid_status' },
      { ids: ownedIds, action: 'update_priority', value: { $ne: 'low' } },
      { ids: ownedIds, action: 'update_category', value: 'invalid_category' },
      { ids: ownedIds, action: 'update_status', value: 'done', extra: true },
    ]) {
      const res = await requestJson('/api/tasks/bulk', { method: 'POST', body: badBulk });
      assert.equal(res.status, 400, `Expected 400 for bulk body ${JSON.stringify(badBulk)}`);
    }
    assert.equal(deleteManyMock.mock.callCount(), 0);
    assert.equal(updateManyMock.mock.callCount(), 0);
    deleteManyMock.mock.restore();
    updateManyMock.mock.restore();

    // Valid bulk updates + delete scoped to owner
    const bulkStatus = await requestJson('/api/tasks/bulk', {
      method: 'POST',
      body: { ids: [...ownedIds, foreignTask.id], action: 'update_status', value: 'in_progress' },
    });
    assert.equal(bulkStatus.status, 200);

    const bulkPriority = await requestJson('/api/tasks/bulk', {
      method: 'POST',
      body: { ids: ownedIds, action: 'update_priority', value: 'high' },
    });
    assert.equal(bulkPriority.status, 200);

    const bulkCategory = await requestJson('/api/tasks/bulk', {
      method: 'POST',
      body: { ids: ownedIds, action: 'update_category', value: 'operations' },
    });
    assert.equal(bulkCategory.status, 200);

    const updatedOwned = await Task.find({ _id: { $in: ownedIds } }).lean();
    assert.equal(updatedOwned.every((item) => item.status === 'in_progress' && item.priority === 'high' && item.category === 'operations'), true);
    assert.equal((await Task.findById(foreignTask.id)).status, 'todo');

    const bulkDelete = await requestJson('/api/tasks/bulk', {
      method: 'POST',
      body: { ids: [...ownedIds, foreignTask.id], action: 'delete' },
    });
    assert.equal(bulkDelete.status, 200);
    assert.equal(await Task.countDocuments({ _id: { $in: ownedIds } }), 0);
    assert.ok(await Task.findById(foreignTask.id));

    // User.js email regex runs in linear time without catastrophic backtracking
    const emailPath = User.schema.path('email');
    const [emailRegex] = emailPath.options.match;
    const start = performance.now();
    assert.equal(emailRegex.test(`${'a.a'.repeat(5000)}!`), false);
    assert.equal(emailRegex.test(`${'a'.repeat(50000)}@example.com!`), false);
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 100, `Email regex took too long (${elapsedMs}ms)`);
    assert.equal(emailRegex.test('user.name+tag@sub.example.com'), true);
    assert.equal(emailRegex.test('user@example.info'), true);
    assert.equal(emailRegex.test('invalid..dots@example.com'), false);

    // Flagged in PR #2 (T3-02): POST /api/voice/process validates types, lengths, and unknown fields
    for (const badVoiceBody of [
      {},
      { transcript: 12345 },
      { transcript: 'a'.repeat(4001) },
      { transcript: 'open tasks', unknownField: 'injected' },
    ]) {
      const voiceRes = await requestJson('/api/voice/process', { method: 'POST', body: badVoiceBody });
      assert.equal(voiceRes.status, 400);
    }
  });

  test('Controller rejects non-ObjectId user identifiers and handles disconnected mockStore pagination cleanly', async (t) => {
    const makeRes = () => {
      const state = { statusCode: 200, body: null };
      return {
        state,
        status(code) {
          state.statusCode = code;
          return this;
        },
        json(payload) {
          state.body = payload;
          return this;
        },
      };
    };

    const nextErrors = [];
    const next = (err) => nextErrors.push(err);

    // Non-ObjectId req.user._id is rejected with 403 while DB is connected
    const badUser = { _id: { $ne: null }, email: 'bad@example.com' };
    await getTasks({ query: {}, user: badUser }, makeRes(), next);
    await createTask({ body: { title: 'Test' }, user: badUser }, makeRes(), next);
    await updateTask({ params: { id: owner.id }, body: { title: 'Test' }, user: badUser }, makeRes(), next);
    await deleteTask({ params: { id: owner.id }, user: badUser }, makeRes(), next);
    await bulkTasksAction({ body: { ids: [owner.id], action: 'delete' }, user: badUser }, makeRes(), next);
    assert.equal(nextErrors.length, 5);
    assert.equal(nextErrors.every((err) => err.statusCode === 403), true);

    // Disconnected fallback (mockStore) also paginates and validates IDs
    const readyStateProp = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 0, configurable: true });
    try {
      const mockUser = { _id: 'mock_user_r5', email: 'mock@example.com' };
      const getRes = makeRes();
      await getTasks({ query: { page: '1', limit: '10' }, user: mockUser }, getRes, next);
      assert.equal(getRes.state.statusCode, 200);
      assert.equal(getRes.state.body.limit, 10);
      assert.equal(getRes.state.body.page, 1);

      const createRes = makeRes();
      await createTask({ body: { title: 'Mock task' }, user: mockUser }, createRes, next);
      assert.equal(createRes.state.statusCode, 201);

      const missingErrors = [];
      const dummyObjectId = new mongoose.Types.ObjectId().toString();
      await updateTask({ params: { id: dummyObjectId }, body: { status: 'done' }, user: mockUser }, makeRes(), (err) => missingErrors.push(err));
      await deleteTask({ params: { id: dummyObjectId }, user: mockUser }, makeRes(), (err) => missingErrors.push(err));
      assert.deepEqual(missingErrors.map((e) => e.statusCode), [404, 404]);

      const bulkRes = makeRes();
      await bulkTasksAction({ body: { ids: [dummyObjectId], action: 'delete' }, user: mockUser }, bulkRes, next);
      assert.equal(bulkRes.state.statusCode, 200);
    } finally {
      if (readyStateProp) {
        Object.defineProperty(mongoose.connection, 'readyState', readyStateProp);
      } else {
        delete mongoose.connection.readyState;
      }
      t.mock.restoreAll();
    }
  });
});
