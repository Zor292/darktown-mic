'use strict';
const $ = (id) => document.getElementById(id);
const KEY = 'voiceToken', NAME = 'voiceName', SET = 'voiceSettings';
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private window */ } },
};
let token = store.get(KEY), name = store.get(NAME) || '';
let settings = { gate: 75, volume: 100, device: '' };
try { Object.assign(settings, JSON.parse(store.get(SET) || '{}')); } catch { /* keep defaults */ }
let ctx, node, stream, source, ws, running = false, muted = false, retry = 0, game = null, connected = false, noMic = false;

const show = (id) => { for (const s of ['link', 'back', 'live']) $(s).hidden = s !== id; };
const error = (t) => { $('error').textContent = t || ''; };
const home = () => { document.querySelector('.who').textContent = name; show(token ? 'back' : 'link'); };

function paint() {
  const [text, detail, cls] =
    !connected ? ['جاري الاتصال...', 'لو طوّل، السيرفر يمكن كان نايم ويحتاج دقيقة.', ''] :
    !game || !game.game ? ['متصل، ادخل الماب', 'أول ما تدخل الماب يشتغل الصوت لحاله.', ''] :
    noMic ? ['متصل بدون مايك', 'تسمع اللاعبين بس. عشان تتكلم وصّل مايك واسمح للموقع يستخدمه، ثم حدّث الصفحة.', 'on'] :
    muted ? ['مايكك مكتوم', 'تسمع غيرك، وما أحد يسمعك. تقدر تفتحه من هنا أو من الماب.', 'off'] :
    game.muted ? ['مكتوم من داخل الماب', 'افتح المايك من زر المايك في الماب.', 'off'] :
    ['المايك شغال', game.channels ? 'معك مكالمة أو راديو.' : 'اللي قريب منك في الماب يسمعك.', 'on'];
  $('status').textContent = text; $('detail').textContent = detail; $('dot').className = cls;
  $('mute').hidden = $('device').hidden = noMic;
  $('mute').setAttribute('aria-pressed', muted); $('mute').textContent = muted ? 'فتح المايك' : 'كتم المايك';
}
// slider right = more sensitive
const gateValue = () => 0.0015 * Math.pow(60, 1 - settings.gate / 100);
const meter = (v) => Math.min(1, Math.max(0, (Math.log10(v + 1e-5) + 3.2) / 2.7));
function applySettings() {
  if (node) node.port.postMessage({ gate: gateValue(), volume: settings.volume / 100 });
  $('gateMark').style.insetInlineStart = meter(gateValue()) * 100 + '%';
  store.set(SET, JSON.stringify(settings));
}

async function openMic() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (source) source.disconnect();
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (settings.device) audio.deviceId = { ideal: settings.device };
  stream = await navigator.mediaDevices.getUserMedia({ audio });
  source = ctx.createMediaStreamSource(stream);
  const low = ctx.createBiquadFilter(); low.type = 'lowpass'; low.frequency.value = 7000;
  source.connect(low).connect(node);
  const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const current = stream.getAudioTracks()[0].getSettings().deviceId;
  $('device').replaceChildren(...list.map((d, i) => new Option(d.label || 'مايك ' + (i + 1), d.deviceId, false, d.deviceId === current)));
}

async function start() {
  error('');
  if (!navigator.mediaDevices || !window.AudioWorkletNode) return error('المتصفح ما يدعم المايك. جرّب كروم أو ايدج محدّث، والموقع لازم يكون https.');
  $('start').disabled = true;
  try {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.resume();
    await ctx.audioWorklet.addModule('/worklet.js');
    node = new AudioWorkletNode(ctx, 'voice', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = ({ data }) => {
      if (data.packet) { if (!muted && ws && ws.readyState === 1 && ws.bufferedAmount < 8000) ws.send(data.packet); return; }
      $('level').style.transform = 'scaleX(' + meter(data.level) + ')';
      $('level').className = data.talking && !muted ? 'talk' : '';
    };
    node.connect(ctx.destination);
    try { await openMic(); noMic = false; } catch (e) {
      // linking is required to play, so a player without a microphone still connects and listens
      if (!e || !['NotFoundError', 'NotAllowedError', 'NotReadableError'].includes(e.name)) throw e;
      noMic = true;
    }
  } catch {
    stop();
    return error('ما قدرنا نشغّل الصوت. حدّث المتصفح وجرّب مرة ثانية.');
  } finally { $('start').disabled = false; }
  running = true;
  applySettings(); show('live'); paint(); connect();
}
function connect() {
  if (!running) return;
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.binaryType = 'arraybuffer';
  const mine = ws;
  ws.onopen = () => mine.send(JSON.stringify({ token }));
  ws.onmessage = ({ data }) => {
    if (typeof data !== 'string') return node && node.port.postMessage({ packet: data }, [data]);
    const m = JSON.parse(data);
    if (m.t === 'hello') { connected = true; retry = 0; } else if (m.t === 'state') {
      if (game && game.muted && m.game && !m.muted) muted = false; // opened from the game: open it here too
      game = m;
    }
    paint();
  };
  ws.onclose = (e) => {
    if (mine !== ws) return;
    connected = false; game = null;
    if (!running) return;
    if (e.code === 4003) { stop(); token = null; store.set(KEY, null); home(); return error('انتهى الربط. اكتب كود جديد من الماب.'); }
    if (e.code === 4002) { stop(); return error('فتحت المايك من صفحة ثانية، فوقفت هذي.'); }
    paint();
    setTimeout(connect, Math.min(1000 * 2 ** retry++, 10000));
  };
}
function stop() {
  running = false; connected = false; game = null;
  if (ws) { const w = ws; ws = null; w.close(); }
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (ctx) ctx.close();
  ctx = node = stream = source = null;
  home();
}

$('link').addEventListener('submit', async (e) => {
  e.preventDefault(); error('');
  const button = e.submitter || $('link').querySelector('button');
  button.disabled = true;
  try {
    const r = await fetch('/claim', { method: 'POST', body: JSON.stringify({ code: $('code').value }) });
    const d = await r.json();
    if (!r.ok) return error(r.status === 429 ? 'محاولات كثيرة، انتظر دقيقة.' : 'الكود غلط أو انتهى. خذ كود جديد من الماب.');
    token = d.token; name = d.name; store.set(KEY, token); store.set(NAME, name); $('code').value = '';
    home(); await start();
  } catch { error('ما قدرنا نوصل للسيرفر. تأكد من النت وحاول مرة ثانية.'); } finally { button.disabled = false; }
});
$('start').addEventListener('click', start);
$('stop').addEventListener('click', stop);
$('forget').addEventListener('click', () => { token = null; store.set(KEY, null); home(); });
$('mute').addEventListener('click', () => { muted = !muted; paint(); });
$('device').addEventListener('change', async () => { settings.device = $('device').value; applySettings(); try { await openMic(); noMic = false; paint(); } catch { error('ما قدرنا نفتح هذا المايك.'); } });
for (const k of ['gate', 'volume']) {
  $(k).value = settings[k];
  $(k).addEventListener('input', () => { settings[k] = Number($(k).value); applySettings(); });
}
home();
