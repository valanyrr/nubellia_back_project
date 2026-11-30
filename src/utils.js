import { randomBytes } from 'node:crypto';

export function makeReference(prefix) {
  const date = new Date().toISOString().slice(2, 10).replaceAll('-', '');
  const code = randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${date}-${code}`;
}

export function cleanString(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
