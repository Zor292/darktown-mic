// Runs on the audio thread, so it keeps working while the game window is in front of the browser.
const RATE = 16000, SAMPLES = 640;
const STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
// standard audio filters: high pass, low pass, and a boost around one frequency
function filter(type, freq, q, gain = 0) {
  const w = 2 * Math.PI * freq / sampleRate, c = Math.cos(w), al = Math.sin(w) / (2 * q), A = Math.pow(10, gain / 40);
  const [b0, b1, b2, a0, a1, a2] =
    type === 'high' ? [(1 + c) / 2, -1 - c, (1 + c) / 2, 1 + al, -2 * c, 1 - al] :
    type === 'low' ? [(1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al] :
    [1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A];
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
function biquad(f, z, i, x) {
  const y = f[0] * x + z[i];
  z[i] = f[1] * x - f[3] * y + z[i + 1]; z[i + 1] = f[2] * x - f[4] * y;
  return y;
}
const TONE = [filter('high', 390, 0.8), filter('high', 390, 0.8), filter('low', 3200, 0.8), filter('mid', 1700, 0.9, 7), filter('low', 3200, 0.8), filter('high', 300, 0.7)];
const MOVE = [-1,-1,-1,-1,2,4,6,8];

// IMA ADPCM. Every packet carries its own start state, so a lost packet never damages the next one.
function decodeNibble(s, n) {
  const step = STEP[s.i];
  let d = step >> 3;
  if (n & 4) d += step;
  if (n & 2) d += step >> 1;
  if (n & 1) d += step >> 2;
  s.p = Math.max(-32768, Math.min(32767, s.p + (n & 8 ? -d : d)));
  s.i = Math.max(0, Math.min(88, s.i + MOVE[n & 7]));
  return s.p;
}
function encode(pcm, s) {
  const out = new Uint8Array(4 + SAMPLES / 2);
  const v = new DataView(out.buffer);
  v.setInt16(0, s.p, true); out[2] = s.i;
  for (let k = 0; k < SAMPLES; k++) {
    const x = Math.max(-32768, Math.min(32767, Math.round(pcm[k] * 32767)));
    let diff = x - s.p, n = 0, step = STEP[s.i];
    if (diff < 0) { n = 8; diff = -diff; }
    if (diff >= step) { n |= 4; diff -= step; }
    step >>= 1; if (diff >= step) { n |= 2; diff -= step; }
    step >>= 1; if (diff >= step) n |= 1;
    decodeNibble(s, n);
    out[4 + (k >> 1)] |= k & 1 ? n << 4 : n;
  }
  return out;
}
function decode(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const s = { p: v.getInt16(0, true), i: Math.min(88, bytes[2]) };
  const pcm = new Float32Array((bytes.length - 4) * 2);
  for (let k = 0; k < pcm.length; k++) pcm[k] = decodeNibble(s, (bytes[4 + (k >> 1)] >> (k & 1 ? 4 : 0)) & 15) / 32768;
  return pcm;
}

class Voice extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new Float32Array(SAMPLES); this.n = 0; this.t = 0; this.last = 0;
    this.state = { p: 0, i: 0 }; this.hold = 0; this.gate = 0.012; this.volume = 1; this.levelMax = 0; this.tick = 0;
    this.voices = new Map(); this.radioVolume = 1; this.beat = 0;
    this.port.onmessage = ({ data }) => {
      if (data.gate !== undefined) this.gate = data.gate;
      if (data.volume !== undefined) this.volume = data.volume;
      if (data.radio !== undefined) this.radioVolume = data.radio;
      if (data.packet) this.receive(data.packet);
    };
  }
  receive(buf) {
    const v = new DataView(buf);
    const id = v.getFloat64(0, true);
    let s = this.voices.get(id);
    if (!s) this.voices.set(id, (s = { queue: [], at: 0, playing: false, gain: 0, pan: 0, l: 0, r: 0, env: 0, z: null, idle: 0 }));
    s.gain = v.getUint8(8) / 255; s.pan = v.getInt8(9) / 100; s.radio = v.getUint8(10) === 1; s.idle = 0;
    s.queue.push(decode(new Uint8Array(buf, 12)));
    while (s.queue.length > 7) s.queue.shift(); // never more than 280 ms behind
    if (s.queue.length >= 3) s.playing = true; // 120 ms cushion against an uneven network
  }
  // The person's own voice, as it comes out of a radio speaker. Nothing is added next to it: no hiss, no clicks.
  // Narrow band (about 390-3200 Hz) with a push in the middle, even loudness, and a little speaker grit on the voice itself.
  radio(s, x) {
    const z = s.z || (s.z = new Float64Array(TONE.length * 2));
    let v = x;
    for (let i = 0; i < 4; i++) v = biquad(TONE[i], z, i * 2, v);
    const level = Math.abs(v);
    s.env += (level - s.env) * (level > s.env ? 0.01 : 0.0004);
    v *= Math.min(2, Math.sqrt(0.16 / Math.max(s.env, 0.02))); // quiet and loud speech come out nearly the same, like a radio
    v = Math.tanh(v * 3 + 0.25) - 0.2449;                       // grit: follows the voice, silent when he is silent
    return biquad(TONE[5], z, 10, biquad(TONE[4], z, 8, v)) * 0.42;
  }
  capture(input) {
    const step = RATE / sampleRate;
    for (let k = 0; k < input.length; k++) {
      const x = input[k];
      this.t += step;
      if (this.t >= 1) {
        this.t -= 1;
        const f = 1 - this.t / step;
        this.pcm[this.n++] = this.last + (x - this.last) * f;
        if (this.n === SAMPLES) this.flush();
      }
      this.last = x;
    }
  }
  flush() {
    this.n = 0;
    let sum = 0;
    for (const x of this.pcm) sum += x * x;
    const rms = Math.sqrt(sum / SAMPLES);
    this.levelMax = Math.max(this.levelMax, rms);
    if (rms > this.gate) this.hold = 10; // keep sending 400 ms after the last word
    const talking = this.hold > 0;
    if (talking) {
      this.hold--;
      const packet = encode(this.pcm, this.state);
      this.port.postMessage({ packet: packet.buffer }, [packet.buffer]);
    }
    if (++this.tick % 3 === 0) { this.port.postMessage({ level: this.levelMax, talking }); this.levelMax = 0; }
  }
  process(inputs, outputs) {
    // a clock for the page: normal timers are slowed down while the game is in front, the audio thread is not
    if (++this.beat >= 375) { this.beat = 0; this.port.postMessage({ beat: true }); }
    if (inputs[0][0]) this.capture(inputs[0][0]);
    const [L, R] = outputs[0];
    const step = RATE / sampleRate;
    for (const [id, s] of this.voices) {
      if (!s.playing) {
        if (++s.idle > 3000) this.voices.delete(id);
        continue;
      }
      const angle = ((s.pan + 1) * Math.PI) / 4;
      const own = s.radio ? this.radioVolume : this.volume;
      const tl = s.gain * Math.cos(angle) * 1.414 * own, tr = s.gain * Math.sin(angle) * 1.414 * own;
      for (let k = 0; k < L.length; k++) {
        if (!s.queue.length) { s.playing = false; s.at = 0; break; }
        const q = s.queue[0], i = Math.floor(s.at), f = s.at - i;
        const a = q[i], b = i + 1 < q.length ? q[i + 1] : (s.queue[1] ? s.queue[1][0] : a);
        let x = a + (b - a) * f;
        if (s.radio) x = this.radio(s, x);
        s.l += (tl - s.l) * 0.002; s.r += (tr - s.r) * 0.002;
        L[k] += x * s.l; if (R) R[k] += x * s.r;
        s.at += step;
        if (s.at >= q.length) { s.at -= q.length; s.queue.shift(); }
      }
    }
    for (const ch of outputs[0]) for (let k = 0; k < ch.length; k++) ch[k] = Math.tanh(ch[k]);
    return true;
  }
}
registerProcessor('voice', Voice);
