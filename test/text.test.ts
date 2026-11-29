import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fencedData } from '../src/minutes.js';
import { shownText } from '../src/pending.js';

const INVISIBLE = ['​', '‌', '‍', '‎', '‏', '؜', ' ', ' ', '\u2060', '\u2061', '\u2064', '\ufeff', '\u00ad', '\u180e', '\u{E0001}', '\u{E0041}', '\u{E007F}'];

test('shown text replaces zero-width, bidi marks and line or paragraph separators', () => {
  for (const c of INVISIBLE) assert.equal(shownText(`a${c}b`, 10), 'a?b', JSON.stringify(c));
});

test('fenced data replaces the same characters, keeping tabs and newlines', () => {
  for (const c of INVISIBLE) assert.equal(fencedData('n', `a${c}b\tc\nd`), 'n\n```\na?b\tc\nd\n```', JSON.stringify(c));
});

// Fillers, deprecated format controls, interlinear annotation, combining grapheme joiner and variation selectors.
const MORE_INVISIBLE = ['\u206a', '\u206f', '\ufff9', '\ufffb', '\u034f', '\u115f', '\u1160', '\u3164', '\uffa0'];
const VARIATION = ['\ufe00', '\ufe0f', '\u{E0100}', '\u{E01EF}'];

test('shown text and fenced data drop variation selectors silently: they hide nothing, and ? would break emoji', () => {
  for (const c of VARIATION) {
    assert.equal(shownText(`a${c}b`, 10), 'ab', JSON.stringify(c));
    assert.equal(fencedData('n', `a${c}b\tc\nd`), 'n\n```\nab\tc\nd\n```', JSON.stringify(c));
  }
  assert.equal(shownText('I \u2764\ufe0f it', 20), 'I \u2764 it');
  assert.equal(shownText('a\ufe0f\u200bb', 10), 'a?b', 'another invisible character next to one keeps its ?');
});

test('shown text and fenced data replace fillers and format controls', () => {
  for (const c of MORE_INVISIBLE) {
    assert.equal(shownText(`a${c}b`, 10), 'a?b', JSON.stringify(c));
    assert.equal(fencedData('n', `a${c}b\tc\nd`), 'n\n```\na?b\tc\nd\n```', JSON.stringify(c));
  }
  assert.equal(shownText('\ufff8\ufffc\u2069\u206b', 10), '\ufff8\ufffc??', 'neighbours outside the ranges stay');
});

test('shown text is never clipped in the middle of a surrogate pair', () => {
  assert.equal(shownText('\u{1F600}\u{1F600}', 2), '…');
  assert.equal(shownText('a\u{1F600}bc', 3), 'a…');
});

test('fenced data keeps CRLF line ends as line ends', () => {
  assert.equal(fencedData('n', 'a\r\nb\rc'), 'n\n```\na\nb\nc\n```');
});

test('a tag character or a zero-width joiner sequence is replaced whole, never half a pair', () => {
  assert.equal(shownText('flag\u{1F3F4}\u{E0067}\u{E0062}\u{E007F}!', 20), 'flag\u{1F3F4}???!');
  assert.equal(shownText('\u{1F468}\u200d\u{1F469}\u200d\u{1F467}', 20), '\u{1F468}?\u{1F469}?\u{1F467}');
  assert.equal(fencedData('n', 'a\u{E0041}b\nc'), 'n\n```\na?b\nc\n```');
});
