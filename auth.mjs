// auth.mjs — v0.9.1 email/password accounts on top of existing guest ids.
// Passwords are hashed with bcryptjs (pure JS bcrypt, cost 12). Tokens stay 48-hex; they may expire
// and can be revoked. Guest tokens issued before v0.9.1 keep working (no expiry).
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

export const ROUNDS = 12;
export const SESSION_MS = +(process.env.AUTH_SESSION_MS || 30 * 86400000);
export const RESET_MS = +(process.env.AUTH_RESET_MS || 60 * 60 * 1000);
export const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const DUMMY = bcrypt.hashSync('not-a-real-password-' + crypto.randomBytes(8).toString('hex'), 8);

export function normEmail(e) { return String(e || '').trim().toLowerCase(); }
export function validEmail(e) { const n = normEmail(e); return n.length >= 6 && n.length <= 254 && EMAIL_RE.test(n) ? n : null; }
export function validPassword(p) {
  const s = String(p || '');
  if (s.length < 8) return 'Use at least 8 characters';
  if (s.length > 128) return 'Password is too long';
  if (/^\s+$/.test(s)) return 'Password cannot be only spaces';
  return null;
}
export async function hashPassword(p) { return bcrypt.hash(String(p), ROUNDS); }
export async function checkPassword(p, hash) {
  if (!hash) { await bcrypt.compare(String(p || 'x'), DUMMY); return false; }
  try { return await bcrypt.compare(String(p), hash); } catch (e) { return false; }
}

export function normTokens(tokens) {
  return (Array.isArray(tokens) ? tokens : []).map(t => typeof t === 'string' ? { h: t, exp: null } : t).filter(t => t && t.h);
}
export function tokenOk(a, raw) {
  const h = sha(raw), now = Date.now();
  return normTokens(a && a.tokens).some(t => t.h === h && (t.exp == null || t.exp > now));
}
export function issueToken(a, ttlMs) {
  const token = crypto.randomBytes(24).toString('hex');
  const exp = ttlMs == null ? null : Date.now() + ttlMs;
  a.tokens = [...normTokens(a.tokens), { h: sha(token), exp }].slice(-8);
  return { token, exp };
}
export function revokeToken(a, raw) {
  const h = sha(raw);
  a.tokens = normTokens(a.tokens).filter(t => t.h !== h);
}
export function revokeAll(a) { a.tokens = []; }
export function pruneTokens(a) {
  const now = Date.now();
  a.tokens = normTokens(a.tokens).filter(t => t.exp == null || t.exp > now);
}

export function newResetCode() {
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  let s = '';
  for (let i = 0; i < 8; i++) s += alphabet[crypto.randomInt(alphabet.length)];
  return s.slice(0, 4) + '-' + s.slice(4);
}
export function normReset(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
export function hashReset(c) { return sha(normReset(c)); }
export { sha };
