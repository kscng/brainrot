// TinyASR in a worker. Live text comes from a streaming session; the text that is kept comes from one full pass over
// the finished recording. Loading and threads follow TinyASR's own web demo (Apache-2.0, see vendor/).
const MODELS = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/';
const CACHE = 'voicekb-models-1';
const SPIN = 2000; // checks before sleeping: the next step usually comes within microseconds
const BEAM = 4;
let x, MEM, ctl, runTask, helpers = 0;
let vad, model = 0, loaded = null, session = 0;

const mem = () => new Uint8Array(MEM.buffer);
const now = () => performance.now() / 1000;
function str(p) { if (!p) return ''; const m = mem(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.slice(p, e)); }
function put(b) { const p = x.tinyasr_alloc(b.length); if (!p) throw new Error('Out of memory'); mem().set(b, p); return [p, b.length]; }
const cstr = s => put(new TextEncoder().encode(s + '\0'));
const free = ([p, n]) => x.tinyasr_dealloc(p, n);
function withPcm(a, f) {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
}

function parallel_for(n, task, ctx) {
  ctl[1] = n; ctl[4] = task; ctl[5] = ctx; Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);
  Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);
  for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
  for (let k = 0, done; (done = Atomics.load(ctl, 3)) < helpers; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1);
}

async function wasm(name) {
  for (const f of [name + '-relaxed.wasm', name + '.wasm']) {
    const r = await fetch('vendor/' + f);
    if (!r.ok) continue;
    const b = await r.arrayBuffer();
    if (WebAssembly.validate(b)) return WebAssembly.compile(b);
  }
  throw new Error('This browser cannot run the speech engine');
}

async function startThreaded(threads) {
  const mod = await wasm('tinyasr-mt');
  MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
  ctl = new Int32Array(new SharedArrayBuffer(64)); // step, count, next task, helpers done, task, ctx
  const ex = (await WebAssembly.instantiate(mod, { env: { memory: MEM, now, parallel_for } })).exports;
  runTask = ex.tinyasr_web_task;
  const STACK = 1 << 20, ws = [];
  try {
    await Promise.all(Array.from({ length: threads - 1 }, () => new Promise((ok, no) => {
      const w = new Worker('helper.js');
      ws.push(w);
      setTimeout(() => no(new Error('helper timed out')), 10000);
      w.onmessage = ok; w.onerror = no;
      w.postMessage({ mod, memory: MEM, ctl, top: ex.tinyasr_alloc(STACK) + STACK, tls: ex.tinyasr_alloc(ex.__tls_size.value), spin: SPIN });
    })));
  } catch (e) { ws.forEach(w => w.terminate()); throw e; }
  helpers = ws.length;
  return ex;
}

async function init() {
  const threads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  if (threads > 1) {
    try { x = await startThreaded(threads); } catch (e) { console.warn('Using one thread:', e); helpers = 0; }
  }
  if (!x) { x = (await WebAssembly.instantiate(await wasm('tinyasr'), { env: { now } })).exports; MEM = x.memory; }
  vad = await download('silero_vad.onnx.gz');
}

// Downloads once, then works offline. Storage can be refused (private browsing): the model is then used unsaved.
async function download(name, progress) {
  const url = MODELS + name, cache = await caches.open(CACHE).catch(() => null);
  let gz = await cache?.match(url).then(r => r?.blob()).catch(() => null);
  if (!gz) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Download failed (${r.status})`);
    const total = +r.headers.get('content-length') || 0, parts = [], rd = r.body.getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(value); got += value.length;
      progress?.(got, total);
    }
    if (total && got < total) throw new Error('Download was cut off');
    gz = new Blob(parts);
    await cache?.put(url, new Response(gz)).catch(() => {});
  }
  return new Uint8Array(await new Response(gz.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

function dropSession() { if (session) { x.tinyasr_session_free(session); session = 0; } }

// One model at a time: each takes about 100 MB, and phones close tabs that use too much.
async function load(file) {
  if (loaded === file) return;
  const bytes = await download(file + '.tzf.gz', (got, total) => postMessage({ type: 'progress', file, got, total }));
  dropSession();
  if (model) { x.tinyasr_free(model); model = 0; loaded = null; }
  const a = put(bytes), v = put(vad), err = put(new Uint8Array(512));
  model = x.tinyasr_load(a[0], a[1], v[0], v[1], err[0], err[1]);
  const why = str(err[0]);
  free(a); free(v); free(err);
  if (!model) throw new Error(why || 'Could not load the model');
  if (helpers) x.tinyasr_set_parallel_for(model, x.tinyasr_web_parallel_for(), 0, helpers + 1);
  loaded = file;
}

function create(make, lang) {
  const l = cstr(lang), err = put(new Uint8Array(512));
  const p = make(l[0], err[0], err[1]), why = str(err[0]);
  free(l); free(err);
  if (!p) throw new Error(why || 'Could not start recognition');
  return p;
}

function live({ start, lang, pcm }) {
  if (start) {
    dropSession();
    session = create((l, e, n) => x.tinyasr_session_new(model, l, x.tinyasr_clock(), 1, 0, e, n), lang);
  }
  return JSON.parse(str(withPcm(pcm, p => x.tinyasr_session_push(session, p, pcm.length))) || '[]');
}

function recognize(lang, pcm, names) {
  const f = create((l, e, n) => x.tinyasr_file_new(model, l, BEAM, e, n), lang), words = [];
  if (names) { const c = cstr(names); x.tinyasr_file_set_context(f, c[0], 0, 0, 0); free(c); }
  const drain = () => { for (let r; (r = x.tinyasr_file_next(f));) words.push(...JSON.parse(str(r))); };
  withPcm(pcm, p => x.tinyasr_file_push(f, p, pcm.length));
  drain();
  x.tinyasr_file_finish(f);
  drain();
  x.tinyasr_file_free(f);
  return words;
}

// The library stays silent when unsure, and a word said by itself is often too little to go on. Blank short clips get
// two more tries: trimmed, then said three times over, which only counts when all three agree.
function final({ lang, pcm, names }) {
  dropSession();
  const words = recognize(lang, pcm, names);
  if (words.length || pcm.length > 2.5 * 16000) return words;
  const { part, peak } = speech(pcm), whole = { start: 0.2, end: pcm.length / 16000 };
  if (!part.length) return [];
  const PAD = 1600, once = new Float32Array(part.length + 2 * PAD);
  once.set(part, PAD);
  let again = recognize(lang, once, names);
  if (!again.length) {
    const n = part.length, thrice = new Float32Array(3 * n + 5 * PAD * 2), loud = part.map(v => v * 0.25 / peak);
    for (let k = 0; k < 3; k++) thrice.set(loud, 5 * PAD + k * n);
    const got = recognize(lang, thrice, names), k = got.length / 3;
    const key = ws => ws.map(w => w.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')).join(' ');
    if (k >= 1 && k % 1 === 0 && key(got.slice(0, k)) === key(got.slice(k, 2 * k)) && key(got.slice(0, k)) === key(got.slice(2 * k))) again = got.slice(0, k);
  }
  return again.map(w => ({ ...w, ...whole })); // these times belong to the made-up clips
}
function speech(pcm) {
  const F = 320, GAP = 13, level = []; // 20 ms frames; about 0.25 s is kept each side, as words need the pause around them
  let peak = 0;
  for (let i = 0; i + F <= pcm.length; i += F) {
    let sum = 0;
    for (let j = i; j < i + F; j++) { sum += pcm[j] * pcm[j]; peak = Math.max(peak, Math.abs(pcm[j])); }
    level.push(Math.sqrt(sum / F));
  }
  const floor = Math.max(...level) * 0.08, on = level.map(v => v > floor);
  return peak < 0.003 ? { part: pcm.subarray(0, 0), peak } : { part: pcm.slice(Math.max(0, on.indexOf(true) - GAP) * F, (on.lastIndexOf(true) + 1 + GAP) * F), peak };
}

const calls = {
  init: async () => { await init(); return { threads: helpers + 1 }; },
  load: m => load(m.file),
  live, final,
};
// Calls run strictly one after another: a load awaits, and must not overlap a recognition.
let queue = Promise.resolve();
onmessage = ({ data: m }) => {
  queue = queue.then(async () => {
    const t = performance.now();
    try {
      const result = await calls[m.call](m);
      postMessage({ id: m.id, result, ms: performance.now() - t });
    } catch (e) { postMessage({ id: m.id, error: String(e?.message ?? e) }); }
  });
};
