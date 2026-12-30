// The microphone as 16 kHz mono chunks. It is kept open for a short while between presses, because opening it takes
// long enough to lose the first word, then closed so the phone's recording light goes off.
const IDLE = 15000;
const worklet = `class P extends AudioWorkletProcessor {
  constructor() { super(); this.r = sampleRate / 16000; this.t = 0; this.p = 0; this.q = 0; this.o = []; }
  process(i) {
    const c = i[0][0]; if (!c) return true;
    const r = this.r, n = c.length, x = new Float32Array(n);
    for (let j = 0; j < n; j++) { const a = j ? c[j - 1] : this.p, b = c[j], d = j + 1 < n ? c[j + 1] : b; x[j] = r >= 2 ? (a + b + d) / 3 : b; }
    let t = this.t;
    while (t < n - 1) { const k = Math.floor(t), a = k < 0 ? this.q : x[k]; this.o.push(a + (x[k + 1] - a) * (t - k)); t += r; }
    this.t = t - n; this.p = c[n - 1]; this.q = x[n - 1];
    if (this.o.length >= 640) { const o = Float32Array.from(this.o); this.o = []; this.port.postMessage(o, [o.buffer]); }
    return true;
  }
}
registerProcessor('p', P);`;

let ctx, ready, stream, node, source, opening, timer, sink = null;

// Must first be called from a tap: phones only allow sound to start from one.
export function audioContext() {
  if (!ctx) {
    ctx = new AudioContext();
    const u = URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }));
    ready = ctx.audioWorklet.addModule(u);
  }
  if (ctx.state !== 'running') ctx.resume();
  return ctx;
}

function openMic() {
  clearTimeout(timer);
  if (stream?.active && stream.getAudioTracks()[0].readyState === 'live') return Promise.resolve();
  return opening ??= (async () => {
    audioContext();
    if (!navigator.mediaDevices) throw new Error('The microphone needs a secure (https) page');
    const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    await ready;
    if (ctx.state !== 'running') await ctx.resume();
    stream = s;
    source = ctx.createMediaStreamSource(s);
    node = new AudioWorkletNode(ctx, 'p');
    node.port.onmessage = e => sink?.(e.data);
    source.connect(node);
  })().finally(() => { opening = null; });
}

export function closeMic() {
  clearTimeout(timer);
  sink = null;
  stream?.getTracks().forEach(t => t.stop());
  source?.disconnect();
  stream = null;
}
export const rest = () => { clearTimeout(timer); sink = null; timer = setTimeout(closeMic, IDLE); };
export async function listen(onChunk) { await openMic(); clearTimeout(timer); sink = onChunk; }

let playing;
export function play(pcm, from, to) {
  playing?.stop();
  const c = audioContext(), b = c.createBuffer(1, pcm.length, 16000);
  b.copyToChannel(pcm, 0);
  playing = c.createBufferSource();
  playing.buffer = b; playing.connect(c.destination);
  playing.start(0, from, to - from);
}
