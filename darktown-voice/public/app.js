'use strict';
const $ = (id) => document.getElementById(id);
const ON = 'voiceOn', KEY = 'voiceToken', NAME = 'voiceName', SET = 'voiceSettings';
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private window */ } },
};
let token = store.get(KEY), name = store.get(NAME) || '';
let settings = { gate: 75, volume: 100, radio: 100, device: '' };
try { Object.assign(settings, JSON.parse(store.get(SET) || '{}')); } catch { /* keep defaults */ }
let ctx, node, stream, source, ws, running = false, muted = false, retry = 0, game = null, connected = false, noMic = false;
let out, sink, starting = false, nextTry = 0, lastSeen = 0, lastPing = 0, openedAt = 0, micBusy = false, micTry = 0;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const asleep = () => !!ctx && ctx.state !== 'running'; // the phone paused our sound

const show = (id) => { for (const s of ['link', 'back', 'live']) $(s).hidden = s !== id; };
const error = (t) => { $('error').textContent = t || ''; };
const home = () => { document.querySelector('.who').textContent = name; show(token ? 'back' : 'link'); };

const freqText = (f) => String(Number(f) / 100);
function paint() {
  const [text, detail, cls] =
    asleep() ? ['الصوت متوقف', 'اضغط أي مكان في الصفحة ويرجع.', 'off'] :
    !connected ? ['جاري الاتصال...', 'لو طوّل، السيرفر يمكن كان نايم ويحتاج دقيقة.', ''] :
    !game || !game.game ? ['متصل، ادخل الماب', 'أول ما تدخل الماب يشتغل الصوت لحاله.', ''] :
    noMic ? ['المايك مو شغال', 'الماب ما يفتح بدون مايك. وصّل مايك واسمح للموقع يستخدمه، ثم اضغط حاول مرة ثانية.', 'off'] :
    game.tx && !muted ? ['تتكلم في الراديو', 'موجة ' + freqText(game.freq) + '. كل اللي على الموجة يسمعونك.', 'on'] :
    muted ? ['مايكك مكتوم', 'تسمع غيرك، وما أحد يسمعك. تقدر تفتحه من هنا أو من الماب.', 'off'] :
    game.muted ? ['مكتوم من داخل الماب', 'افتح المايك من زر المايك في الماب.', 'off'] :
    ['المايك شغال', game.freq ? 'اللي قريب منك يسمعك، وراديوك على موجة ' + freqText(game.freq) + '.' : game.channels ? 'معك مكالمة.' : 'اللي قريب منك في الماب يسمعك.', 'on'];
  $('status').textContent = text; $('detail').textContent = detail; $('dot').className = cls;
  $('mute').hidden = noMic; $('again').hidden = !noMic;
  $('mute').setAttribute('aria-pressed', muted); $('mute').textContent = muted ? 'فتح المايك' : 'كتم المايك';
}
// slider right = more sensitive
const gateValue = () => 0.0015 * Math.pow(60, 1 - settings.gate / 100);
const meter = (v) => Math.min(1, Math.max(0, (Math.log10(v + 1e-5) + 3.2) / 2.7));
function applySettings() {
  if (node) node.port.postMessage({ gate: gateValue(), volume: settings.volume / 100, radio: settings.radio / 100 });
  $('gateMark').style.insetInlineStart = meter(gateValue()) * 100 + '%';
  store.set(SET, JSON.stringify(settings));
}

function setMic(ok) {
  noMic = !ok;
  if (ws && ws.readyState === 1 && connected) ws.send(JSON.stringify({ mic: ok }));
  paint();
}
async function openMic() {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (settings.device) audio.deviceId = { ideal: settings.device };
  if (stream) for (const t of stream.getTracks()) { t.onended = null; t.stop(); }
  const mine = await navigator.mediaDevices.getUserMedia({ audio });
  if (!ctx || !node) { mine.getTracks().forEach((t) => t.stop()); return; }
  if (source) source.disconnect();
  stream = mine;
  source = ctx.createMediaStreamSource(stream);
  const low = ctx.createBiquadFilter(); low.type = 'lowpass'; low.frequency.value = 7000;
  source.connect(low).connect(node);
  const track = stream.getAudioTracks()[0];
  // unplugged, or the phone gave the microphone to another app: take it back quietly
  track.onended = () => { if (mine === stream) recoverMic(); };
  track.onunmute = wake;
  const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const current = track.getSettings().deviceId;
  $('device').replaceChildren(...list.map((d, i) => new Option(d.label || 'مايك ' + (i + 1), d.deviceId, false, d.deviceId === current)));
}
const micLost = () => { const t = stream && stream.getAudioTracks()[0]; return !t || t.readyState === 'ended' || (t.muted && !document.hidden); };
async function recoverMic() {
  if (!running || micBusy || Date.now() < micTry) return;
  micBusy = true; micTry = Date.now() + 4000;
  try { await openMic(); if (running) setMic(true); } catch {
    // phones refuse a microphone request from the background: only a failure in front of the player counts
    if (running && !document.hidden) setMic(false);
  } finally { micBusy = false; }
}

// Everything that has to begin inside the tap itself (iPhone ignores it later).
function prepare() {
  if (ctx) return;
  // tells the phone this is a call, so it keeps running behind the game
  try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch { /* not supported */ }
  ctx = new AudioContext({ latencyHint: 'interactive' });
  ctx.onstatechange = () => { if (running) paint(); };
  sink = ctx.createMediaStreamDestination();
  out = new Audio(); out.srcObject = sink.stream; out.setAttribute('playsinline', '');
  ctx.resume().catch(() => {}); out.play().catch(() => {});
}
function callControls(on) {
  const m = navigator.mediaSession;
  if (!m) return;
  try {
    m.metadata = on && window.MediaMetadata ? new MediaMetadata({ title: 'مايك دارك تاون', artist: 'مكالمة شغالة' }) : null;
    m.playbackState = on ? 'playing' : 'none';
  } catch { /* not supported */ }
  // a headset button or another app must not end the call
  for (const a of ['play', 'pause']) try { m.setActionHandler(a, on ? wake : null); } catch { /* not supported */ }
}
async function start(auto) {
  if (starting || running) return;
  error('');
  if (!navigator.mediaDevices || !window.AudioWorkletNode) return error('المتصفح ما يدعم المايك. جرّب كروم أو ايدج محدّث، والموقع لازم يكون https.');
  starting = true; $('start').disabled = true;
  try {
    prepare();
    await ctx.audioWorklet.addModule('/worklet.js');
    node = new AudioWorkletNode(ctx, 'voice', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = ({ data }) => {
      if (data.beat) return pulse();
      if (data.packet) { if (!muted && ws && ws.readyState === 1 && ws.bufferedAmount < 8000) ws.send(data.packet); return; }
      $('level').style.transform = 'scaleX(' + meter(data.level) + ')';
      $('level').className = data.talking && !muted ? 'talk' : '';
    };
    try { await openMic(); noMic = false; } catch (e) {
      // still connects, so the game can tell the player that the microphone is what is missing
      if (!e || !['NotFoundError', 'NotAllowedError', 'NotReadableError'].includes(e.name)) throw e;
      noMic = true;
    }
    await Promise.race([ctx.resume().catch(() => {}), sleep(1500)]); // never wait forever: iPhone may not answer
    // an <audio> element keeps playing behind the game; plain web audio is the fallback
    const playing = await Promise.race([out.play().then(() => true, () => false), sleep(1500)]);
    node.connect(playing ? sink : ctx.destination);
    if (!playing) out = null;
    if (auto && asleep()) return stop(true);
  } catch {
    stop(true);
    return auto ? undefined : error('ما قدرنا نشغّل الصوت. حدّث المتصفح وجرّب مرة ثانية.');
  } finally { starting = false; $('start').disabled = false; }
  running = true; store.set(ON, '1');
  callControls(true); applySettings(); show('live'); paint(); connect();
}
function connect() {
  if (!running) return;
  if (ws) { const w = ws; ws = null; w.onclose = null; w.close(); }
  connected = false; openedAt = Date.now(); nextTry = Infinity;
  const mine = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  mine.binaryType = 'arraybuffer';
  mine.onopen = () => mine.send(JSON.stringify({ token }));
  mine.onmessage = ({ data }) => {
    if (mine !== ws) return;
    lastSeen = Date.now();
    if (typeof data !== 'string') return node && node.port.postMessage({ packet: data }, [data]);
    const m = JSON.parse(data);
    if (m.t === 'pong') return;
    if (m.t === 'hello') { connected = true; retry = 0; mine.send(JSON.stringify({ mic: !noMic })); } else if (m.t === 'state') {
      if (game && game.muted && m.game && !m.muted) muted = false; // opened from the game: open it here too
      game = m;
    }
    paint();
  };
  mine.onclose = (e) => {
    if (mine !== ws) return;
    ws = null; connected = false; game = null;
    if (!running) return;
    if (e.code === 4003) { stop(); token = null; store.set(KEY, null); home(); return error('انتهى الربط. اكتب كود جديد من الماب.'); }
    if (e.code === 4002) { stop(); return error('فتحت المايك من صفحة ثانية، فوقفت هذي.'); }
    paint();
    nextTry = Date.now() + Math.min(500 * 2 ** retry++, 5000) * (0.7 + Math.random() * 0.6);
  };
}
// Runs about once a second, also behind the game: brings back whatever the phone has cut.
function pulse() {
  if (!running) return;
  const now = Date.now();
  if (asleep()) ctx.resume().catch(() => {});
  if (out && out.paused) out.play().catch(() => {});
  if (micLost() && !noMic) recoverMic();
  if (!ws) { if (now >= nextTry) connect(); return; }
  if (!connected) { if (now - openedAt > 15000) connect(); return; }
  if (now - lastPing > 8000) { lastPing = now; if (ws.readyState === 1) ws.send('{"ping":1}'); }
  if (now - lastSeen > 25000) connect(); // changed from wifi to mobile data: the old connection is dead but looks open
}
function wake() {
  if (!running) return;
  retry = 0; micTry = 0; if (!ws) nextTry = 0;
  if (connected && Date.now() - lastSeen > 12000) connect(); // slept: do not wait to find out
  if (noMic && !document.hidden) recoverMic();
  pulse(); paint();
}
// failed = the start did not work; otherwise the player (or another tab) ended it
function stop(failed) {
  running = false; connected = false; game = null;
  if (failed !== true) store.set(ON, null);
  if (ws) { const w = ws; ws = null; if (w.readyState === 1) w.send('{"bye":1}'); w.close(); }
  if (stream) stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  if (out) { out.pause(); out.srcObject = null; }
  if (ctx) { ctx.onstatechange = null; ctx.close(); }
  ctx = node = stream = source = out = sink = null;
  callControls(false);
  home();
}

$('link').addEventListener('submit', async (e) => {
  e.preventDefault(); error('');
  const button = e.submitter || $('link').querySelector('button');
  button.disabled = true;
  if (window.AudioWorkletNode && navigator.mediaDevices) prepare(); // before the request, while this is still the player's tap
  try {
    const r = await fetch('/claim', { method: 'POST', body: JSON.stringify({ code: $('code').value }) });
    const d = await r.json();
    if (!r.ok) return error(r.status === 429 ? 'محاولات كثيرة، انتظر دقيقة.' : 'الكود غلط أو انتهى. خذ كود جديد من الماب.');
    token = d.token; name = d.name; store.set(KEY, token); store.set(NAME, name); $('code').value = '';
    home(); await start();
  } catch { error('ما قدرنا نوصل للسيرفر. تأكد من النت وحاول مرة ثانية.'); } finally { button.disabled = false; }
});
$('start').addEventListener('click', () => start());
$('stop').addEventListener('click', () => stop());
$('forget').addEventListener('click', () => { token = null; store.set(KEY, null); home(); });
$('mute').addEventListener('click', () => { muted = !muted; paint(); });
$('device').addEventListener('change', async () => { settings.device = $('device').value; applySettings(); try { await openMic(); error(''); setMic(true); } catch { error('ما قدرنا نفتح هذا المايك.'); } });
$('again').addEventListener('click', async () => { try { await openMic(); error(''); setMic(true); } catch { error('المتصفح ما سمح بالمايك. اضغط على القفل جنب الرابط واسمح للمايك.'); } });
for (const k of ['gate', 'volume', 'radio']) {
  $(k).value = settings[k];
  $(k).addEventListener('input', () => { settings[k] = Number($(k).value); applySettings(); });
}
home();
for (const e of ['visibilitychange', 'pointerdown', 'resume']) document.addEventListener(e, wake);
for (const e of ['online', 'focus', 'pageshow']) window.addEventListener(e, wake);
setInterval(pulse, 1000);
// the phone closed the page in the background and opened it again: carry on without a tap when the browser allows it
if (token && store.get(ON)) start(true);
