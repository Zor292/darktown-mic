'use strict';
// Starts the server and drives it like the game and like several browsers.
const { spawn } = require('child_process');
const assert = require('assert');
const path = require('path');
const PORT = 38471, B = 'http://localhost:' + PORT, KEY = 'test-key-test-key-test-key-1234';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (u, b, key) => fetch(B + u, { method: 'POST', headers: key ? { 'x-api-key': key } : {}, body: JSON.stringify(b) });
const pl = (u, x, z, o = {}) => ({ u, n: 'P' + u, p: [x, 0, z], l: [0, -1], r: 22, ...o });
let n = 0;
const ok = (name) => { n++; console.log('ok  ' + name); };
async function link(u) {
  const { code } = await (await post('/api/code', { u, n: 'P' + u }, KEY)).json();
  const r = await post('/claim', { code: code.toLowerCase() });
  assert.equal(r.status, 200);
  assert.equal((await post('/claim', { code })).status, 400);
  return (await r.json()).token;
}
function open(token) {
  return new Promise((res) => {
    const w = new WebSocket('ws://localhost:' + PORT + '/ws', { headers: { origin: B } });
    w.binaryType = 'arraybuffer'; w.got = []; w.states = []; w.code = 0;
    w.onopen = () => w.send(JSON.stringify({ token }));
    w.onmessage = ({ data }) => {
      if (typeof data !== 'string') return w.got.push(Buffer.from(data));
      const m = JSON.parse(data); if (m.t === 'hello') res(w); else w.states.push(m);
    };
    w.onclose = (e) => { w.code = e.code; res(w); };
  });
}
(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, API_KEY: KEY }, stdio: 'inherit' });
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { await sleep(100); } }
    assert.equal((await post('/api/sync', {}, 'wrong')).status, 401); assert.equal((await post('/api/code', { u: 1 })).status, 401); ok('api needs the key');
    assert.equal((await post('/claim', { code: 'ZZZZZZ' })).status, 400); ok('wrong code refused');
    const t = []; for (const u of [1, 2, 3, 4]) t[u] = await link(u); ok('code works once, any letter case');
    const bad = await open(t[1].slice(0, -2) + 'xx'); await sleep(50); assert.equal(bad.code, 4003); ok('forged token refused');
    const w = []; for (const u of [1, 2, 3, 4]) w[u] = await open(t[u]);
    const pkt = Buffer.alloc(324, 7);
    const sync = (list, job = 'A') => post('/api/sync', { job, players: list }, KEY).then((r) => r.json());
    const talk = async (u) => { for (const x of w) if (x) x.got = []; w[u].send(pkt); await sleep(80); return w.map((x) => (x ? x.got.length : 0)); };
    let s = await sync([pl(1, 0, 0), pl(2, 10, 0), pl(3, 60, 0)]); await sync([pl(4, 0, 0)], 'B');
    assert.deepEqual(s.linked, [1, 2, 3]); ok('game sees who is connected');
    assert.deepEqual((await talk(1)).slice(1), [0, 1, 0, 0]); ok('near hears, far does not, other server does not');
    const p = w[2].got[0]; assert.equal(p.readDoubleLE(0), 1); assert.ok(p[8] > 100 && p[8] < 255); assert.ok(p.readInt8(9) < -50); assert.equal(p.length, 336); ok('speaker id, volume by distance, sound from the left');
    s = await sync([pl(1, 0, 0), pl(2, 10, 0), pl(3, 60, 0)]); assert.deepEqual(s.talking, [1]); ok('game sees who is talking');
    await sync([pl(1, 0, 0, { r: 8 }), pl(2, 10, 0), pl(3, 60, 0)]); assert.deepEqual((await talk(1)).slice(1), [0, 0, 0, 0]); ok('whisper is short');
    await sync([pl(1, 0, 0, { m: true }), pl(2, 2, 0)]); assert.deepEqual((await talk(1)).slice(1), [0, 0, 0, 0]); ok('muted in the game = silent');
    await sync([pl(1, 0, 0, { c: ['x'] }), pl(2, 500, 0), pl(3, 900, 0, { c: ['x'] })]); assert.deepEqual((await talk(1)).slice(1), [0, 0, 1, 0]); assert.equal(w[3].got[0][10], 1); ok('call / radio works at any distance');
    w[1].send(Buffer.alloc(900)); for (let i = 0; i < 200; i++) w[1].send(pkt); w[3].got = []; await sleep(150); assert.ok(w[3].got.length <= 40); ok('flood is limited');
    const again = await open(t[1]); await sleep(50); assert.equal(w[1].code, 4002); again.close(); ok('second tab replaces the first');
    await sleep(100); s = await sync([pl(1, 0, 0)]); assert.deepEqual(s.linked, []); ok('closed page is noticed');
    let last; for (let i = 0; i < 14; i++) last = (await post('/claim', { code: 'AAAAAA' })).status; assert.equal(last, 429); ok('code guessing is limited');
    console.log(n + ' passed');
  } catch (e) { console.error('FAILED after ' + n, e); process.exitCode = 1; } finally { srv.kill(); process.exit(); }
})();
