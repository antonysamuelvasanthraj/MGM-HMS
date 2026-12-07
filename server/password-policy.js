import { fail, settingInt } from './lib.js';

// the passwords tried first by anyone guessing
const COMMON = ['123456', '1234567', '12345678', '123456789', '1234567890', '654321', '123123', 'password', 'password1', 'passw0rd',
  'qwerty', 'qwerty123', 'abc123', 'abcdef', 'abcd1234', 'admin123', 'welcome', 'welcome1', 'hospital', 'iloveyou'];

/**
 * Settings → Security: a password is required for a new login and meets the minimum length.
 * Refused whatever the length: one character repeated ("111111"), the commonest passwords ("123456", "password"),
 * and a password made from the user name (the name itself, its first letters, or the name with a digit or two added).
 * Passwords already in use are never re-checked: the rule applies when a password is set or changed.
 */
export function checkPassword(pw, { required = false, username = '' } = {}) {
  const min = settingInt('password_min_length', 6, 4, 64);
  if (!pw) { if (required) fail(400, 'password_required', { min }); return; }
  const s = String(pw);
  if (s.length < min) fail(400, 'password_too_short', { min });
  if (s.length > 200) fail(400, 'password_too_long');
  const low = s.toLowerCase(), user = String(username || '').trim().toLowerCase();
  const fromName = !!user && (low === user || (low.length >= 4 && user.startsWith(low)) || (user.length >= 4 && low.startsWith(user) && low.length - user.length <= 2));
  if (new Set(s).size === 1 || COMMON.includes(low) || fromName) fail(400, 'password_too_simple');
}

/** A sign-in name: no spaces, 3–40 letters, digits, dot, dash, underscore or @. */
export function cleanUsername(v) {
  const s = String(v ?? '').trim();
  if (!/^[A-Za-z0-9._@-]{3,40}$/.test(s)) fail(400, 'username_invalid');
  return s;
}
