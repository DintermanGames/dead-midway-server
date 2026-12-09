// mail.mjs — password-reset email. Two senders:
//   1) Gmail API over HTTPS (port 443; works on Render Free, which blocks SMTP ports). Needs GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET
//      and a refresh token (saved in the database by the one-time /admin/gmail/connect flow, or GMAIL_REFRESH_TOKEN env).
//   2) SMTP via nodemailer (fallback; SMTP_URL or SMTP_HOST) — only works on paid Render plans.
// If neither is set up, send() returns { sent: false, reason: 'mail_not_configured' } and nothing is faked as delivered.
import nodemailer from 'nodemailer';
import crypto from 'node:crypto';
import { URL } from 'node:url';

const KV_TOKEN = 'gmail_refresh_token', KV_ACCT = 'gmail_account';
const SCOPE = 'https://www.googleapis.com/auth/gmail.send openid email';
const E = () => process.env;
const TOKEN_URL = () => E().GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const AUTH_URL = () => E().GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const GMAIL_BASE = () => E().GMAIL_API_BASE || 'https://gmail.googleapis.com';
export const SENDER = () => (E().GMAIL_SENDER || 'DintermanGames@gmail.com').trim();
const fromHeader = () => E().MAIL_FROM || ('Dead Midway <' + SENDER() + '>');
let kvStore = null, savedRefresh = '', acc = { token: '', exp: 0 };

export async function init(store) {
  kvStore = store;
  try { savedRefresh = (await store.getKV(KV_TOKEN)) || ''; } catch (e) { console.log('mail init: could not read saved Gmail token', e.message); }
}
const refreshToken = () => E().GMAIL_REFRESH_TOKEN || savedRefresh;
const oauthClient = () => ({ id: E().GOOGLE_CLIENT_ID || '', secret: E().GOOGLE_CLIENT_SECRET || '' });
export function gmailReady() { const c = oauthClient(); return !!(c.id && c.secret && refreshToken()); }
export function oauthReady() { const c = oauthClient(); return !!(c.id && c.secret); }
export function redirectUri() { return (E().PUBLIC_URL || 'https://dead-midway-server.onrender.com').replace(/\/$/, '') + '/admin/gmail/callback'; }

// ----- one-time connect flow helpers (state is stateless: nonce.exp.hmac keyed by the connect key) -----
function sign(key, data) { return crypto.createHmac('sha256', key).update(data).digest('base64url'); }
export function makeState(key) { const d = crypto.randomBytes(12).toString('base64url') + '.' + (Date.now() + 10 * 60e3); return d + '.' + sign(key, d); }
export function checkState(key, st) {
  const p = String(st || '').split('.'); if (p.length !== 3) return false;
  const d = p[0] + '.' + p[1], want = sign(key, d);
  if (p[2].length !== want.length || !crypto.timingSafeEqual(Buffer.from(p[2]), Buffer.from(want))) return false;
  return +p[1] > Date.now();
}
export function authUrl(state) {
  const c = oauthClient();
  const q = new URLSearchParams({ client_id: c.id, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', login_hint: SENDER(), state });
  return AUTH_URL() + '?' + q.toString();
}
async function postForm(url, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(15000) });
  let j = {}; try { j = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, j };
}
// Exchanges the callback code, checks the signed-in Google account is the expected sender, and saves the refresh token.
export async function completeConnect(code) {
  const c = oauthClient();
  const r = await postForm(TOKEN_URL(), { code, client_id: c.id, client_secret: c.secret, redirect_uri: redirectUri(), grant_type: 'authorization_code' });
  if (!r.ok) return { ok: false, error: 'token exchange failed (' + (r.j.error || r.status) + ')' };
  let email = '';
  try { email = String(JSON.parse(Buffer.from(String(r.j.id_token || '').split('.')[1] || '', 'base64url').toString('utf8')).email || '').toLowerCase(); } catch (e) {}
  if (email !== SENDER().toLowerCase()) return { ok: false, error: 'signed in as ' + (email || 'an unknown account') + ', expected ' + SENDER() };
  if (!r.j.refresh_token) return { ok: false, error: 'Google did not return a refresh token (remove the app at myaccount.google.com/permissions and try again)' };
  if (!/gmail\.send/.test(String(r.j.scope || ''))) return { ok: false, error: 'the gmail.send permission was not granted' };
  if (kvStore) { await kvStore.setKV(KV_TOKEN, r.j.refresh_token); await kvStore.setKV(KV_ACCT, email); }
  savedRefresh = r.j.refresh_token; acc = { token: '', exp: 0 };
  return { ok: true, email };
}
export async function status() { return { oauthClient: oauthReady(), connected: !!refreshToken(), gmailReady: gmailReady(), account: kvStore ? await kvStore.getKV(KV_ACCT).catch(() => null) : null, smtpConfigured: !!cfg(), redirectUri: redirectUri() }; }

async function accessToken() {
  if (acc.token && acc.exp > Date.now() + 60e3) return acc.token;
  const c = oauthClient();
  const r = await postForm(TOKEN_URL(), { client_id: c.id, client_secret: c.secret, refresh_token: refreshToken(), grant_type: 'refresh_token' });
  if (!r.ok || !r.j.access_token) { const e = new Error('gmail token refresh failed: ' + (r.j.error || r.status)); e.gcode = r.j.error; throw e; }
  acc = { token: r.j.access_token, exp: Date.now() + (+r.j.expires_in || 3000) * 1000 };
  return acc.token;
}
const hdr = s => String(s).replace(/[\r\n]+/g, ' ');
const enc = s => /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
export function buildRaw(from, to, subject, text) {
  const lines = ['From: ' + hdr(from), 'To: ' + hdr(to), 'Subject: ' + enc(hdr(subject)), 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}
async function sendGmail(to, subject, text) {
  const token = await accessToken();
  const r = await fetch(GMAIL_BASE() + '/gmail/v1/users/me/messages/send', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw: buildRaw(fromHeader(), to, subject, text) }), signal: AbortSignal.timeout(15000) });
  if (!r.ok) { if (r.status === 401) acc = { token: '', exp: 0 }; let m = ''; try { m = (await r.json()).error.message; } catch (e) {} throw new Error('gmail send ' + r.status + (m ? ': ' + String(m).slice(0, 120) : '')); }
}

function cfg() {
  const url = process.env.SMTP_URL || '';
  if (url) {
    try {
      const u = new URL(url);
      const secure = u.protocol === 'smtps:' || u.port === '465';
      return {
        host: u.hostname, port: +(u.port || (secure ? 465 : 587)),
        auth: u.username ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password || '') } : undefined,
        secure,
        from: process.env.MAIL_FROM || 'Dead Midway <noreply@localhost>',
      };
    } catch (e) { return null; }
  }
  if (process.env.SMTP_HOST) {
    const secure = process.env.SMTP_SECURE === '1' || process.env.SMTP_PORT === '465';
    return {
      host: process.env.SMTP_HOST, port: +(process.env.SMTP_PORT || 587),
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined,
      secure,
      from: process.env.MAIL_FROM || 'Dead Midway <noreply@localhost>',
    };
  }
  return null;
}

export function configured() { return gmailReady() || !!cfg(); }

export async function send(to, subject, text) {
  if (gmailReady()) {
    try { await sendGmail(to, subject, text); return { sent: true, via: 'gmail' }; }
    catch (e) { console.log('mail send failed', e.message, e.gcode === 'invalid_grant' ? '(Gmail authorization expired or revoked: re-run /admin/gmail/connect)' : ''); if (!cfg()) return { sent: false, reason: 'mail_failed' }; }
  }
  const c = cfg();
  if (!c) return { sent: false, reason: 'mail_not_configured' };
  try {
    const { from, ...opt } = c;
    const t = nodemailer.createTransport(opt);
    await t.sendMail({ from, to, subject, text });
    return { sent: true };
  } catch (e) {
    console.log('mail send failed', e.message);
    return { sent: false, reason: 'mail_failed' };
  }
}

export function resetEmail(code) {
  return {
    subject: 'Your Dead Midway password reset code',
    text: 'Use this code in the game to set a new password (it expires in 1 hour):\n\n  ' + code + '\n\nIf you did not ask to reset your password, you can ignore this email. Your password stays the same.\n',
  };
}
