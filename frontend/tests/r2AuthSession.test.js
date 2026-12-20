// R2 / ISP-02 frontend verification:
// - AuthContext.jsx ignores ?token= links (prevents browser storage poisoning) and only reads oauthToken cookie.
// - SettingsPage.jsx uses /api/auth/google unconditionally (PR #2 review fix).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { consumeOAuthCookieToken } from '../src/utils/authSession.js';

describe('R2 / ISP-02 Frontend Auth and Session Hardening', () => {
  test('The ?token= link is ignored and only the oauthToken cookie is consumed and cleared', () => {
    const mockDoc = { cookie: '' };
    assert.equal(consumeOAuthCookieToken(mockDoc), null);

    // Simulates a browser visiting /login?token=attacker-token without an oauthToken cookie
    assert.equal(consumeOAuthCookieToken({ cookie: 'otherCookie=123' }), null);

    // When the oauthToken cookie is present, it is returned and immediately cleared
    const cookieDoc = { cookie: 'theme=dark; oauthToken=legit-jwt-token; foo=bar' };
    const token = consumeOAuthCookieToken(cookieDoc);
    assert.equal(token, 'legit-jwt-token');
    assert.match(cookieDoc.cookie, /^oauthToken=;.*Max-Age=0/);
  });

  test('AuthContext.jsx removes ?token= URL input and uses consumeOAuthCookieToken', () => {
    const authContextSource = readFileSync(
      resolve(process.cwd(), 'src/contexts/AuthContext.jsx'),
      'utf8'
    );
    assert.doesNotMatch(authContextSource, /params\.get\(\s*['"]token['"]\s*\)/);
    assert.doesNotMatch(authContextSource, /window\.location\.search/);
    assert.doesNotMatch(authContextSource, /loginOAuthMock/);
    assert.match(authContextSource, /consumeOAuthCookieToken/);
  });

  test('SettingsPage.jsx routes Google OAuth through /api/auth/google in all environments', () => {
    const settingsSource = readFileSync(
      resolve(process.cwd(), 'src/pages/SettingsPage.jsx'),
      'utf8'
    );
    assert.match(settingsSource, /window\.location\.href\s*=\s*['"]\/api\/auth\/google['"]/);
    assert.doesNotMatch(settingsSource, /['"]\/auth\/google['"]/);
  });
});
