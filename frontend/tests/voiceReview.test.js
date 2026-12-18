import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedFallback, commandBody, reviewText, submitReview, watchExpiry, decideReview, followUpFor } from '../src/utils/voiceReview.js';

const pendingId = '1234567890abcdef12345678';
const proposal = { pendingId, operation: 'logout', parameters: {} };

test('review shows task, field and value and rejects unknown operations', () => {
  const parameters = { taskTitle: 'Report', field: 'priority', value: 'high', title: 'Draft' };
  assert.match(reviewText({ operation: 'updateTask', parameters }), /Report.*priority.*high/);
  assert.match(reviewText({ operation: 'deleteTask', parameters }), /Delete.*Report/);
  assert.match(reviewText({ operation: 'createTask', parameters }), /Create.*Draft/);
  assert.match(reviewText(proposal), /Sign out/);
  assert.throws(() => reviewText({ operation: 'unknown' }));
});

test('edit follow-up carries the selected ID and selection stays server-side', () => {
  const context = { taskId: pendingId, taskTitle: 'Report' };
  assert.deepEqual(commandBody('done', { type: 'edit', ...context }), { transcript: 'done', context });
  assert.equal(commandBody('Report', { type: 'selectTaskToDelete' }).transcript, 'delete task Report');
  assert.equal(commandBody('Report', { type: 'selectTaskToEdit' }).transcript, 'edit task Report');
  assert.deepEqual(commandBody('hello'), { transcript: 'hello' });
});

test('only a successful logout confirmation signs out and sends no replacement details', async () => {
  let count = 0;
  const logout = () => count++;
  const api = { post: async (path, body) => {
    assert.equal(path, '/voice/' + pendingId + '/confirm');
    assert.deepEqual(body, {});
    return { data: { success: true, action: 'logout' } };
  } };
  await submitReview(api, proposal, true, logout);
  assert.equal(count, 1);
  for (const post of [async () => { throw new Error('offline'); }, async () => ({ data: {} }),
    async () => ({ data: { success: true } })]) {
    await assert.rejects(submitReview({ post }, proposal, true, logout));
  }
  await assert.rejects(submitReview(api, { pendingId: '../tasks' }, true, logout));
  assert.equal(count, 1);
});

test('cancel never runs logout and confirmed task changes refresh once', async () => {
  const paths = [];
  const api = { post: async path => {
    paths.push(path);
    return { data: { success: true } };
  } };
  let changes = 0;
  await submitReview(api, proposal, false, assert.fail);
  await submitReview(api, { pendingId, operation: 'deleteTask' }, true, assert.fail, () => changes++);
  assert.deepEqual(paths, ['/voice/' + pendingId + '/cancel', '/voice/' + pendingId + '/confirm']);
  assert.equal(changes, 1);
});

test('follow-up selection and edit preserve the server target', () => {
  const parameters = { taskId: pendingId };
  assert.deepEqual(followUpFor({ action: 'askEditDetails', parameters }), { ...parameters, type: 'edit' });
  assert.equal(followUpFor({ action: 'navigatePage' }), null);
});

test('expired proposals clear, busy and dismissed reviews do not trigger timers', async () => {
  const expired = { ...proposal, expiresAt: new Date(0).toISOString() };
  assert.equal(watchExpiry(expired, true, assert.fail), undefined);
  watchExpiry(expired, false, assert.fail)();
  await new Promise(resolve => watchExpiry(expired, false, resolve));
});

test('review ignores duplicate clicks, releases lock and handles expiry and network failures', async () => {
  const state = {};
  let requests = 0;
  const ui = {
    api: { post: async () => {
      requests++;
      return { data: { success: true } };
    } },
    pendingAction: proposal, lock: { current: false }, isAuthenticated: true,
    toast: { success: () => {}, error: () => {} },
    setBusy: value => { state.busy = value; },
    setVoiceMessage: value => { state.message = value; },
    setPendingAction: value => { state.pending = value; },
    setVoiceState: value => { state.voice = value; },
  };
  await Promise.all([decideReview(false, ui), decideReview(true, ui)]);
  assert.equal(requests, 1);
  assert.deepEqual(state, { busy: false, message: 'Action cancelled.', pending: null, voice: 'ready' });
  for (const status of [410, 503]) {
    ui.api.post = async () => { throw Object.assign(new Error(), { response: { status } }); };
    await decideReview(true, ui);
    assert.match(state.message, status === 410 ? /expired/ : /verify/);
    assert.equal(ui.lock.current, false);
  }
});

test('T12: browser fallback rejects unknown tools and malformed navigation', () => {
  const valid = { action: 'navigatePage', parameters: { page: 'tasks' }, response: 'Opening tasks.' };
  assert.deepEqual(checkedFallback(valid, true), valid);
  assert.equal(checkedFallback(valid, false).action, 'none');
  for (const result of [
    { ...valid, action: 'unknown' }, { ...valid, action: 'deleteTask' },
    { ...valid, parameters: { page: '../admin' } },
    { ...valid, parameters: { page: 'tasks', taskId: pendingId } }, null,
  ]) assert.equal(checkedFallback(result, true).action, 'none');
});
