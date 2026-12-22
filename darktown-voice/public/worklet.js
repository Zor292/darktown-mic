// Runs on the audio thread, so it keeps working while the game window is in front of the browser.
const RATE = 16000, SAMPLES = 640;
const STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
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
    this.voices = new Map(); this.radioVolume = 1; this.n1 = 0; this.n2 = 0; this.pop = 0;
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
    if (!s) this.voices.set(id, (s = { queue: [], at: 0, playing: false, gain: 0, pan: 0, l: 0, r: 0, lp: 0, hp: 0, lp2: 0, env: 0, open: 0, tail: 0, held: 0, hold: 0, idle: 0 }));
    s.gain = v.getUint8(8) / 255; s.pan = v.getInt8(9) / 100; s.radio = v.getUint8(10) === 1; s.idle = 0;
    s.queue.push(decode(new Uint8Array(buf, 12)));
    while (s.queue.length > 7) s.queue.shift(); // never more than 280 ms behind
    if (s.queue.length >= 3) { if (!s.playing) { s.open = s.radio ? 1 : 0; s.tail = 0; } s.playing = true; } // 120 ms cushion against an uneven network
  }
  // band limited hiss with small crackles, the background of an analogue radio
  hiss() {
    const w = Math.random() * 2 - 1;
    this.n1 += (w - this.n1) * 0.45; this.n2 += (this.n1 - this.n2) * 0.06;
    if (Math.random() < 0.00025) this.pop = (Math.random() * 2 - 1) * 1.6;
    this.pop *= 0.93;
    return this.n1 - this.n2 + this.pop;
  }
  // voice -> radio voice: telephone band (about 400-2800 Hz), coarse samples, overdrive, and static that follows the voice
  radio(s, x) {
    const k = 48000 / sampleRate;
    s.lp += (x - s.lp) * Math.min(0.3 * k, 1); s.lp2 += (s.lp - s.lp2) * Math.min(0.34 * k, 1); s.hp += (s.lp2 - s.hp) * 0.05 * k;
    if (--s.hold <= 0) { s.hold = Math.round(sampleRate / 9000); s.held = Math.round((s.lp2 - s.hp) * 90) / 90; }
    const v = (s.lp2 - s.hp) * 0.55 + s.held * 0.45;
    s.env += (Math.abs(v) - s.env) * 0.001;
    let y = Math.tanh(v * 3.4) * 0.62 + this.hiss() * (0.03 + Math.min(s.env, 0.2) * 0.22);
    if (s.open > 0) { y += this.hiss() * 0.22 * s.open; s.open -= 1 / (sampleRate * 0.07); } // the channel opens
    return y;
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
    if (inputs[0][0]) this.capture(inputs[0][0]);
    const [L, R] = outputs[0];
    const step = RATE / sampleRate;
    for (const [id, s] of this.voices) {
      if (!s.playing) {
        if (s.tail > 0) { // short burst of static when he lets go, like a real radio
          const g = s.gain * this.radioVolume * 0.2;
          for (let k = 0; k < L.length && s.tail > 0; k++, s.tail--) {
            const x = this.hiss() * g * Math.min(1, s.tail / (sampleRate * 0.03));
            L[k] += x; if (R) R[k] += x;
          }
        }
        if (++s.idle > 3000) this.voices.delete(id);
        continue;
      }
      const angle = ((s.pan + 1) * Math.PI) / 4;
      const own = s.radio ? this.radioVolume : this.volume;
      const tl = s.gain * Math.cos(angle) * 1.414 * own, tr = s.gain * Math.sin(angle) * 1.414 * own;
      for (let k = 0; k < L.length; k++) {
        if (!s.queue.length) { s.playing = false; s.at = 0; if (s.radio) s.tail = Math.round(sampleRate * 0.14); break; }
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
