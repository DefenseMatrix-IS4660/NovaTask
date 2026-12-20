import { randomBytes } from 'node:crypto';

export const testSigningKeys = () => ({
  JWT_ACCESS_SECRET: randomBytes(32).toString('base64'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('base64'),
});
