// R3 / SR3.9 (threat T3-13): a 401 that the token refresh could not fix reaches the caller as
// the original 401, so the browser never treats a failed renewal as the API being unavailable.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError } from 'axios';

import { isVoiceApiUnavailable } from '../src/utils/voiceFallback.js';

let api;
let expiredEvents = 0;
let routes = {};

const storage = new Map();

const respond = (config, status, data = {}) => {
  const response = { data, status, statusText: String(status), headers: {}, config, request: {} };
  if (status >= 200 && status < 300) {
    return response;
  }
  throw new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_REQUEST, config, {}, response);
};

// Every request is answered by the handler registered for its URL
const adapter = async (config) => routes[config.url](config);

before(async () => {
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.window = new EventTarget();
  window.addEventListener('auth_session_expired', () => {
    expiredEvents += 1;
  });

  ({ default: api } = await import('../src/services/api.js'));
  api.defaults.adapter = adapter;
  axios.defaults.adapter = adapter; // the refresh call uses the default axios instance
});

beforeEach(() => {
  storage.clear();
  storage.set('accessToken', 'expired-token');
  expiredEvents = 0;
  routes = {};
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('A failed refresh rejects with the original 401, not the refresh error', async () => {
  routes['/voice/process'] = (config) => respond(config, 401, { error: 'Not authorized to access this route' });
  // The refresh request fails without a response, which used to look like an unavailable API
  routes['/api/auth/refresh'] = (config) => {
    throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config, {});
  };

  const error = await api.post('/voice/process', { transcript: 'open dashboard' }).catch((err) => err);

  assert.equal(error.response.status, 401);
  assert.equal(error.config.url, '/voice/process');
  assert.equal(isVoiceApiUnavailable(error), false);
  assert.equal(storage.has('accessToken'), false);
  assert.equal(expiredEvents, 1);
});

test('Queued requests each keep their own original 401 when the refresh fails', async () => {
  routes['/voice/process'] = (config) => respond(config, 401);
  routes['/tasks'] = (config) => respond(config, 401);
  routes['/api/auth/refresh'] = async (config) => {
    await delay(20);
    return respond(config, 401, { error: 'Invalid refresh token' });
  };

  const [voiceError, tasksError] = await Promise.all([
    api.post('/voice/process', { transcript: 'open dashboard' }).catch((err) => err),
    api.get('/tasks').catch((err) => err),
  ]);

  assert.equal(voiceError.response.status, 401);
  assert.equal(voiceError.config.url, '/voice/process');
  assert.equal(tasksError.response.status, 401);
  assert.equal(tasksError.config.url, '/tasks');
  assert.equal(isVoiceApiUnavailable(voiceError), false);
});

test('After a successful refresh, a queued request gets its own retry result, such as 429', async () => {
  let voiceCalls = 0;
  routes['/voice/process'] = (config) => {
    voiceCalls += 1;
    return voiceCalls === 1 || config.headers.Authorization !== 'Bearer fresh-token'
      ? respond(config, 401)
      : respond(config, 429, { error: 'You have reached your daily voice assistant limit. Please try again tomorrow.' });
  };
  routes['/tasks'] = (config) =>
    config.headers.Authorization === 'Bearer fresh-token' ? respond(config, 200, { data: [] }) : respond(config, 401);
  routes['/api/auth/refresh'] = async (config) => {
    await delay(20);
    return respond(config, 200, { accessToken: 'fresh-token' });
  };

  const [tasksResult, voiceError] = await Promise.all([
    api.get('/tasks'),
    delay(5).then(() => api.post('/voice/process', { transcript: 'open dashboard' }).catch((err) => err)),
  ]);

  assert.equal(tasksResult.status, 200);
  assert.equal(voiceError.response.status, 429);
});
