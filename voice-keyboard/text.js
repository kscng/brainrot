// Pure text rules: recognizer words -> tokens (one per tappable key), cleanup, voice commands, replacing words.
// A token is { pre, text, punct, start, end, clip }: pre is the space before it, punct what trails it.

const PUNCT = /[.,!?;:…。，！？；：、]+$/u;
const ENDS = /[.!?…。！？]/u;
const low = s => s.toLowerCase().replace(/’/g, "'");

export const LANGS = {
  en: { name: 'English', key: 'EN', file: 'en-es-it-pt', mb: 32 },
  ko: { name: '한국어', key: '한', file: 'ko', mb: 38 },
  yue: { name: '廣東話', key: '粵', file: 'yue', mb: 40 },
};

const FILLERS = {
  en: new Set(['um', 'umm', 'uh', 'uhh', 'uhm', 'er', 'erm']),
  ko: new Set(['음', '으음', '어어']),
  yue: new Set(['呃', '嗯']),
};
// Only words that are never doubled on purpose ("had had" and 謝謝 are left alone).
const STUTTER = new Set(['i', 'the', 'a', 'to', 'and', 'we', 'in', 'of', 'my']);
// Korean and Cantonese commands must be the whole utterance: their endings are also ordinary sentences.
const COMMAND = {
  ko: new Set(['방금거지워', '방금거지워줘', '방금거지워주세요']),
  yue: new Set(['刪除上一句', '刪咗上一句']),
};

// Everyday Cantonese words the browser's Chinese word list splits into single characters.
const YUE_WORDS = ('我哋 你哋 佢哋 人哋 聽日 尋日 琴日 今日 後日 今晚 聽晚 而家 頭先 邊個 邊度 邊位 呢個 嗰個 呢度 嗰度 呢啲 嗰啲 點解 點樣 ' +
  '幾多 幾時 唔係 唔好 唔使 唔該 唔知 唔得 唔緊要 係咪 冇問題 鍾意 得閒 返工 返學 食飯 屋企 朋友 對唔住 早晨 飲茶 收工 搞掂 見面').split(' ');
const YUE = new RegExp(YUE_WORDS.sort((a, b) => b.length - a.length).join('|'), 'g');

function* yueWords(s) {
  const cut = new Set([0, s.length]);
  for (const g of new Intl.Segmenter('zh-Hant', { granularity: 'word' }).segment(s)) cut.add(g.index);
  for (const m of s.matchAll(YUE)) {
    const end = m.index + m[0].length;
    for (let i = m.index + 1; i < end; i++) cut.delete(i);
    cut.add(m.index); cut.add(end);
  }
  const at = [...cut].sort((a, b) => a - b);
  for (let i = 0; i + 1 < at.length; i++) yield [at[i], s.slice(at[i], at[i + 1])];
}

// TinyASR reports a word about 0.2 s after it is heard, and gives Cantonese as one timed block per sentence, so
// each character's time is estimated from its place in its block.
const LATE = 0.2;

export function tokenize(words, lang, clip = null) {
  let s = '';
  const at = []; // [start, end] of each character
  for (const w of words) {
    const t = w.text.replace(/\s+/g, ' ');
    if (!t.trim()) continue;
    if (s && !w.join) { s += ' '; at.push([w.start, w.start]); }
    const step = (w.end - w.start) / t.length;
    for (let i = 0; i < t.length; i++) at.push([Math.max(0, w.start + i * step - LATE), w.start + (i + 1) * step]);
    s += t;
  }
  const spans = [];
  if (lang === 'yue') {
    spans.push(...yueWords(s));
  } else {
    for (const m of s.matchAll(/\S+/g)) spans.push([m.index, m[0]]);
  }
  const out = [];
  let space = '';
  for (const [i, seg] of spans) {
    if (!seg.trim()) { space = ' '; continue; }
    const punct = seg.match(PUNCT)?.[0] ?? '';
    const text = seg.slice(0, seg.length - punct.length);
    if (!text) { if (out.length) out.at(-1).punct += punct; continue; }
    const pre = lang === 'yue' ? space : out.length ? ' ' : '';
    out.push({ pre, text, punct, start: at[i][0], end: at[i + text.length - 1][1], clip });
    space = '';
  }
  return out;
}

export const textOf = tokens => tokens.map((t, i) => (i ? t.pre : '') + t.text + t.punct).join('');

const capital = s => s.charAt(0).toUpperCase() + s.slice(1);
const startsSentence = (tokens, i) => i === 0 || ENDS.test(tokens[i - 1].punct);

export function clean(tokens, lang) {
  const out = [];
  let raise = false;
  for (const t of tokens) {
    const prev = out.at(-1), w = low(t.text);
    if (FILLERS[lang]?.has(w)) {
      if (startsSentence(out, out.length)) raise = true;
      else if (ENDS.test(t.punct)) prev.punct = t.punct;
      else if (/^[,，]$/.test(prev.punct) && /^[,，]$/.test(t.punct)) prev.punct = '';
      continue;
    }
    if (lang === 'en' && prev && STUTTER.has(w) && low(prev.text) === w && !ENDS.test(prev.punct)) {
      prev.punct = t.punct;
      continue;
    }
    out.push({ ...t, text: raise && lang === 'en' ? capital(t.text) : t.text });
    raise = false;
  }
  return out;
}

const dropLastSentence = tokens => {
  let i = tokens.length - 1;
  while (i > 0 && !ENDS.test(tokens[i - 1].punct)) i--;
  return tokens.slice(0, Math.max(i, 0));
};

// "Scratch that" ends an utterance and takes out the sentence before it, which may be from an earlier utterance.
export function applyCommand(before, said, lang) {
  if (lang === 'en') {
    const [a, b] = said.slice(-2);
    if (b && low(a.text) === 'scratch' && low(b.text) === 'that' && !ENDS.test(a.punct)) {
      return { tokens: dropLastSentence([...before, ...said.slice(0, -2)]), command: true };
    }
  } else if (COMMAND[lang]?.has(said.map(t => t.text).join('').replace(/\s/g, ''))) {
    return { tokens: dropLastSentence(before), command: true };
  }
  return { tokens: append(before, said, lang), command: false };
}

export function append(before, said, lang) {
  if (!before.length || !said.length) return [...before, ...said];
  return [...before, { ...said[0], pre: lang === 'yue' ? said[0].pre : ' ' }, ...said.slice(1)];
}

// People often repeat a word or two around the one they are fixing ("on Saturday" over "Friday"), which also helps
// the recognizer. The repeated neighbours are dropped so they don't appear twice.
function withoutNeighbours(tokens, from, to, said) {
  const same = (a, b) => a.length === b.length && a.every((t, i) => low(t.text) === low(b[i].text));
  let a = Math.min(from, said.length - 1);
  while (a > 0 && !same(tokens.slice(from - a, from), said.slice(0, a))) a--;
  const rest = said.slice(Math.max(a, 0));
  let b = Math.min(tokens.length - 1 - to, rest.length - 1);
  while (b > 0 && !same(tokens.slice(to + 1, to + 1 + b), rest.slice(-b))) b--;
  return b > 0 ? rest.slice(0, -b) : rest;
}

// Replaces tokens[from..to]. The sentence's own spacing and punctuation win over the replacement's: a word said by
// itself comes back as a sentence ("Saturday.").
export function replaceRange(tokens, from, to, heard, lang, keepCase = false) {
  const said = withoutNeighbours(tokens, from, to, heard);
  if (!said.length) return tokens;
  const mid = said.map(t => ({ ...t }));
  const first = tokens[from];
  mid[0].pre = first.pre;
  mid.at(-1).punct = tokens[to].punct;
  if (lang === 'en' && !keepCase) {
    const w = mid[0].text;
    if (startsSentence(tokens, from)) mid[0].text = capital(w);
    // A capital on an ordinary word is only there because it began the utterance; names replacing names keep theirs.
    else if (/^[A-Z][a-z']*$/.test(w) && !/^[A-Z]/.test(first.text) && !/^I('|$)/.test(w) && !isName(w)) mid[0].text = w.toLowerCase();
  }
  return [...tokens.slice(0, from), ...mid, ...tokens.slice(to + 1)];
}
const NAMES = new Set(('monday tuesday wednesday thursday friday saturday sunday january february april june july august ' +
  'september october november december english korean cantonese').split(' '));
const isName = w => NAMES.has(w.toLowerCase());

export function removeRange(tokens, from, to) {
  const out = tokens.map(t => ({ ...t }));
  const gone = out.splice(from, to - from + 1);
  const end = gone.at(-1).punct;
  if (out[from] && startsSentence(out, from) && startsSentence(tokens, from)) out[from].text = capital(out[from].text);
  if (from > 0 && ENDS.test(end) && !ENDS.test(out[from - 1].punct)) out[from - 1].punct = end;
  return out;
}

// Typed text becomes tokens with no audio behind them.
export const typed = (text, lang) => tokenize([{ text: text.trim(), start: 0, end: 0 }], lang);
