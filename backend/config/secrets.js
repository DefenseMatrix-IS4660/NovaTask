const decodeKey = (name, value) => {
  if (!value || value === 'CHANGE_ME') {
    throw new Error(`${name} requires a generated signing key`);
  }

  const key = Buffer.from(value, 'base64');
  // Buffer.from silently skips invalid characters and accepts truncated input.
  if (key.length < 32 || key.toString('base64') !== value) {
    throw new Error(`${name} must encode at least 32 bytes in standard Base64`);
  }
  if (key.every(byte => byte === key[0]) || key.includes('CHANGE_ME')) {
    throw new Error(`${name} must not be a placeholder`);
  }
  return key;
};

export const signingKeys = (env = process.env) => {
  const access = decodeKey('JWT_ACCESS_SECRET', env.JWT_ACCESS_SECRET);
  const refresh = decodeKey('JWT_REFRESH_SECRET', env.JWT_REFRESH_SECRET);
  if (access.equals(refresh)) {
    throw new Error('Access and refresh signing keys must differ');
  }
  return { access, refresh };
};
