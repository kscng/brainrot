import { LANGS, tokenize, textOf, clean, applyCommand, append, replaceRange, removeRange, typed } from './text.js';
import { audioContext, listen, rest, closeMic, play } from './mic.js';

const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('voicekb.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('voicekb.' + k, JSON.stringify(v)); } catch { /* private browsing */ } },
};
const RATE = 16000, TAP = 350, TAIL = 200, LIVE = 5120, LONGEST = 120 * RATE;

let lang = LANGS[store.get('lang')] ? store.get('lang') : 'en';
let tokens = [], history = [], sel = null; // sel: the chosen words, { from, to }
let rec = null;        // the recording in progress
let working = false;   // a model is loading or a recording is being finished
let names = store.get('names', []), log = store.get('log', []), entry = null;

// ---- engine ----
const engine = new Worker('engine.js'), waiting = new Map();
let calls = 0, inited = null;
engine.onmessage = ({ data: m }) => {
  if (m.type === 'progress') {
    const mb = n => (n / 1e6).toFixed(0);
    return status(`Downloading ${LANGS[lang].name}: ${mb(m.got)} of ${m.total ? mb(m.total) : LANGS[lang].mb} MB`);
  }
  const w = waiting.get(m.id);
  waiting.delete(m.id);
  if (m.error) w.no(new Error(m.error)); else w.ok(m);
};
engine.onerror = e => { waiting.forEach(w => w.no(new Error(e.message || 'The speech engine stopped'))); waiting.clear(); };
const ask = (call, data = {}) => new Promise((ok, no) => {
  const id = ++calls;
  waiting.set(id, { ok, no });
  engine.postMessage({ id, call, ...data });
});

async function useLang(l) {
  const before = lang;
  lang = l; working = true; render();
  status(`Loading ${LANGS[l].name}…`);
  try {
    await (inited ??= ask('init'));
    await ask('load', { file: LANGS[l].file });
    store.set('lang', l);
    status();
    return true;
  } catch (e) {
    inited = null; lang = before;
    status(`Couldn't load ${LANGS[l].name}: ${e.message}. Check your connection and try again.`, true);
    return false;
  } finally { working = false; render(); }
}

// ---- recording ----
const join = chunks => {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
};

async function press() {
  if (rec || working) return;
  audioContext();
  const r = rec = { chunks: [], fresh: [], n: 0, done: [], open: [], sel, lang, first: true, busy: false, held: true, live: false, at: performance.now() };
  render();
  try {
    await listen(c => hear(r, c));
  } catch (e) {
    if (rec === r) rec = null;
    render();
    return status(e.name === 'NotAllowedError' ? 'Microphone is blocked. Allow it for this site in your browser settings.' : `Microphone problem: ${e.message}`, true);
  }
  if (rec !== r) return rest();
  if (!r.held && !r.locked) { rec = null; rest(); render(); return status('Microphone ready. Hold the button and speak.'); }
  r.live = true;
  render();
}

function hear(r, chunk) {
  r.chunks.push(chunk); r.fresh.push(chunk); r.n += chunk.length;
  let sum = 0;
  for (const v of chunk) sum += v * v;
  $('mic').style.setProperty('--level', Math.min(1, Math.sqrt(sum / chunk.length) * 8).toFixed(2));
  preview(r);
  if (r.n > LONGEST) finish();
}

// Live text. The next piece waits for the last one, so on a slow phone the preview gets coarser, never further behind.
async function preview(r) {
  if (r.busy || r.over || r.fresh.reduce((n, c) => n + c.length, 0) < LIVE) return;
  const pcm = join(r.fresh), start = r.first;
  r.fresh = []; r.first = false; r.busy = true;
  try {
    const { result } = await ask('live', { start, lang: r.lang, pcm });
    for (const e of result) {
      if (e.type === 'commit') { r.done.push(...e.words); r.open = []; }
      else if (e.type === 'partial') r.open = [...e.open, ...e.tail];
    }
    if (rec === r) render();
  } catch (e) { console.warn('Live text:', e); }
  r.busy = false;
}

function release() {
  const r = rec;
  if (!r || !r.held) return;
  r.held = false;
  if (performance.now() - r.at < TAP) { r.locked = true; return render(); } // a tap keeps listening until the next tap
  if (r.live) finish(); // else the permission prompt is still up: press() ends it
}

async function finish() {
  const r = rec;
  if (!r || r.over) return;
  r.over = true; working = true;
  render();
  await new Promise(ok => setTimeout(ok, TAIL)); // people let go on the last syllable
  rest();
  const pcm = join(r.chunks);
  let note = '', bad = false;
  try {
    if (pcm.length < RATE * 0.35) throw new Error('Too short. Hold the button while you speak.');
    const { result, ms } = await ask('final', { lang: r.lang, pcm, names: names.join(', ') });
    const raw = tokenize(result, r.lang, pcm);
    const said = store.get('clean', true) ? clean(raw, r.lang) : raw;
    if (!said.length) throw new Error(r.sel ? "Didn't catch that. Say it with the word next to it, or type it." : "Didn't catch any words. Try again a little closer.");
    record(r, textOf(raw), pcm.length / RATE, ms);
    if (r.sel) {
      fix(replaceRange(tokens, r.sel.from, r.sel.to, said, r.lang), r.sel, 'voice', said.length);
      note = `Changed to “${textOf(said).replace(/[.。]+$/, '')}”`;
    } else {
      const out = applyCommand(tokens, said, r.lang);
      change(out.tokens);
      if (out.command) note = 'Took out the last sentence. Undo brings it back.';
    }
  } catch (e) { note = e.message; bad = true; }
  rec = null; working = false;
  render();
  $('tiles').scrollTop = r.sel ? $('tiles').scrollTop : $('tiles').scrollHeight;
  status(note, bad);
}

// ---- editing ----
function change(next) { history.push(tokens); tokens = next; sel = null; }
function fix(next, s, how) {
  const from = textOf(tokens.slice(s.from, s.to + 1));
  const to = textOf(next.slice(s.from, next.length - (tokens.length - 1 - s.to)));
  current().fixes.push({ how, from, to });
  change(next);
}
const choose = (a, b = a) => { sel = { from: Math.min(a, b), to: Math.max(a, b) }; render(); status(); };

function openTyping() {
  $('typeRow').hidden = false;
  $('typeIn').value = sel ? textOf(tokens.slice(sel.from, sel.to + 1)).replace(/[.,!?。，！？]+$/, '') : '';
  $('typeIn').lang = lang === 'yue' ? 'zh-HK' : lang;
  $('typeIn').focus(); $('typeIn').select();
}
$('typeRow').onsubmit = e => {
  e.preventDefault();
  const said = typed($('typeIn').value, lang), text = $('typeIn').value.trim();
  $('typeRow').hidden = true; $('typeIn').blur();
  if (said.length && sel) {
    fix(replaceRange(tokens, sel.from, sel.to, said, lang, true), sel, 'typing');
    if (text.length > 1 && !names.includes(text)) { names = [text, ...names].slice(0, 40); store.set('names', names); }
  } else if (said.length) change(append(tokens, said, lang));
  render();
};

$('hear').onclick = () => {
  const part = tokens.slice(sel.from, sel.to + 1), clip = part[0].clip, same = part.filter(t => t.clip === clip);
  if (clip) play(clip, Math.max(0, part[0].start - 0.05), Math.min(clip.length / RATE, same.at(-1).end + 0.1));
};
$('typeFix').onclick = openTyping;
$('type').onclick = openTyping;
$('del').onclick = () => { fix(removeRange(tokens, sel.from, sel.to), sel, 'delete'); render(); status(); };
$('cancel').onclick = () => { sel = null; $('typeRow').hidden = true; render(); status(); };
$('undo').onclick = () => { tokens = history.pop(); sel = null; if (entry) entry.undos++; render(); status(); };
$('back').onclick = () => {
  const s = sel ?? { from: tokens.length - 1, to: tokens.length - 1 };
  fix(sel ? removeRange(tokens, s.from, s.to) : tokens.slice(0, -1), s, 'delete');
  render();
};
$('send').onclick = () => {
  const p = document.createElement('p');
  p.className = 'msg out'; p.textContent = textOf(tokens);
  $('chat').append(p); $('chat').scrollTop = $('chat').scrollHeight;
  if (entry) { entry.sent = p.textContent; log.push(entry); log = log.slice(-100); store.set('log', log); entry = null; }
  tokens = []; history = []; sel = null;
  render(); status();
};

// Tap a word, or slide across several. A vertical slide scrolls instead (the browser then cancels the pointer).
const tileAt = e => { const b = document.elementFromPoint(e.clientX, e.clientY)?.closest('#tiles > button'); return b ? +b.dataset.i : -1; };
let drag = null;
$('tiles').addEventListener('pointerdown', e => {
  const i = tileAt(e);
  if (i < 0 || rec || working || e.button) return;
  drag = { i, last: i, moved: false };
});
$('tiles').addEventListener('pointermove', e => {
  if (!drag) return;
  const i = tileAt(e);
  if (i >= 0 && i !== drag.last) { drag.moved = true; drag.last = i; choose(drag.i, i); }
});
addEventListener('pointerup', () => { if (drag?.moved) { drag.skip = true; setTimeout(() => { drag = null; }); } else drag = null; });
addEventListener('pointercancel', () => { drag = null; });
$('tiles').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || drag?.skip || rec || working) return;
  const i = +b.dataset.i;
  if (sel && i >= sel.from && i <= sel.to) { sel = null; render(); status(); } else if (sel) choose(Math.min(i, sel.from), Math.max(i, sel.to)); else choose(i);
});

// ---- mic button: hold, or tap to lock ----
const mic = $('mic');
mic.addEventListener('pointerdown', e => {
  if (e.button) return;
  mic.setPointerCapture(e.pointerId);
  if (rec?.locked) finish(); else press();
});
mic.addEventListener('pointerup', () => { audioContext(); release(); });
mic.addEventListener('pointercancel', release);
mic.addEventListener('contextmenu', e => e.preventDefault());
mic.addEventListener('keydown', e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); if (rec?.locked) finish(); else press(); } });
mic.addEventListener('keyup', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); release(); } });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (rec?.live) finish().finally(closeMic); else { rec = null; closeMic(); }
});

// ---- language key ----
const menu = open => { $('langs').hidden = !open; $('lang').setAttribute('aria-expanded', open); };
$('lang').onclick = () => menu($('langs').hidden);
document.addEventListener('pointerdown', e => { if (!e.target.closest('#langs, #lang')) menu(false); });
for (const [code, l] of Object.entries(LANGS)) {
  const b = document.createElement('button'), s = document.createElement('small');
  s.textContent = `  ${l.mb} MB, once`;
  b.append(l.name, s); b.role = 'menuitemradio'; b.dataset.code = code;
  b.onclick = () => { menu(false); if (code !== lang) useLang(code); };
  $('langs').append(b);
}

// ---- test log ----
const current = () => entry ??= { at: new Date().toISOString(), lang, heard: [], fixes: [], undos: 0 };
const record = (r, text, seconds, ms) => current().heard.push({ lang: r.lang, text, seconds: +seconds.toFixed(1), waitMs: Math.round(ms), replacing: r.sel ? textOf(tokens.slice(r.sel.from, r.sel.to + 1)) : undefined });
const logText = () => {
  if (!log.length) return 'Nothing yet. Each message you send is added here.';
  const spoken = log.flatMap(e => e.heard), fixes = log.flatMap(e => e.fixes);
  const clear = log.filter(e => !e.fixes.length).length;
  return `${log.length} messages, ${clear} sent without a fix\n${spoken.length} recordings, ${fixes.length} fixes (${fixes.filter(f => f.how === 'voice').length} by voice)\n\n` + JSON.stringify(log, null, 1);
};
$('logBtn').onclick = () => { $('logText').textContent = logText(); $('clean').checked = store.get('clean', true); $('log').showModal(); };
$('clean').onchange = () => store.set('clean', $('clean').checked);
$('copy').onclick = async () => { try { await navigator.clipboard.writeText(logText()); $('copy').textContent = 'Copied'; } catch { $('copy').textContent = "Couldn't copy"; } setTimeout(() => { $('copy').textContent = 'Copy'; }, 1500); };
$('clear').onclick = () => { log = []; names = []; store.set('log', log); store.set('names', names); $('logText').textContent = logText(); };
$('close').onclick = () => $('log').close();

// ---- drawing ----
function status(text = '', bad = false) {
  $('status').textContent = text || (sel ? 'Say only the new words' : tokens.length ? 'Tap a word to fix it' : '');
  $('status').classList.toggle('bad', bad);
}

function render() {
  const pre = rec ? tokenize([...rec.done, ...rec.open], rec.lang).map(t => ({ ...t, live: true })) : [];
  let shown = tokens;
  if (pre.length) shown = rec.sel ? replaceRange(tokens, rec.sel.from, rec.sel.to, pre, rec.lang) : append(tokens, pre, rec.lang);
  const swapped = rec?.sel && pre.length;

  $('field').replaceChildren(...shown.map((t, i) => {
    const on = !swapped && sel && i >= sel.from && i <= sel.to;
    const el = document.createElement(on ? 'mark' : 'span');
    if (t.live) el.className = 'live';
    el.textContent = (i ? t.pre : '') + t.text + t.punct;
    return el;
  }));
  $('field').scrollTop = sel ? $('field').scrollTop : $('field').scrollHeight;
  $('field').classList.toggle('on', !!rec);

  const box = $('tiles'), focus = document.activeElement?.parentElement === box ? document.activeElement.dataset.i : null;
  box.replaceChildren(...shown.map((t, i) => {
    const b = document.createElement('button');
    b.textContent = t.text + t.punct; b.dataset.i = i;
    const on = !swapped && !!sel && i >= sel.from && i <= sel.to;
    b.className = (t.live ? 'live ' : '') + (on ? 'sel' : '');
    b.setAttribute('aria-pressed', on);
    return b;
  }));
  if (!shown.length) {
    const p = document.createElement('p');
    p.textContent = rec ? 'Listening…' : 'Hold the button and speak. Your words become keys you can fix.';
    box.append(p);
  } else if (rec && !rec.sel) box.scrollTop = box.scrollHeight;
  if (focus !== null) box.querySelector(`[data-i="${focus}"]`)?.focus({ preventScroll: true });

  const idle = !rec && !working;
  $('fix').hidden = !sel || !idle;
  if (!sel && !idle) $('typeRow').hidden = true;
  $('hear').disabled = !sel || !tokens[sel.from]?.clip;
  $('send').disabled = !idle || !tokens.length;
  $('undo').disabled = !idle || !history.length;
  $('back').disabled = !idle || !tokens.length;
  $('type').disabled = $('lang').disabled = !idle;
  $('lang').textContent = LANGS[lang].key;
  $('lang').setAttribute('aria-label', `Language: ${LANGS[lang].name}`);
  for (const b of $('langs').children) b.setAttribute('aria-checked', b.dataset.code === lang);

  mic.disabled = working;
  mic.classList.toggle('fixing', !!sel);
  if (!rec) mic.style.setProperty('--level', 0);
  mic.querySelector('span').textContent = working ? 'One moment…'
    : rec?.locked ? 'Tap to stop'
    : rec?.live ? 'Listening…'
    : rec ? 'Starting…'
    : sel ? 'Hold, say the fix' : 'Hold to talk';
}

// ---- start ----
async function begin(askMic) {
  $('start').disabled = true;
  if (askMic) {
    try { await listen(() => {}); closeMic(); } catch (e) {
      $('start').disabled = false;
      return status(e.name === 'NotAllowedError' ? 'Microphone is blocked. Allow it for this site, then try again.' : `Microphone problem: ${e.message}`, true);
    }
  }
  if (await useLang(lang)) {
    $('setup').hidden = true; $('work').hidden = false;
    store.set('ready', true);
    render();
  }
  $('start').disabled = false;
}

// Several CPU cores need headers only the service worker can add, so the very first visit reloads once.
async function isolate() {
  if (crossOriginIsolated || !('serviceWorker' in navigator)) return;
  await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  if (sessionStorage.getItem('voicekb.reloaded')) return;
  sessionStorage.setItem('voicekb.reloaded', '1');
  location.reload();
  await new Promise(() => {});
}
$('setupNote').textContent = `Downloads the ${LANGS[lang].name} model once (${LANGS[lang].mb} MB) and asks for the microphone. Your voice stays on this device.`;
$('start').onclick = () => begin(true);
$('start').disabled = true;
render();
try { await isolate(); } catch (e) { console.warn('Running on one core:', e); }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
$('start').disabled = false;
if (store.get('ready')) begin(false);
