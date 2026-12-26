// Dead Midway server: static file host for dist/ + a tiny WebSocket room relay + (v0.8.0) the game API in api.mjs:
// guest accounts + cloud saves, daily/weekly event leaderboards, co-op quick match, privacy-friendly analytics.
// Optional env (v0.8.0): DATABASE_URL (Postgres; else memory), DATA_DIR (file snapshot for the memory store), ADMIN_KEY (analytics summary).
// v0.8.5: friends presence over the same WebSocket (see "presence" below): {t:'hello', id, token} authenticates a socket as a
// cloud account; friends see online / in lobby / in a match / playing solo, and a one-tap co-op invite. No chat, no IPs.
// Zero dependencies (Node 18+). Run:  node server/server.mjs   (PORT env, default 8787)
// v0.7.0 deploy settings (all optional env vars, see SERVER_SETUP.md / render.yaml):
//   PORT             listen port (Render sets this)            STATIC_DIR   folder to serve, or "none" for relay-only
//   ALLOWED_ORIGINS  comma list of web origins allowed to open a WebSocket, e.g.
//                    "https://localhost,https://your-site.netlify.app"  (https://localhost = the Android app). Empty = allow all.
//   MAX_CLIENTS      connection cap (default 400)              MAX_ROOMS    room cap (default 150)
// Rooms: 4-letter codes, 2-4 players. The room creator is the host and runs the simulation;
// the server only relays messages (guest -> host, host -> one guest or everyone).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openStore } from './store.mjs';
import * as Mail from './mail.mjs';
import { createApi, checkToken, ensureFriendCode, cleanDisplayName, FCODE_RE } from './api.mjs';

const PORT = +(process.env.PORT || 8787);
const ROOT = path.resolve(process.env.STATIC_DIR || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'dist'));
const MAX_PLAYERS = 4, MAX_MSG = 512 * 1024, MAX_BUFFER = 1.5 * 1024 * 1024;
const STATIC_OFF = String(process.env.STATIC_DIR || '').toLowerCase() === 'none' || !fs.existsSync(ROOT);
const ORIGINS = String(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const MAX_CLIENTS = +(process.env.MAX_CLIENTS || 400), MAX_ROOMS = +(process.env.MAX_ROOMS || 150), MSG_PER_SEC = 120;
const VERSION = '0.9.3', started = Date.now();
const store = await openStore();
await Mail.init(store);
const presence = { statusOf: id => statusOf(id), friendsChanged: (a, b, added) => friendsChanged(a, b, added), requestsChanged: id => notify(id, { t: 'fr' }), profileChanged: id => profileChanged(id) };
const api = createApi({ store, version: VERSION, originOk, ORIGINS, adminKey: process.env.ADMIN_KEY || '', log: s => log(s), presence });
function originOk(o) { return !ORIGINS.length || (o && ORIGINS.includes(String(o).replace(/\/$/, ''))); }
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };


// ---------- v0.9.3 one-time Gmail connect (password-reset email over the Gmail API / HTTPS) ----------
// GET /admin/gmail/connect?key=GMAIL_CONNECT_KEY  -> redirects to Google; sign in as the sender account and approve "send email".
// GET /admin/gmail/callback                        -> Google redirects back here; the refresh token is saved in the database.
// GET /admin/gmail/status?key=...                  -> what is configured.   GET /admin/gmail/test?key=...[&to=addr] -> sends a test email.
const CONNECT_KEY = (process.env.GMAIL_CONNECT_KEY || '').trim();
const admHits = new Map();
function admLimited(req) { const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), now = Date.now(); let b = admHits.get(ip); if (!b || now - b.t > 600e3) admHits.set(ip, b = { t: now, n: 0 }); return ++b.n > 30; }
function keyOk(k) { k = String(k || ''); return !!CONNECT_KEY && k.length === CONNECT_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(CONNECT_KEY)); }
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function page(res, code, title, msg) { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); res.end('<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title><body style="font-family:system-ui;max-width:32em;margin:3em auto;padding:0 1em"><h2>' + esc(title) + '</h2><p>' + esc(msg) + '</p>'); }
async function adminGmail(req, res, url) {
  const q = new URL(req.url, 'http://x').searchParams;
  if (!CONNECT_KEY) return page(res, 404, 'Not enabled', 'Set GMAIL_CONNECT_KEY on the server to enable this.');
  if (admLimited(req)) return page(res, 429, 'Slow down', 'Too many tries. Wait a few minutes.');
  try {
    if (url === '/admin/gmail/callback') {
      if (!Mail.checkState(CONNECT_KEY, q.get('state'))) return page(res, 400, 'Link expired', 'Start again from the connect link.');
      if (q.get('error')) return page(res, 400, 'Not connected', 'Google said: ' + String(q.get('error')).slice(0, 80));
      const r = await Mail.completeConnect(String(q.get('code') || ''));
      if (!r.ok) { log('gmail connect failed: ' + r.error); return page(res, 400, 'Not connected', r.error); }
      log('gmail connected for ' + r.email);
      return page(res, 200, 'Gmail connected', 'Password-reset emails will now be sent from ' + r.email + '. You can close this page.');
    }
    if (!keyOk(q.get('key'))) return page(res, 401, 'Not allowed', 'Wrong or missing key.');
    if (url === '/admin/gmail/connect') {
      if (!Mail.oauthReady()) return page(res, 503, 'Google client not set', 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server first.');
      res.writeHead(302, { Location: Mail.authUrl(Mail.makeState(CONNECT_KEY)), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return res.end();
    }
    if (url === '/admin/gmail/status') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(await Mail.status())); }
    if (url === '/admin/gmail/test') {
      if (!Mail.gmailReady()) return page(res, 409, 'Not connected', 'Run the connect link first.');
      const to = String(q.get('to') || Mail.SENDER()), m = await Mail.send(to, 'Dead Midway test email', 'This is a test email from the Dead Midway server. Password-reset emails are working.\n');
      return page(res, m.sent ? 200 : 502, m.sent ? 'Test email sent' : 'Send failed', m.sent ? 'Sent to ' + to : 'Reason: ' + (m.reason || 'unknown') + ' (see server logs).');
    }
    return page(res, 404, 'Not found', '');
  } catch (e) { log('admin gmail error: ' + (e && e.message)); return page(res, 500, 'Error', 'Something went wrong. See server logs.'); }
}

// ---------- static files ----------
const server = http.createServer((req, res) => {
  let url; try { url = decodeURIComponent((req.url || '/').split('?')[0]); } catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('bad request'); } // malformed %-escapes must not crash the server
  const cors = { 'Access-Control-Allow-Origin': ORIGINS.length ? (originOk(req.headers.origin) ? req.headers.origin : 'null') : '*', 'Vary': 'Origin' };
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors }); return res.end(JSON.stringify({ ok: true, version: VERSION, rooms: rooms.size, clients: clients.size, queue: quickQ.length, online: pres.size, store: store.kind + (store.degraded ? ' (' + store.degraded + ')' : ''), uptime: Math.round((Date.now() - started) / 1000) })); }
  if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '600' }); return res.end(); }
  if (url.startsWith('/admin/gmail/')) return adminGmail(req, res, url);
  if (url.startsWith('/api/')) return api(req, res, url, cors); // v0.8.0: accounts, cloud save, events/leaderboards, analytics
  if ((req.method === 'GET' || req.method === 'HEAD') && (url === '/privacy' || url === '/privacy/' || (STATIC_OFF && url === '/'))) { // v0.9.3 homepage + privacy policy (OAuth consent screen links)
    const f = path.join(path.dirname(new URL(import.meta.url).pathname), 'pages', url === '/' ? 'index.html' : 'privacy.html');
    return fs.readFile(f, (err, data) => { if (err) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('page missing'); } res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : data); });
  }
  if (STATIC_OFF) { res.writeHead(url === '/' ? 200 : 404, { 'Content-Type': 'text/plain', ...cors }); return res.end(url === '/' ? 'Dead Midway co-op server ' + VERSION + ' is running. WebSocket endpoint: /ws' : 'not found'); }
  let p = path.join(ROOT, url);
  if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const type = TYPES[path.extname(p)] || 'application/octet-stream', m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) { const a = m[1] ? +m[1] : 0, b = m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1; res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${a}-${b}/${data.length}`, 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1 }); return res.end(data.subarray(a, b + 1)); }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': p.endsWith('.html') ? 'no-cache' : 'public, max-age=3600', 'Accept-Ranges': 'bytes' }); res.end(data);
  });
});

// ---------- minimal RFC 6455 WebSocket ----------
const clients = new Set(), rooms = new Map();
let nextId = 1;
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
  if (!originOk(req.headers.origin)) { sock.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); sock.destroy(); log('rejected origin ' + req.headers.origin); return; }
  if (clients.size >= MAX_CLIENTS) { sock.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { id: 'p' + (nextId++).toString(36), sock, buf: Buffer.alloc(0), frags: [], room: null, name: 'Survivor', alive: true, win: Date.now(), n: 0 };
  clients.add(c);
  sock.on('data', d => { c.buf = Buffer.concat([c.buf, d]); parse(c); });
  sock.on('close', () => drop(c)); sock.on('error', () => drop(c));
});
function parse(c) {
  for (;;) {
    if (!clients.has(c)) return; // dropped (closed) sockets don't act on buffered frames
    const b = c.buf; if (b.length < 2) return;
    const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80; let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > MAX_MSG) { c.sock.destroy(); return; }
    const need = off + (masked ? 4 : 0) + len; if (b.length < need) return;
    let payload = b.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const mk = b.subarray(off, off + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i & 3]; }
    c.buf = b.subarray(need);
    if (op === 0x8) { frame(c, payload.subarray(0, 2), 0x8); drop(c, true); return; } // v0.8.5: echo the close and drop right away so friends see 'offline' at once (proxies may hold half-closed sockets)
    if (op === 0x9) { frame(c, payload, 0xA); continue; }
    if (op === 0xA) { c.alive = true; continue; }
    if (op === 0x1 || op === 0x0) {
      c.frags.push(payload);
      if (fin) {
        const now = Date.now(); if (now - c.win > 1000) { c.win = now; c.n = 0; } if (++c.n > MSG_PER_SEC) continue; // flood guard
        const text = Buffer.concat(c.frags).toString('utf8'); c.frags = []; let m; try { m = JSON.parse(text); } catch (e) { continue; } if (!m || typeof m !== 'object') continue; handle(c, m, text);
      }
    }
  }
}
function frame(c, data, op = 0x1) {
  if (c.sock.destroyed) return;
  const len = data.length; let h;
  if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
  else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  h[0] = 0x80 | op; c.sock.write(Buffer.concat([h, data]));
}
function send(c, obj, droppable) {
  if (!c || c.sock.destroyed) return;
  if (droppable && c.sock.writableLength > MAX_BUFFER) return; // slow client: skip snapshots instead of queueing forever
  frame(c, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)));
}

// ---------- rooms ----------
function code() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; let s; do { s = ''; for (let i = 0; i < 4; i++) s += A[crypto.randomInt(A.length)]; } while (rooms.has(s)); return s; }
function roster(r) { return r.players.map(p => ({ id: p.id, name: p.name, host: p === r.host })); }
function broadcastRoster(r) { const list = roster(r); r.players.forEach(p => send(p, { t: 'roster', players: list })); }
function clean(n) { return String(n || 'Survivor').replace(/[<>]/g, '').trim().slice(0, 14) || 'Survivor'; }
function handle(c, m) {
  if (m.t === 'hello' || m.t === 'hb' || m.t === 'invite' || m.t === 'bye') return presMsg(c, m); // v0.8.5 friends presence
  if ((m.t === 'create' || m.t === 'join' || m.t === 'quick') && m.pk) linkAcct(c, m.pk);
  if (m.t === 'create') {
    if (rooms.size >= MAX_ROOMS) return send(c, { t: 'error', msg: 'Servers are busy right now. Please try again in a minute.' });
    unqueue(c); leave(c); c.name = clean(m.name);
    const r = { code: code(), host: c, players: [c], locked: false, created: Date.now() }; rooms.set(r.code, r); c.room = r;
    send(c, { t: 'joined', code: r.code, id: c.id, host: true, players: roster(r) });
    log(`room ${r.code} created by ${c.name}`); roomChanged(r);
  } else if (m.t === 'join') {
    const r = rooms.get(String(m.code || '').toUpperCase());
    if (!r) return send(c, { t: 'error', msg: 'Room not found. Check the code.' });
    if (r.locked) return send(c, { t: 'error', msg: 'That game has already started.' });
    if (r.players.length >= MAX_PLAYERS) return send(c, { t: 'error', msg: 'Room is full (4 players).' });
    unqueue(c); leave(c); c.name = clean(m.name); r.players.push(c); c.room = r;
    send(c, { t: 'joined', code: r.code, id: c.id, host: false, players: roster(r) });
    broadcastRoster(r); log(`${c.name} joined ${r.code} (${r.players.length})`); roomChanged(r);
  } else if (m.t === 'lock') {
    if (c.room && c.room.host === c && !c.room.locked) { c.room.locked = true; roomChanged(c.room); }
  } else if (m.t === 'msg') {
    const r = c.room; if (!r) return;
    const snap = m.d && m.d.k === 's';
    if (c === r.host) {
      const out = JSON.stringify({ t: 'msg', from: c.id, d: m.d });
      if (m.to === '*' || !m.to) r.players.forEach(p => { if (p !== c) send(p, out, snap); });
      else { const p = r.players.find(q => q.id === m.to); if (p) send(p, out, snap); }
    } else send(r.host, { t: 'msg', from: c.id, d: m.d });
  } else if (m.t === 'leave') { unqueue(c); leave(c); }
  else if (m.t === 'quick') quick(c, m);           // v0.8.0 co-op quick match (older clients never send this)
  else if (m.t === 'unquick') { unqueue(c); send(c, { t: 'unqueued' }); }
}
// ---------- v0.8.0 quick match: a FIFO queue; the first two waiting players are put in a fresh room (oldest = host) ----------
const quickQ = [];
function unqueue(c) { const i = quickQ.indexOf(c); if (i >= 0) quickQ.splice(i, 1); c.quick = false; }
function quick(c, m) {
  unqueue(c); leave(c); c.name = clean(m.name); c.quick = true; c.qAt = Date.now(); c.qUnl = Math.max(1, Math.min(99, +m.unl || 1));
  quickQ.push(c);
  if (quickQ.length >= 2) {
    if (rooms.size >= MAX_ROOMS) { unqueue(c); return send(c, { t: 'error', msg: 'Servers are busy right now. Please try again in a minute.' }); }
    const a = quickQ.shift(), b = quickQ.shift(); a.quick = b.quick = false;
    const r = { code: code(), host: a, players: [a, b], locked: false, created: Date.now(), quick: true }; rooms.set(r.code, r); a.room = b.room = r;
    const unl = Math.min(a.qUnl, b.qUnl);
    send(a, { t: 'joined', code: r.code, id: a.id, host: true, quick: true, unl, players: roster(r) });
    send(b, { t: 'joined', code: r.code, id: b.id, host: false, quick: true, unl, players: roster(r) });
    broadcastRoster(r); log(`quick match ${r.code}: ${a.name} + ${b.name}`); roomChanged(r);
  } else quickQ.forEach((q, i) => send(q, { t: 'queued', pos: i + 1, n: quickQ.length }));
}
function leave(c) {
  const r = c.room; if (!r) return; c.room = null;
  r.players = r.players.filter(p => p !== c);
  if (c.acct) acctChanged(c.acct);
  if (r.host === c) { r.players.forEach(p => { p.room = null; send(p, { t: 'hostleft' }); }); rooms.delete(r.code); log(`room ${r.code} closed`); roomChanged(r); return; }
  r.players.forEach(p => send(p, { t: 'left', id: c.id }));
  broadcastRoster(r); roomChanged(r);
}
function drop(c, graceful) { if (!clients.has(c)) return; clients.delete(c); unqueue(c); leave(c); presDrop(c); try { if (graceful) c.sock.end(); else c.sock.destroy(); } catch (e) {} }

// ---------- v0.8.5 friends presence ----------
// pres: account id -> { socks: Set(presence sockets), code, name, friends: Map(friendId -> friendCode), last: 'status|room', inv: Map }
// A co-op socket is linked to its account through the presence key (pk) the presence socket got in 'hi', so the server itself
// knows who is in which room: status = 'lobby' (room open, joinable by friends), 'match' (room started), 'solo' (client says
// it's in a solo run), 'online', or 'offline'. Room codes are only ever sent to that player's friends.
const pres = new Map(), pkeys = new Map(), coopOf = new Map();
const INV = { perTarget: 15e3, perMin: 12 };
function linkAcct(c, pk) {
  const id = pkeys.get(String(pk)); if (!id || c.acct === id) return;
  if (c.acct) unlinkAcct(c);
  c.acct = id; let s = coopOf.get(id); if (!s) coopOf.set(id, s = new Set()); s.add(c);
}
function unlinkAcct(c) { const id = c.acct; if (!id) return; c.acct = null; const s = coopOf.get(id); if (s) { s.delete(c); if (!s.size) coopOf.delete(id); } acctChanged(id); }
function joinable(r) { return !!r && !r.locked && !r.quick && r.players.length < MAX_PLAYERS && rooms.get(r.code) === r; }
function statusOf(id) {
  const cs = coopOf.get(id);
  if (cs) for (const c of cs) if (c.room) return c.room.locked ? { s: 'match' } : joinable(c.room) ? { s: 'lobby', room: c.room.code } : { s: 'match' };
  const p = pres.get(id); if (!p || !p.socks.size) return { s: 'offline' };
  for (const k of p.socks) if (k.activity === 'solo') return { s: 'solo' };
  return { s: 'online' };
}
function notify(id, obj) { const p = pres.get(id); if (p) p.socks.forEach(k => send(k, obj)); }
function acctChanged(id) {
  const p = pres.get(id); if (!p) return; // only accounts with a presence socket are visible to friends
  const st = statusOf(id), key = st.s + '|' + (st.room || ''); if (key === p.last) return; p.last = key;
  for (const fid of p.friends.keys()) if (pres.has(fid)) notify(fid, { t: 'fp', code: p.code, s: st.s, ...(st.room ? { room: st.room } : {}) });
  if (st.s === 'offline' && !p.socks.size) pres.delete(id);
}
function roomChanged(r) { r.players.forEach(p => { if (p.acct) acctChanged(p.acct); }); if (r.host && r.host.acct) acctChanged(r.host.acct); }
async function loadFriends(id) {
  const m = new Map();
  for (const f of await store.getFriends(id)) { const a = await store.getAccount(f.id); if (a) m.set(f.id, await ensureFriendCode(store, a)); }
  return m;
}
async function friendsChanged(a, b, added) {
  for (const [x, y] of [[a, b], [b, a]]) {
    const p = pres.get(x); if (!p) continue;
    try { p.friends = await loadFriends(x); } catch (e) { if (!added) { for (const [fid] of p.friends) if (fid === y) p.friends.delete(fid); } }
    notify(x, { t: 'fr' });
  }
  if (added) for (const [x, y] of [[a, b], [b, a]]) { const px = pres.get(x), py = pres.get(y); if (px && py) { const st = statusOf(y); notify(x, { t: 'fp', code: py.code, s: st.s, ...(st.room ? { room: st.room } : {}) }); } }
}
function profileChanged(id) { const p = pres.get(id); if (!p) return; store.getAccount(id).then(a => { if (a) p.name = a.name || 'Survivor'; }).catch(() => {}); for (const fid of p.friends.keys()) notify(fid, { t: 'fr' }); }
async function presMsg(c, m) {
  if (m.t === 'hello') {
    if (c.pres || c.helloBusy) return; if ((c.hellos = (c.hellos || 0) + 1) > 5) { c.sock.destroy(); return; }
    c.helloBusy = true; let a = null;
    try { a = await checkToken(store, m.id, m.token); } catch (e) { a = null; }
    c.helloBusy = false;
    if (!clients.has(c)) return;
    if (!a) return send(c, { t: 'hello_err', error: 'auth' });
    let p = pres.get(a.id);
    try {
      const code = await ensureFriendCode(store, a);
      if (!p) { p = { socks: new Set(), code, name: a.name || 'Survivor', friends: await loadFriends(a.id), last: '', inv: new Map(), invT: [] }; pres.set(a.id, p); }
    } catch (e) { return send(c, { t: 'hello_err', error: 'busy' }); }
    if (!clients.has(c)) { if (!p.socks.size) pres.delete(a.id); return; }
    if (p.socks.size >= 4) { const old = p.socks.values().next().value; presDrop(old); try { old.sock.end(); } catch (e) {} } // a few devices/tabs per account
    c.pres = a.id; c.activity = m.a === 'solo' ? 'solo' : 'menu'; c.pk = crypto.randomBytes(16).toString('hex'); pkeys.set(c.pk, a.id); p.socks.add(c);
    const friends = [...p.friends].map(([fid, code]) => { const st = statusOf(fid); return { code, s: st.s, ...(st.room ? { room: st.room } : {}) }; });
    send(c, { t: 'hi', code: p.code, pk: c.pk, friends });
    acctChanged(a.id);
    return;
  }
  if (!c.pres) return;
  const id = c.pres, p = pres.get(id); if (!p) return;
  if (m.t === 'hb') { const a = m.a === 'solo' ? 'solo' : 'menu'; if (a !== c.activity) { c.activity = a; acctChanged(id); } return; }
  if (m.t === 'bye') { presDrop(c); return; }
  if (m.t === 'invite') {
    const to = String(m.to || '').toUpperCase(), now = Date.now();
    if (!FCODE_RE.test(to)) return send(c, { t: 'inv_err', to: '', error: 'bad code' });
    let fid = null; for (const [k, v] of p.friends) if (v === to) fid = k;
    if (!fid) return send(c, { t: 'inv_err', to, error: 'not friends' });
    const st = statusOf(id); if (st.s !== 'lobby') return send(c, { t: 'inv_err', to, error: 'Create a room first.' });
    p.invT = p.invT.filter(t => now - t < 60e3);
    if (p.invT.length >= INV.perMin || now - (p.inv.get(fid) || 0) < INV.perTarget) return send(c, { t: 'inv_err', to, error: 'Wait a few seconds before inviting again.' });
    if (!pres.has(fid)) return send(c, { t: 'inv_err', to, error: 'offline' });
    p.invT.push(now); p.inv.set(fid, now);
    notify(fid, { t: 'inv', from: { code: p.code, name: cleanDisplayName(p.name) }, room: st.room }); // fixed-format invite: no free text
    return send(c, { t: 'inv_ok', to });
  }
}
function presDrop(c) {
  if (c.acct) unlinkAcct(c);
  const id = c.pres; if (!id) return; c.pres = null; if (c.pk) { pkeys.delete(c.pk); c.pk = null; }
  const p = pres.get(id); if (!p) return; p.socks.delete(c);
  if (!p.socks.size) { // last device went offline: tell friends, then forget the cache (coop links that used this pk stay until they leave)
    const st = statusOf(id); if (st.s === 'offline') for (const fid of p.friends.keys()) if (pres.has(fid)) notify(fid, { t: 'fp', code: p.code, s: 'offline' });
    if (st.s === 'offline') pres.delete(id); else { p.last = ''; acctChanged(id); }
  } else acctChanged(id);
}
function log(s) { console.log(new Date().toISOString(), s); }
// heartbeat: drop dead sockets, expire empty/stale rooms
setInterval(() => {
  clients.forEach(c => { if (!c.alive) return drop(c); c.alive = false; frame(c, Buffer.alloc(0), 0x9); });
  rooms.forEach((r, k) => { if (!r.players.length || Date.now() - r.created > 6 * 3600e3) rooms.delete(k); });
  for (let i = quickQ.length - 1; i >= 0; i--) if (Date.now() - quickQ[i].qAt > 10 * 60e3 || quickQ[i].sock.destroyed) { send(quickQ[i], { t: 'unqueued', timeout: true }); unqueue(quickQ[i]); }
}, 25000);
setInterval(() => { store.prune().catch(e => log('prune failed ' + e.message)); }, 6 * 3600e3).unref();
store.prune().catch(() => {});

server.listen(PORT, '0.0.0.0', () => console.log(`Dead Midway server ${VERSION} on port ${PORT}  (store: ${store.kind}, static: ${STATIC_OFF ? 'off' : ROOT}, origins: ${ORIGINS.join(' ') || 'any'}, websocket: /ws)`));
function shutdown() { log('shutting down'); clients.forEach(c => { try { c.sock.end(); } catch (e) {} }); store.close().catch(() => {}); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
