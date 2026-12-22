'use strict';
// Proximity voice server: website + Roblox API + audio relay. Node only, no packages.
//   Roblox game  --POST /api/sync-->  positions, mute, reach, channels
//   Browser      --WebSocket /ws-->   microphone packets in, other players' packets out
// The server decides who hears whom, so a player can never listen to somebody far away.
// Nothing is recorded and nothing is written to disk.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.API_KEY || '';
if (API_KEY.length < 24) {
  console.error('API_KEY is missing or shorter than 24 characters. Run "npm run key" and set it.');
  process.exit(1);
}
const SECRET = crypto.createHmac('sha256', API_KEY).update('voice-token-v1').digest();
const TOKEN_DAYS = 30;
const CODE_MS = 10 * 60 * 1000;
const GAME_TIMEOUT = 20000; // the game may need several tries to reach us; do not silence a whole server meanwhile
const LINGER = 60000; // a phone that lost its connection for a moment still counts as linked
const MAX_REACH = 80;
const PACKET = 324; // 4 header bytes + 640 samples of 4-bit ADPCM (40 ms at 16 kHz)
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const players = new Map(); // userId -> { name, job, seen, pos, look, reach, muted, channels:Set, freq, tx, near, radio }
const clients = new Map(); // userId -> Conn
const away = new Map(); // userId -> when the connection was lost without pressing stop
const stopped = new Map(); // userId -> when the player pressed stop on the site
const codes = new Map(); // code -> { u, name, until }
const codeOf = new Map(); // userId -> code

// ---------------------------------------------------------------- helpers
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
const keyOk = (given) => crypto.timingSafeEqual(hash(given || ''), hash(API_KEY));
const sign = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
function makeToken(u, name) {
  const body = Buffer.from(JSON.stringify({ u, n: name, e: Date.now() + TOKEN_DAYS * 864e5 })).toString('base64url');
  return body + '.' + sign(body);
}
function readToken(token) {
  if (typeof token !== 'string' || token.length > 600) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const t = JSON.parse(Buffer.from(body, 'base64url').toString());
    return t.e > Date.now() ? t : null;
  } catch { return null; }
}
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const vol = (v, i) => (Array.isArray(v) ? Math.min(Math.max(num(v[i], 1), 0), 1) : 1);
const cleanName = (n) => String(n || '?').replace(/[\u0000-\u001f<>]/g, '').slice(0, 40);

const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || h.until < now) hits.set(key, (h = { n: 0, until: now + ms }));
  return ++h.n > max;
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new Error('too big')); req.destroy(); } else parts.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString() || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- Roblox API
function apiSync(body) {
  const now = Date.now();
  const job = String(body.job || '').slice(0, 64);
  const here = new Set();
  for (const p of Array.isArray(body.players) ? body.players.slice(0, 200) : []) {
    const u = num(p.u);
    if (!u || !Array.isArray(p.p)) continue;
    here.add(u);
    players.set(u, {
      name: cleanName(p.n), job, seen: now,
      pos: [num(p.p[0]), num(p.p[1]), num(p.p[2])],
      look: Array.isArray(p.l) ? [num(p.l[0]), num(p.l[1], -1)] : [0, -1],
      reach: Math.min(Math.max(num(p.r, 22), 1), MAX_REACH),
      muted: p.m === true,
      freq: typeof p.f === 'string' && p.f ? p.f.slice(0, 12) : '', // radio frequency; the game checked that he may use it
      tx: p.k === true, // holding the radio button: heard by everybody on the same frequency
      near: vol(p.v, 0), radio: vol(p.v, 1),
      channels: new Set((Array.isArray(p.c) ? p.c : []).slice(0, 4).map((c) => String(c).slice(0, 60))),
    });
  }
  for (const [u, p] of players) if (p.job === job && !here.has(u)) players.delete(u);
  const linked = [];
  const talking = [];
  const nomic = [];
  const off = [];
  for (const u of here) {
    const c = clients.get(u);
    if (c) { linked.push(u); if (c.mic === false) nomic.push(u); if (now - c.spoke < 500) talking.push(u); }
    else if (now - (away.get(u) || 0) < LINGER) linked.push(u);
    if (!c && stopped.has(u)) off.push(u);
  }
  return { linked, talking, nomic, stopped: off };
}
function apiCode(body) {
  const u = num(body.u);
  if (!u) return null;
  const old = codeOf.get(u);
  if (old && codes.get(old)?.until > Date.now() + 60000) return { code: old };
  if (old) codes.delete(old);
  let code;
  do { code = Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join(''); } while (codes.has(code));
  codes.set(code, { u, name: cleanName(body.n), until: Date.now() + CODE_MS });
  codeOf.set(u, code);
  return { code };
}

// ---------------------------------------------------------------- website
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/worklet.js': ['worklet.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
for (const f of Object.values(FILES)) f[2] = fs.readFileSync(path.join(__dirname, 'public', f[0]));

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && url === '/health') return json(res, 200, { ok: true });
    if (req.method === 'GET' && FILES[url]) {
      res.writeHead(200, {
        'content-type': FILES[url][1], 'cache-control': 'no-cache',
        'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
        'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'permissions-policy': 'microphone=(self)',
      });
      return res.end(FILES[url][2]);
    }
    if (req.method === 'POST' && url.startsWith('/api/')) {
      if (!keyOk(req.headers['x-api-key'])) return json(res, 401, { error: 'key' });
      const body = await readBody(req, 200000);
      if (url === '/api/sync') return json(res, 200, apiSync(body));
      if (url === '/api/code') { const out = apiCode(body); return json(res, out ? 200 : 400, out || { error: 'user' }); }
    }
    if (req.method === 'POST' && url === '/claim') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
      if (limited('ip:' + ip, 12, 60000) || limited('all', 600, 60000)) return json(res, 429, { error: 'slow' });
      const code = String((await readBody(req, 500)).code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const c = codes.get(code);
      if (!c || c.until < Date.now()) return json(res, 400, { error: 'code' });
      codes.delete(code); codeOf.delete(c.u);
      return json(res, 200, { token: makeToken(c.u, c.name), name: c.name });
    }
    json(res, 404, { error: 'not found' });
  } catch { if (!res.headersSent) json(res, 400, { error: 'bad request' }); }
});

// ---------------------------------------------------------------- WebSocket (small, only what this site needs)
class Conn {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.u = 0; this.mic = null; this.spoke = 0; this.alive = true;
    this.slot = 0; this.windowStart = 0; this.windowCount = 0; this.closed = false;
    sock.setNoDelay(true);
    sock.on('data', (d) => this.onData(d));
    sock.on('error', () => this.end());
    sock.on('close', () => this.end());
    this.authTimer = setTimeout(() => { if (!this.u) this.close(4001); }, 8000);
  }
  frame(op, data) {
    if (this.closed) return;
    const n = data.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
    this.sock.write(Buffer.concat([head, data]));
  }
  text(o) { this.frame(1, Buffer.from(JSON.stringify(o))); }
  audio(data) { if (this.sock.writableLength < 65536) this.frame(2, data); } // slow network: skip, never pile up
  close(code) {
    if (this.closed) return;
    this.frame(8, Buffer.from([code >> 8, code & 255]));
    this.sock.end();
    this.end();
  }
  end() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.authTimer);
    if (this.u && clients.get(this.u) === this) {
      clients.delete(this.u);
      (this.bye ? stopped : away).set(this.u, Date.now());
    }
    this.sock.destroySoon ? this.sock.destroySoon() : this.sock.destroy();
  }
  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.closed && this.buf.length >= 2) {
      const b = this.buf;
      const op = b[0] & 15;
      let len = b[1] & 127;
      let at = 2;
      if (!(b[0] & 0x80) || !(b[1] & 0x80) || len === 127) return this.close(1002);
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); at = 4; }
      if (len > 2000) return this.close(1009);
      if (b.length < at + 4 + len) return;
      const mask = b.subarray(at, at + 4);
      const data = Buffer.from(b.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(at + 4 + len);
      if (op === 8) return this.close(1000);
      if (op === 9) this.frame(10, data);
      else if (op === 10) this.alive = true;
      else if (op === 1) this.onText(data);
      else if (op === 2) this.onAudio(data);
      else return this.close(1002);
    }
  }
  onText(data) {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (this.u) {
      if (m && typeof m.mic === 'boolean') this.mic = m.mic;
      if (m && m.ping) this.text({ t: 'pong' });
      if (m && m.bye) this.bye = true;
      return;
    }
    const t = readToken(m && m.token);
    if (!t) return this.close(4003);
    this.u = t.u;
    clearTimeout(this.authTimer);
    const old = clients.get(t.u);
    clients.set(t.u, this);
    away.delete(t.u); stopped.delete(t.u);
    if (old) old.close(4002); // the newest tab wins
    this.text({ t: 'hello', name: t.n });
    sendState(this);
  }
  onAudio(data) {
    if (!this.u || data.length !== PACKET) return;
    const now = Date.now();
    if (now - this.windowStart > 1000) { this.windowStart = now; this.windowCount = 0; }
    if (++this.windowCount > 40) return; // 25 packets a second is normal
    const me = players.get(this.u);
    if (!me || (me.muted && !me.tx)) return;
    if (!me.muted) this.spoke = now;
    for (const [u, p] of players) {
      if (u === this.u || p.job !== me.job) continue;
      const c = clients.get(u);
      if (!c) continue;
      const h = hear(me, p);
      if (!h) continue;
      const out = Buffer.allocUnsafe(12 + data.length);
      out.writeDoubleLE(this.u, 0);
      out[8] = Math.round(h.gain * 255);
      out.writeInt8(Math.round(h.pan * 100), 9);
      out[10] = h.radio ? 1 : 0;
      out[11] = 0;
      data.copy(out, 12);
      c.audio(out);
    }
  }
}
// how the listener hears the speaker: null = not at all
function hear(speaker, listener) {
  let radio = false;
  let best = 0;
  if (speaker.tx && speaker.freq && speaker.freq === listener.freq) { best = listener.radio; radio = best > 0; }
  if (speaker.muted) return best > 0.01 ? { gain: best, pan: 0, radio } : null; // muted: only the radio button is heard
  for (const c of speaker.channels) if (listener.channels.has(c)) { best = 1; radio = true; }
  const dx = speaker.pos[0] - listener.pos[0];
  const dy = speaker.pos[1] - listener.pos[1];
  const dz = speaker.pos[2] - listener.pos[2];
  const d = Math.hypot(dx, dy, dz);
  let pan = 0;
  if (d < speaker.reach) {
    const full = speaker.reach * 0.25;
    const clear = d <= full ? 1 : Math.pow((speaker.reach - d) / (speaker.reach - full), 1.5);
    const near = clear * listener.near;
    // standing next to him: his own voice, not the radio on top of it
    if (!radio || (clear >= 0.6 && near >= 0.2)) {
      best = near; radio = false;
      const flat = Math.hypot(dx, dz);
      const l = Math.hypot(listener.look[0], listener.look[1]) || 1;
      if (flat > 1) pan = ((dx * -listener.look[1] + dz * listener.look[0]) / (flat * l)) * 0.8 * Math.min(flat / 6, 1);
    }
  }
  return best > 0.01 ? { gain: best, pan, radio } : null;
}
function sendState(c) {
  const p = players.get(c.u);
  const s = JSON.stringify({ t: 'state', game: !!p, muted: !!p && p.muted, reach: p ? p.reach : 0, channels: p ? p.channels.size : 0, freq: p ? p.freq : '', tx: !!p && p.tx });
  if (s !== c.lastState) { c.lastState = s; c.frame(1, Buffer.from(s)); }
}

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  let host = '';
  try { host = new URL(req.headers.origin).host; } catch { /* no origin */ }
  if (req.url.split('?')[0] !== '/ws' || !key || host !== req.headers.host || clients.size > 2000) return sock.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  new Conn(sock);
});

setInterval(() => {
  const now = Date.now();
  for (const [u, p] of players) if (now - p.seen > GAME_TIMEOUT) players.delete(u);
  for (const c of clients.values()) sendState(c);
}, 500);
setInterval(() => {
  const now = Date.now();
  for (const [code, c] of codes) if (c.until < now) { codes.delete(code); if (codeOf.get(c.u) === code) codeOf.delete(c.u); }
  for (const [k, h] of hits) if (h.until < now) hits.delete(k);
  for (const [u, at] of away) if (now - at > LINGER) away.delete(u);
  for (const [u, at] of stopped) if (now - at > 864e5) stopped.delete(u);
  for (const c of clients.values()) {
    if (!c.alive) { c.end(); continue; }
    c.alive = false; c.frame(9, Buffer.alloc(0));
  }
}, 25000);

server.listen(PORT, () => console.log('voice server on port ' + PORT));
