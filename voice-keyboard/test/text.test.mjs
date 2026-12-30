import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, textOf, clean, applyCommand, replaceRange, removeRange, typed } from '../text.js';

const say = (s, lang = 'en') => typed(s, lang);
const cleaned = (s, lang) => textOf(clean(say(s, lang), lang ?? 'en'));

test('fillers go, and the sentence closes up around them', () => {
  assert.equal(cleaned("Um, I'll be, uh, late."), "I'll be late.");
  assert.equal(cleaned('Um, see you there.'), 'See you there.');
  assert.equal(cleaned('See you there, um.'), 'See you there.');
  assert.equal(cleaned('음, 내일 봐요.', 'ko'), '내일 봐요.');
  assert.equal(cleaned('Um.'), '');
});
test('stutters go but meant repeats stay', () => {
  assert.equal(cleaned('I I think so.'), 'I think so.');
  assert.equal(cleaned('He had had enough. No, no.'), 'He had had enough. No, no.');
  assert.equal(cleaned('謝謝。', 'yue'), '謝謝。');
});
test('Cantonese groups characters into words with their timing', () => {
  const t = tokenize([...'我哋聽日見面。'].map((c, i) => ({ text: c, start: i, end: i + 1, join: true })), 'yue');
  assert.equal(textOf(t), '我哋聽日見面。');
  assert.deepEqual(t.map(k => k.text), ['我哋', '聽日', '見面']);
  assert.equal(t.at(-1).punct, '。');
  assert.equal(t[1].start, 1.8);
});
test('scratch that removes the sentence before it', () => {
  const run = (a, b, l = 'en') => { const r = applyCommand(say(a, l), say(b, l), l); return [textOf(r.tokens), r.command]; };
  assert.deepEqual(run('Hi there.', 'Meet at five. Scratch that.'), ['Hi there.', true]);
  assert.deepEqual(run('Hi there. Meet at five.', 'Scratch that.'), ['Hi there.', true]);
  assert.deepEqual(run('Hi there.', 'Meet at five, scratch that.'), ['Hi there.', true]);
  assert.deepEqual(run('', 'Scratch that.'), ['', true]);
  assert.deepEqual(run('Hi.', 'I need to scratch that itch.'), ['Hi. I need to scratch that itch.', false]);
  assert.deepEqual(run('안녕하세요. 내일 봐요.', '방금 거 지워 줘.', 'ko'), ['안녕하세요.', true]);
  assert.deepEqual(run('안녕.', '그 파일 지워 줘.', 'ko'), ['안녕. 그 파일 지워 줘.', false]);
});
test('a replacement takes on the sentence it lands in', () => {
  const rep = (s, i, j, w) => textOf(replaceRange(say(s), i, j, say(w), 'en'));
  assert.equal(rep('Meet Friday, at noon.', 1, 1, 'Saturday.'), 'Meet Saturday, at noon.');
  assert.equal(rep('Meet at noon.', 2, 2, 'Midnight.'), 'Meet at midnight.');
  assert.equal(rep('Tell Bob now.', 1, 1, 'Priya.'), 'Tell Priya now.');
  assert.equal(rep('Meet at noon.', 0, 0, 'eat.'), 'Eat at noon.');
  assert.equal(rep('We go to the park.', 1, 2, 'Drive past.'), 'We drive past the park.');
  assert.equal(rep('We go.', 1, 1, ''), 'We go.');
});
test('neighbours repeated with a fix are not doubled', () => {
  const rep = (s, i, j, w) => textOf(replaceRange(say(s), i, j, say(w), 'en'));
  assert.equal(rep('Dinner on Friday at eight.', 2, 2, 'On Saturday.'), 'Dinner on Saturday at eight.');
  assert.equal(rep('Dinner on Friday at eight.', 2, 2, 'On Saturday at eight.'), 'Dinner on Saturday at eight.');
  assert.equal(rep('Dinner on Friday at eight.', 2, 2, 'Saturday at.'), 'Dinner on Saturday at eight.');
  assert.equal(rep('No no way.', 1, 1, 'No.'), 'No no way.');
});
test('a Cantonese block is timed by position', () => {
  const t = tokenize([{ text: '我哋聽日見面。', start: 1, end: 8 }], 'yue');
  assert.deepEqual(t.map(k => +k.start.toFixed(1)), [0.8, 2.8, 4.8]);
  assert.deepEqual(t.map(k => +k.end.toFixed(1)), [3, 5, 7]);
});
test('deleting the last word keeps the full stop', () => {
  assert.equal(textOf(removeRange(say('See you there now.'), 3, 3)), 'See you there.');
  assert.equal(textOf(removeRange(say('One two.'), 0, 1)), '');
  assert.equal(textOf(removeRange(say('So see you there.'), 0, 0)), 'See you there.');
});
