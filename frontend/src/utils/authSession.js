/**
 * Reads and immediately clears the short-lived OAuth redirect cookie.
 * Query-string ?token= inputs are intentionally never accepted (ISP-02).
 */
export const consumeOAuthCookieToken = (doc = document) => {
  const cookieString = doc?.cookie || '';
  const match = cookieString.match(/(?:^|;)\s*oauthToken\s*=\s*([^;]+)/);
  if (!match) {
    return null;
  }
  doc.cookie = 'oauthToken=; Path=/; Max-Age=0; SameSite=Lax';
  return match[1];
};
