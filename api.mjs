// api.mjs — v0.8.0 HTTP JSON API (all under /api/v1, CORS-checked like the WebSocket):
//   POST /api/v1/account   {}                       -> new guest account {id, token, rec}
//                          {id, token, rec?}        -> check / self-heal an existing account (re-created if the store lost it)
//   DELETE /api/v1/account (auth)                 -> deletes the account, its cloud save and its leaderboard rows
//   POST /api/v1/admin/delete {code} + X-Admin-Key -> same, for deletion requests sent by email with the recovery code
//   POST /api/v1/recover   {code}                   -> {id, token, rec}  (moves an account to this device with its recovery code)
//   GET  /api/v1/save      (auth)                   -> {save|null, savedAt, progress, rev}
//   PUT  /api/v1/save      (auth) {save, savedAt, progress, baseRev, force?} -> {rev} | 409 {conflict, server:{savedAt, progress, rev}}
//   POST /api/v1/score     (auth) {board, score, name, meta} -> {best, rank, total}
//   GET  /api/v1/board?b=d:2026-11-26&n=50 (auth optional) -> {top:[{name,score,meta,me}], total, me}
//   POST /api/v1/a         {iid, sid, plat, ver, ev:[{n,k,v}]} -> anonymous analytics batch (no account id, no IP stored)
//   GET  /api/v1/analytics/summary?days=7  header X-Admin-Key: $ADMIN_KEY -> aggregated counts (disabled when ADMIN_KEY is unset)
// v0.8.5 friends (all auth). Players only ever see friend codes, display names, achievement counts and online status;
// never account ids, IPs, emails or recovery codes. There is no chat: the only player-to-player message is a co-op invite (server.mjs).
//   GET  /api/v1/friends                     -> {me:{code,name}, friends:[{code,name,ach,hero,since,s,room?}], incoming:[{code,name,ach,at}], outgoing:[{code,name,at}], limits}
//   POST /api/v1/friends/add     {code}      -> {ok, state:'sent'|'friends'}   (if they already asked you, you become friends)
//   POST /api/v1/friends/respond {code, accept}
//   POST /api/v1/friends/remove  {code}      -> removes a friend, cancels your request or declines theirs
//   POST /api/v1/profile         {name, ach, hero} -> display name + achievement count shown to friends
// auth = header  Authorization: Bearer <id>.<token>   (only SHA-256 hashes of tokens and recovery codes are stored)
// v0.9.1 email/password (same guest account id; cloud save is linked, not wiped):
//   POST /api/v1/auth/register {email, password} (+ optional Bearer) -> {id, token, rec?, email, exp}
//   POST /api/v1/auth/login    {email, password} -> {id, token, email, exp}
//   POST /api/v1/auth/logout   (auth)            -> {ok}  (revokes this session token)
//   GET  /api/v1/auth/me       (auth)            -> {id, email|null, guest, exp}
//   POST /api/v1/auth/forgot   {email}           -> {ok, mail}  (always 200; no enumeration)
//   POST /api/v1/auth/reset    {email, code, password} -> {id, token, email, exp}
import crypto from 'node:crypto';
import * as Auth from './auth.mjs';
import * as Mail from './mail.mjs';

const DAY = 86400000, MAX_BODY = 400 * 1024, MAX_SAVE = 300 * 1024, API_RATE = +(process.env.API_RATE_PER_MIN || 600);
const ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const rid = n => { let s = ''; for (let i = 0; i < n; i++) s += ALPHA[crypto.randomInt(ALPHA.length)]; return s; };
export const newRecovery = () => rid(4) + '-' + rid(4) + '-' + rid(4);
export const normRecovery = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const cleanName = n => String(n || 'Survivor').replace(/[<>&"]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14) || 'Survivor';
const ID_RE = /^u_[a-z0-9]{12}$/, TOKEN_RE = /^[a-f0-9]{48}$/;
// v0.8.5 friend codes: 6 characters from ALPHA (no 0/O/1/I/L look-alikes), shown as "K7M-2QX"
export const FRIEND = { MAX_FRIENDS: 100, MAX_OUT: 30, MAX_IN: 100, ADD_PER_HOUR: 20, ADD_PER_HOUR_IP: 40 };
export const FCODE_RE = /^[2-9A-HJKMNP-Z]{6}$/;
export const normFriendCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^DM(?=[2-9A-Z]{6}$)/, '');
export async function ensureFriendCode(store, a) {
  if (a.fcode && FCODE_RE.test(a.fcode)) return a.fcode;
  for (let i = 0; i < 12; i++) { const c = rid(6); if (await store.setFriendCode(a.id, c)) { a.fcode = c; return c; } }
  throw new Error('could not assign a friend code');
}
export async function checkToken(store, id, token) {
  if (!ID_RE.test(String(id || '')) || !TOKEN_RE.test(String(token || ''))) return null;
  const a = await store.getAccount(id); return a && Auth.tokenOk(a, token) ? a : null;
}
export const cleanDisplayName = n => String(n || 'Survivor').replace(/[<>&"]/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14) || 'Survivor';
function profOf(a) { try { const p = JSON.parse(a.prof || '{}'); return { ach: Math.max(0, Math.min(999, p.ach | 0)), hero: /^[a-z]{2,12}$/.test(p.hero || '') ? p.hero : '' }; } catch (e) { return { ach: 0, hero: '' }; } }

// boards: "d:YYYY-MM-DD" (daily) or "w:YYYY-Www" (weekly). Only the current period (±1 for time zones) accepts scores.
export function isoWeek(t) { const x0 = new Date(t), x = new Date(Date.UTC(x0.getUTCFullYear(), x0.getUTCMonth(), x0.getUTCDate())); const dn = x.getUTCDay() || 7; x.setUTCDate(x.getUTCDate() + 4 - dn); const y0 = Date.UTC(x.getUTCFullYear(), 0, 1); return x.getUTCFullYear() + '-W' + ('0' + Math.ceil(((x - y0) / DAY + 1) / 7)).slice(-2); }
export function boardOpen(b, now = Date.now()) {
  if (/^d:\d{4}-\d{2}-\d{2}$/.test(b)) return [-1, 0, 1].some(o => 'd:' + new Date(now + o * DAY).toISOString().slice(0, 10) === b);
  if (/^w:\d{4}-W\d{2}$/.test(b)) return [-1, 0, 1].some(o => 'w:' + isoWeek(now + o * DAY) === b);
  return false;
}
const BOARD_RE = /^(d:\d{4}-\d{2}-\d{2}|w:\d{4}-W\d{2})$/;

export function createApi({ store, version, originOk, ORIGINS, adminKey, log, presence }) {
  const buckets = new Map();
  const P = presence || { statusOf: () => ({ s: 'offline' }), friendsChanged: () => {}, requestsChanged: () => {}, profileChanged: () => {} };
  function limitedKey(k, max, winMs) {
    const now = Date.now(); let b = buckets.get(k);
    if (!b || now - b.t > winMs) { b = { t: now, n: 0 }; buckets.set(k, b); }
    return ++b.n > max;
  }
  function overKey(k, max, winMs) {
    const now = Date.now(); const b = buckets.get(k);
    if (!b || now - b.t > winMs) return false;
    return b.n >= max;
  }
  function clientIp(req) {
    return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  }
  function limited(req, kind, max, winMs) {
    return limitedKey(kind + '|' + clientIp(req), max, winMs);
  }
  function loginOver(req, email, max, winMs) {
    return overKey('login|' + clientIp(req), max, winMs) || (email ? overKey('loginmail|' + email, max, winMs) : false);
  }
  function loginHit(req, email, max, winMs) {
    limitedKey('login|' + clientIp(req), max, winMs);
    if (email) limitedKey('loginmail|' + email, max, winMs);
  }
  setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 3600e3) buckets.delete(k); }, 600e3).unref();

  function out(res, cors, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors }); res.end(JSON.stringify(obj)); }
  function body(req) {
    return new Promise((ok, bad) => {
      let n = 0; const parts = [];
      req.on('data', d => { n += d.length; if (n > MAX_BODY) { bad(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else parts.push(d); });
      req.on('end', () => { try { ok(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch (e) { bad(Object.assign(new Error('bad json'), { code: 400 })); } });
      req.on('error', bad);
    });
  }
  async function auth(req) {
    const m = /^Bearer (u_[a-z0-9]{12})\.([a-f0-9]{48})$/.exec(req.headers.authorization || ''); if (!m) return null;
    const a = await store.getAccount(m[1]); if (!a) return { missing: true, id: m[1] };
    return Auth.tokenOk(a, m[2]) ? a : null;
  }
  function publicAcct(a, issued) {
    const o = { id: a.id, email: a.email || null, guest: !a.email };
    if (issued) { o.token = issued.token; if (issued.exp) o.exp = issued.exp; }
    return o;
  }

  return async function api(req, res, url, cors) {
    const send = (code, obj) => out(res, cors, code, obj);
    try {
      if (ORIGINS.length && req.headers.origin && !originOk(req.headers.origin)) return send(403, { error: 'origin' });
      if (limited(req, 'api', API_RATE, 60e3)) return send(429, { error: 'slow down' });
      const q = new URL(req.url, 'http://x').searchParams, M = req.method;
      if (url === '/api/v1/ping') return send(200, { ok: true, version, store: store.kind, time: Date.now() });

      if (url === '/api/v1/account' && M === 'POST') {
        const b = await body(req);
        if (b.id) { // check / self-heal
          if (!ID_RE.test(b.id) || !TOKEN_RE.test(String(b.token || ''))) return send(400, { error: 'bad account' });
          const a = await store.getAccount(b.id);
          if (a) {
            if (Auth.tokenOk(a, b.token)) return send(200, { id: a.id, ok: true, email: a.email || null });
            // a second device of the same account after the store was rebuilt: its recovery code proves ownership
            if (b.rec && a.rec && a.rec === sha(normRecovery(b.rec))) { if (limited(req, 'rec', 10, 60e3)) return send(429, { error: 'slow down' }); a.tokens = [...Auth.normTokens(a.tokens), { h: sha(b.token), exp: null }].slice(-8); await store.putAccount(a); return send(200, { id: a.id, ok: true, restored: true, email: a.email || null }); }
            return send(403, { error: 'token', moved: true });
          }
          if (limited(req, 'acct', 30, 3600e3)) return send(429, { error: 'slow down' });
          let rec = b.rec ? sha(normRecovery(b.rec)) : null; if (rec && await store.findRecovery(rec)) rec = null;
          await store.putAccount({ id: b.id, tokens: [{ h: sha(b.token), exp: null }], rec, name: cleanName(b.name), created: Date.now() });
          return send(200, { id: b.id, ok: true, restored: true });
        }
        if (limited(req, 'acct', 30, 3600e3)) return send(429, { error: 'slow down' });
        const id = 'u_' + crypto.randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(12, '0').slice(0, 12);
        const rec = newRecovery(); const guest = { id, tokens: [], rec: sha(normRecovery(rec)), name: cleanName(b.name), created: Date.now() };
        const issued = Auth.issueToken(guest, null);
        await store.putAccount(guest);
        return send(200, { id, token: issued.token, rec });
      }
      if (url === '/api/v1/account' && M === 'DELETE') { // in-app "Delete cloud save" (Play account-deletion requirement)
        const a = await auth(req); if (!a) return send(401, { error: 'auth' }); if (a.missing) return send(200, { ok: true, deleted: false });
        await store.deleteAccount(a.id); log('account deleted ' + a.id); return send(200, { ok: true, deleted: true });
      }
      if (url === '/api/v1/admin/delete' && M === 'POST') { // deletion requests by email: admin key + the player's recovery code
        if (!adminKey || String(req.headers['x-admin-key'] || '') !== adminKey) return send(401, { error: 'admin key' });
        const b = await body(req), id = await store.findRecovery(sha(normRecovery(b.code))); if (!id) return send(404, { error: 'no account for that code' });
        await store.deleteAccount(id); log('account deleted by admin ' + id); return send(200, { ok: true, id });
      }
      if (url === '/api/v1/recover' && M === 'POST') {
        if (limited(req, 'rec', 10, 60e3)) return send(429, { error: 'Too many tries. Wait a minute.' });
        const b = await body(req), code = normRecovery(b.code);
        if (code.length !== 12) return send(400, { error: 'That code should be 12 letters and numbers.' });
        const id = await store.findRecovery(sha(code)); if (!id) return send(404, { error: 'No save found for that code.' });
        const a = await store.getAccount(id), issued = Auth.issueToken(a, null);
        await store.putAccount(a);
        log('account recovered ' + id);
        return send(200, { id, token: issued.token, rec: code.slice(0, 4) + '-' + code.slice(4, 8) + '-' + code.slice(8), email: a.email || null });
      }

      // ---------- v0.9.1 email / password ----------
      if (url.startsWith('/api/v1/auth/')) {
        const LOGIN_MAX = +(process.env.AUTH_LOGIN_MAX || 8), LOGIN_WIN = +(process.env.AUTH_LOGIN_WIN_MS || 15 * 60e3);
        if (url === '/api/v1/auth/register' && M === 'POST') {
          if (limited(req, 'reg', 5, 3600e3)) return send(429, { error: 'Too many accounts from this connection. Try later.' });
          const b = await body(req), email = Auth.validEmail(b.email), pwErr = Auth.validPassword(b.password);
          if (!email) return send(400, { error: 'Enter a valid email address.' });
          if (pwErr) return send(400, { error: pwErr });
          if (await store.findByEmail(email)) return send(409, { error: 'An account with that email already exists. Sign in instead.' });
          const existing = await auth(req);
          if (existing && !existing.missing) {
            if (existing.email) return send(409, { error: 'This save is already signed in as ' + existing.email + '.' });
            existing.email = email; existing.phash = await Auth.hashPassword(b.password);
            Auth.pruneTokens(existing);
            const issued = Auth.issueToken(existing, Auth.SESSION_MS);
            await store.putAccount(existing);
            log('email linked ' + existing.id);
            return send(200, { ...publicAcct(existing, issued), rec: undefined, linked: true });
          }
          const rec = newRecovery();
          const a = { id: 'u_' + crypto.randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(12, '0').slice(0, 12), tokens: [], rec: sha(normRecovery(rec)), name: cleanName(b.name), created: Date.now(), email, phash: await Auth.hashPassword(b.password) };
          const issued = Auth.issueToken(a, Auth.SESSION_MS);
          await store.putAccount(a);
          log('email registered ' + a.id);
          return send(200, { ...publicAcct(a, issued), rec });
        }
        if (url === '/api/v1/auth/login' && M === 'POST') {
          const b = await body(req), email = Auth.validEmail(b.email);
          if (loginOver(req, email, LOGIN_MAX, LOGIN_WIN)) return send(429, { error: 'Too many sign-in tries. Wait a few minutes.' });
          if (!email) { await Auth.checkPassword('x', null); loginHit(req, null, LOGIN_MAX, LOGIN_WIN); return send(400, { error: 'Enter a valid email address.' }); }
          const a = await store.findByEmail(email);
          const ok = await Auth.checkPassword(b.password, a && a.phash);
          if (!a || !ok) { loginHit(req, email, LOGIN_MAX, LOGIN_WIN); return send(401, { error: 'Wrong email or password.' }); }
          Auth.pruneTokens(a);
          const issued = Auth.issueToken(a, Auth.SESSION_MS);
          await store.putAccount(a);
          log('email login ' + a.id);
          return send(200, publicAcct(a, issued));
        }
        if (url === '/api/v1/auth/logout' && M === 'POST') {
          const a = await auth(req); if (!a) return send(401, { error: 'auth' }); if (a.missing) return send(200, { ok: true });
          const m = /^Bearer u_[a-z0-9]{12}\.([a-f0-9]{48})$/.exec(req.headers.authorization || '');
          if (m) Auth.revokeToken(a, m[1]);
          await store.putAccount(a);
          return send(200, { ok: true });
        }
        if (url === '/api/v1/auth/me' && M === 'GET') {
          const a = await auth(req); if (!a) return send(401, { error: 'auth' }); if (a.missing) return send(404, { error: 'no account', missing: true });
          return send(200, { id: a.id, email: a.email || null, guest: !a.email });
        }
        if (url === '/api/v1/auth/forgot' && M === 'POST') {
          if (limited(req, 'forgot', 5, 3600e3)) return send(429, { error: 'Too many reset requests. Try later.' });
          const b = await body(req), email = Auth.validEmail(b.email);
          // Always 200 with the same shape so emails cannot be enumerated.
          const out = { ok: true };
          if (email) {
            const a = await store.findByEmail(email);
            if (a && a.phash) {
              if (limitedKey('forgotmail|' + email, 3, 3600e3)) return send(429, { error: 'Too many reset requests. Try later.' });
              const code = Auth.newResetCode();
              a.resetH = Auth.hashReset(code); a.resetExp = Date.now() + Auth.RESET_MS;
              await store.putAccount(a);
              const msg = Mail.resetEmail(code);
              const sent = await Mail.send(email, msg.subject, msg.text);
              out.mail = !!sent.sent;
              if (!sent.sent) out.reason = sent.reason || 'mail_not_configured';
              if (process.env.MAIL_DEV === '1' || process.env.MAIL_DEV === 'true') out.devReset = code;
            } else {
              out.mail = Mail.configured();
              if (!out.mail) out.reason = 'mail_not_configured';
            }
          } else {
            out.mail = Mail.configured();
            if (!out.mail) out.reason = 'mail_not_configured';
          }
          return send(200, out);
        }
        if (url === '/api/v1/auth/reset' && M === 'POST') {
          if (limited(req, 'reset', 10, 15 * 60e3)) return send(429, { error: 'Too many tries. Wait a few minutes.' });
          const b = await body(req), email = Auth.validEmail(b.email), pwErr = Auth.validPassword(b.password);
          if (!email) return send(400, { error: 'Enter a valid email address.' });
          if (pwErr) return send(400, { error: pwErr });
          const a = await store.findByEmail(email);
          const code = Auth.normReset(b.code);
          if (!a || !a.resetH || !a.resetExp || a.resetExp < Date.now() || a.resetH !== Auth.hashReset(code)) return send(400, { error: 'That reset code is invalid or has expired.' });
          a.phash = await Auth.hashPassword(b.password);
          a.resetH = null; a.resetExp = null;
          Auth.revokeAll(a);
          const issued = Auth.issueToken(a, Auth.SESSION_MS);
          await store.putAccount(a);
          log('password reset ' + a.id);
          return send(200, publicAcct(a, issued));
        }
        return send(404, { error: 'not found' });
      }

      if (url === '/api/v1/save') {
        const a = await auth(req); if (!a) return send(401, { error: 'auth' }); if (a.missing) return send(404, { error: 'no account', missing: true });
        if (M === 'GET') { const s = await store.getSave(a.id); return send(200, s ? { save: JSON.parse(s.data), savedAt: s.savedAt, progress: s.progress, rev: s.rev } : { save: null, rev: 0 }); }
        if (M === 'PUT') {
          const b = await body(req);
          if (!b.save || typeof b.save !== 'object' || !b.save.heroes) return send(400, { error: 'bad save' });
          const data = JSON.stringify(b.save); if (data.length > MAX_SAVE) return send(413, { error: 'save too large' });
          const cur = await store.getSave(a.id), curRev = cur ? cur.rev : 0;
          if (cur && !b.force && (+b.baseRev || 0) !== curRev) return send(409, { conflict: true, server: { savedAt: cur.savedAt, progress: cur.progress, rev: cur.rev } });
          const rec = { data, savedAt: Math.min(+b.savedAt || Date.now(), Date.now() + 60e3), progress: Math.max(0, Math.floor(+b.progress || 0)), rev: curRev + 1, updated: Date.now() };
          await store.putSave(a.id, rec);
          return send(200, { ok: true, rev: rec.rev, savedAt: rec.savedAt });
        }
      }
      if (url === '/api/v1/score' && M === 'POST') {
        const a = await auth(req); if (!a) return send(401, { error: 'auth' }); if (a.missing) return send(404, { error: 'no account', missing: true });
        const b = await body(req), board = String(b.board || ''), score = Math.floor(+b.score);
        if (!BOARD_RE.test(board)) return send(400, { error: 'bad board' });
        if (!boardOpen(board)) return send(409, { error: 'This event has ended.' });
        if (!(score >= 0 && score <= 5e6)) return send(400, { error: 'bad score' });
        if (limited(req, 'score', 30, 60e3)) return send(429, { error: 'slow down' });
        const name = cleanName(b.name); if (name !== a.name) { a.name = name; await store.putAccount(a); }
        await store.putScore(board, a.id, { name, score, meta: String(b.meta || '').slice(0, 40), at: Date.now() });
        const bd = await store.board(board, 0, a.id);
        return send(200, { ok: true, best: bd.me ? bd.me.score : score, rank: bd.me ? bd.me.rank : null, total: bd.total });
      }
      if (url === '/api/v1/board' && M === 'GET') {
        const board = String(q.get('b') || ''); if (!BOARD_RE.test(board)) return send(400, { error: 'bad board' });
        const a = await auth(req), me = a && !a.missing ? a.id : null, n = Math.max(1, Math.min(100, +q.get('n') || 50));
        const bd = await store.board(board, n, me);
        const strip = e => ({ name: e.name, score: e.score, meta: e.meta, me: !!me && e.id === me });
        return send(200, { board, top: bd.top.map(strip), total: bd.total, me: bd.me ? { rank: bd.me.rank, score: bd.me.score } : null });
      }
      if (url === '/api/v1/profile' && M === 'POST') { // v0.8.5 display name + achievement count shown to friends
        const a = await auth(req); if (!a) return send(401, { error: 'auth' }); if (a.missing) return send(404, { error: 'no account', missing: true });
        if (limited(req, 'prof', 30, 60e3)) return send(429, { error: 'slow down' });
        const b = await body(req), name = cleanDisplayName(b.name);
        const prof = JSON.stringify({ ach: Math.max(0, Math.min(999, Math.floor(+b.ach) || 0)), hero: /^[a-z]{2,12}$/.test(String(b.hero || '')) ? String(b.hero) : '' });
        if (name !== a.name || prof !== (a.prof || '')) { a.name = name; a.prof = prof; await store.setProfile(a.id, name, prof); P.profileChanged(a.id); }
        return send(200, { ok: true, name, code: await ensureFriendCode(store, a) });
      }
      if (url.startsWith('/api/v1/friends')) { // v0.8.5 friends list
        const a = await auth(req); if (!a) return send(401, { error: 'auth' }); if (a.missing) return send(404, { error: 'no account', missing: true });
        const code = await ensureFriendCode(store, a);
        if (url === '/api/v1/friends' && M === 'GET') {
          if (limited(req, 'frl', 60, 60e3)) return send(429, { error: 'slow down' });
          const [fr, rq] = await Promise.all([store.getFriends(a.id), store.getRequests(a.id)]);
          const look = async id => { const x = await store.getAccount(id); return x ? { x, code: await ensureFriendCode(store, x) } : null; };
          const friends = [];
          for (const f of fr) { const o = await look(f.id); if (!o) continue; const st = P.statusOf(f.id), pr = profOf(o.x); friends.push({ code: o.code, name: o.x.name || 'Survivor', ach: pr.ach, hero: pr.hero, since: f.since, s: st.s, ...(st.room ? { room: st.room } : {}) }); }
          const incoming = [], outgoing = [];
          for (const r of rq.incoming) { const o = await look(r.id); if (o) incoming.push({ code: o.code, name: o.x.name || 'Survivor', ach: profOf(o.x).ach, at: r.at }); }
          for (const r of rq.outgoing) { const o = await look(r.id); if (o) outgoing.push({ code: o.code, name: o.x.name || 'Survivor', at: r.at }); }
          const rank = { lobby: 0, match: 1, solo: 2, online: 3, offline: 4 };
          friends.sort((x, y) => (rank[x.s] - rank[y.s]) || x.name.localeCompare(y.name));
          return send(200, { me: { code, name: a.name || 'Survivor' }, friends, incoming, outgoing, limits: { friends: FRIEND.MAX_FRIENDS } });
        }
        if (M !== 'POST') return send(404, { error: 'not found' });
        const b = await body(req), other = normFriendCode(b.code);
        if (url === '/api/v1/friends/add') {
          // every attempt counts (valid or not) so friend codes can't be guessed by brute force
          if (limitedKey('fadd|' + a.id, FRIEND.ADD_PER_HOUR, 3600e3) || limited(req, 'fadd', FRIEND.ADD_PER_HOUR_IP, 3600e3)) return send(429, { error: 'Too many friend requests. Try again later.' });
          if (!FCODE_RE.test(other)) return send(400, { error: 'Friend codes are 6 letters and numbers.' });
          if (other === code) return send(400, { error: "That's your own code." });
          const oid = await store.findFriendCode(other); if (!oid) return send(404, { error: 'No player has that friend code.' });
          if (await store.areFriends(a.id, oid)) return send(200, { ok: true, state: 'friends' });
          const mine = await store.getFriends(a.id); if (mine.length >= FRIEND.MAX_FRIENDS) return send(409, { error: 'Your friends list is full.' });
          if (await store.hasRequest(oid, a.id)) { // they already asked: accept
            const theirs = await store.getFriends(oid); if (theirs.length >= FRIEND.MAX_FRIENDS) return send(409, { error: "That player's friends list is full." });
            await store.addFriend(a.id, oid); P.friendsChanged(a.id, oid, true); return send(200, { ok: true, state: 'friends' });
          }
          const rq = await store.getRequests(a.id); if (rq.outgoing.length >= FRIEND.MAX_OUT && !rq.outgoing.some(r => r.id === oid)) return send(409, { error: 'Too many pending requests. Cancel some first.' });
          const trq = await store.getRequests(oid); if (trq.incoming.length >= FRIEND.MAX_IN) return send(409, { error: "That player can't take more requests right now." });
          await store.addRequest(a.id, oid); P.requestsChanged(oid); return send(200, { ok: true, state: 'sent' });
        }
        if (!FCODE_RE.test(other)) return send(400, { error: 'bad code' });
        const oid = await store.findFriendCode(other); if (!oid) return send(404, { error: 'No player has that friend code.' });
        if (url === '/api/v1/friends/respond') {
          if (!(await store.hasRequest(oid, a.id))) return send(404, { error: 'That request is gone.' });
          if (b.accept) {
            const [m1, m2] = await Promise.all([store.getFriends(a.id), store.getFriends(oid)]);
            if (m1.length >= FRIEND.MAX_FRIENDS || m2.length >= FRIEND.MAX_FRIENDS) return send(409, { error: 'Friends list is full.' });
            await store.addFriend(a.id, oid); P.friendsChanged(a.id, oid, true); return send(200, { ok: true, state: 'friends' });
          }
          await store.delRequest(oid, a.id); P.requestsChanged(a.id); return send(200, { ok: true, state: 'declined' });
        }
        if (url === '/api/v1/friends/remove') {
          const was = await store.areFriends(a.id, oid);
          await store.removeFriend(a.id, oid); const c1 = await store.delRequest(a.id, oid), c2 = await store.delRequest(oid, a.id);
          if (was) P.friendsChanged(a.id, oid, false); else if (c1 || c2) { P.requestsChanged(oid); P.requestsChanged(a.id); }
          return send(200, { ok: true, state: 'removed' });
        }
        return send(404, { error: 'not found' });
      }
      if (url === '/api/v1/a' && M === 'POST') {
        if (limited(req, 'an', 60, 60e3)) return send(429, { error: 'slow down' });
        const b = await body(req), iid = String(b.iid || ''), sid = String(b.sid || '');
        if (!/^[a-z0-9]{8,32}$/i.test(iid) || !/^[a-z0-9]{4,32}$/i.test(sid) || !Array.isArray(b.ev)) return send(400, { error: 'bad batch' });
        const now = Date.now(), day = new Date(now).toISOString().slice(0, 10), plat = String(b.plat || '').slice(0, 12), ver = String(b.ver || '').slice(0, 12);
        const rows = b.ev.slice(0, 60).filter(e => e && /^[a-z_]{2,24}$/.test(e.n)).map(e => ({ day, n: e.n, k: e.k == null ? '' : String(e.k).slice(0, 32), v: Number.isFinite(+e.v) ? +e.v : null, iid, sid, plat, ver, at: now }));
        await store.addEvents(rows);
        return send(200, { ok: true, n: rows.length });
      }
      if (url === '/api/v1/analytics/summary' && M === 'GET') {
        if (!adminKey) return send(404, { error: 'analytics summary disabled (set ADMIN_KEY)' });
        const k = String(req.headers['x-admin-key'] || '');
        if (k.length !== adminKey.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(adminKey))) { limited(req, 'adm', 0, 60e3); return send(401, { error: 'admin key' }); }
        const days = Math.max(1, Math.min(90, +q.get('days') || 7)), since = new Date(Date.now() - (days - 1) * DAY).toISOString().slice(0, 10);
        return send(200, { since, days, store: store.kind, totals: await store.stats(), ...(await store.summary(since)) });
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      if (e && e.code === 413) return send(413, { error: 'too large' });
      if (e && e.code === 400) return send(400, { error: 'bad json' });
      log('api error ' + url + ': ' + (e && e.message)); return send(503, { error: 'Cloud service is busy. Your progress is safe on this device.' });
    }
  };
}
