// R3 / SR3.9 (threat T3-13): the browser parser runs only when the API is unavailable or,
// before sign-in, to open the login or registration page, and only navigation runs locally.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseVoiceCommandLocally,
  isVoiceApiUnavailable,
  voiceApiErrorMessage,
  allowLocalVoiceResult,
  SIGN_IN_PROMPT,
  OFFLINE_PROMPT,
} from '../src/utils/voiceFallback.js';

const httpError = (status, data = {}) => ({ response: { status, data } });
const local = (text, signedIn) => allowLocalVoiceResult(parseVoiceCommandLocally(text), { signedIn });

test('HTTP 400, 401 and 429 are server decisions, not an unavailable API', () => {
  assert.equal(isVoiceApiUnavailable(httpError(400)), false);
  assert.equal(isVoiceApiUnavailable(httpError(401)), false);
  assert.equal(isVoiceApiUnavailable(httpError(429)), false);
});

test('No response or a 5xx error means the API is unavailable', () => {
  assert.equal(isVoiceApiUnavailable({ message: 'Network Error' }), true);
  assert.equal(isVoiceApiUnavailable(httpError(500)), true);
  assert.equal(isVoiceApiUnavailable(httpError(503)), true);
});

test('Rejected requests show the server decision to the user', () => {
  const limit = httpError(429, { error: 'You have reached your daily voice assistant limit. Please try again tomorrow.' });
  assert.match(voiceApiErrorMessage(limit), /daily voice assistant limit/);
  assert.equal(voiceApiErrorMessage(httpError(401)), SIGN_IN_PROMPT);
  assert.equal(voiceApiErrorMessage(httpError(400, { error: 'Voice transcript is required' })), 'Voice transcript is required');
});

test('Before sign-in, the browser parser only opens the login or registration page', () => {
  assert.deepEqual(local('go to login', false).parameters, { page: 'login' });
  assert.deepEqual(local('create account', false).parameters, { page: 'register' });

  assert.equal(local('open dashboard', false).response, SIGN_IN_PROMPT);
  assert.equal(local('continue with google', false).action, 'none');
  assert.equal(local('log out', false).action, 'none');
});

test('While the API is unavailable, only navigation runs locally and never the parser logout', () => {
  assert.deepEqual(local('open my tasks', true).parameters, { page: 'tasks' });
  assert.deepEqual(local('go to dashboard', true).parameters, { page: 'dashboard' });

  const logout = local('log out', true);
  assert.equal(logout.action, 'none');
  assert.equal(logout.response, OFFLINE_PROMPT);
  assert.equal(local('continue with google', true).action, 'none');
});
