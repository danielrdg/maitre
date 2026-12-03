import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fencedData } from '../src/minutes.js';
import { shownText } from '../src/pending.js';
import { blockHidden, shownBlock, type Block } from '../src/room-state.js';
import { isSessionId, safeBody, safeLine, unsafeBody, unsafeLine } from '../src/text.js';
import { isSessionId as isSessionIdFromWake } from '../src/wake.js';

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
  assert.equal(fencedData('n', 'a\u{E0041}b\nc'), 'n\n```\na?b\nc\n```');
});

// An emoji built with joiners: the man, the woman and the girl; fire in a heart (its variation selector before the
// joiner); a technologist with a skin tone; the rainbow and the pirate flags.
const JOINED = [
  '\u{1F468}\u200d\u{1F4BB}',
  '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}',
  '\u2764\ufe0f\u200d\u{1F525}',
  '\u{1F469}\u{1F3FD}\u200d\u{1F4BB}',
  '\u{1F3F3}\ufe0f\u200d\u{1F308}',
  '\u{1F3F4}\u200d\u2620\ufe0f',
];

test('a zero-width joiner between two emoji is kept, so a joined emoji is no hidden character', () => {
  for (const e of JOINED) {
    assert.equal(shownText(`go ${e}!`, 20), `go ${e.replace(/\ufe0f/g, '')}!`, JSON.stringify(e));
    assert.equal(fencedData('n', `a ${e}\nb`), `n\n\`\`\`\na ${e.replace(/\ufe0f/g, '')}\nb\n\`\`\``, JSON.stringify(e));
    assert.equal(unsafeLine(e), false, JSON.stringify(e));
    assert.equal(unsafeBody(e), false, JSON.stringify(e));
    const q = { kind: 'question' as const, tool: 'AskUserQuestion', detail: '', questions: [{ question: `Who ${e}?`, options: [{ label: `Me ${e}`, description: `Just ${e}` }, { label: 'You' }] }] };
    assert.equal(blockHidden(q), false, JSON.stringify(e));
  }
});

test('a zero-width joiner anywhere else stays hidden', () => {
  const cases: [string, string][] = [
    ['a\u200db', 'a?b'],
    ['\u200d\u{1F468}', '?\u{1F468}'],
    ['\u{1F468}\u200d', '\u{1F468}?'],
    ['\u{1F468}\u200d\u200d\u{1F4BB}', '\u{1F468}??\u{1F4BB}'],
    ['\u{1F468}\u200da', '\u{1F468}?a'],
    ['a\u200d\u{1F4BB}', 'a?\u{1F4BB}'],
    ['1\ufe0f\u200d\u{1F4BB}', '1?\u{1F4BB}'],
    ['\u{1F468}\u200b\u200d\u{1F4BB}', '\u{1F468}??\u{1F4BB}'],
  ];
  for (const [raw, shown] of cases) {
    assert.equal(shownText(raw, 20), shown, JSON.stringify(raw));
    assert.equal(unsafeLine(raw), true, JSON.stringify(raw));
    assert.equal(unsafeBody(raw), true, JSON.stringify(raw));
    const q = { kind: 'question' as const, tool: 'AskUserQuestion', detail: '', questions: [{ question: 'Who?', options: [{ label: raw }, { label: 'You' }] }] };
    assert.equal(blockHidden(q), true, JSON.stringify(raw));
  }
});

const asked = (...labels: string[]): Block => ({ kind: 'question', tool: 'AskUserQuestion', detail: 'Which?', questions: [{ question: 'Which?', options: labels.map((label) => ({ label })) }] });

test('two labels told apart only by a joiner or a variation selector look alike: the question is hidden, those shown as ?', () => {
  for (const labels of [
    ['\u{1F44D}\u200d\u{1F44D}', '\u{1F44D}\u{1F44D}'],
    ['Ship \u{1F468}\u200d\u{1F4BB}', 'Ship \u{1F468}\u{1F4BB}'],
    ['\u2714', '\u2714\ufe0f'],
    ['Go \u2764\ufe0f\u200d\u{1F525}', 'Go \u2764\u{1F525}'],
  ]) {
    const b = asked(...labels, 'Other');
    assert.equal(blockHidden(b), true, JSON.stringify(labels));
    const shown = shownBlock(b);
    assert.equal(shown.hidden, true);
    const out = shown.questions![0]!.options.map((o) => o.label);
    assert.ok(out.every((l) => !l.includes('\u200d')), JSON.stringify(out));
    assert.notEqual(out[0], out[1], 'told apart where they are shown');
    assert.equal(out[2], 'Other');
  }
  // Distinct once the joiners are dropped: a plain block, sent as written.
  const plain = asked('\u{1F468}\u200d\u{1F4BB}', '\u{1F44D}', 'Red wine', 'Redwine');
  assert.equal(blockHidden(plain), false);
  assert.equal(shownBlock(plain), plain);
  // The same label twice holds nothing hidden: that is plan()'s own refusal (no digit can be trusted), not this one.
  assert.equal(blockHidden(asked('Yes', 'Yes', 'No')), false);
  assert.equal(blockHidden(asked('\u{1F44D}\u200d\u{1F44D}', '\u{1F44D}\u{1F44D}', '\u{1F44D}\u{1F44D}')), true, 'a lookalike beside a repeat');
  // A joiner or selector apart and whitespace apart too: still a lookalike, as plan() compares labels whitespace aside.
  for (const other of ['\u{1F44D}\u{1F44D} ', ' \u{1F44D}\u{1F44D}', '\u{1F44D} \u{1F44D}', '\u{1F44D}\ufe0f \u{1F44D}']) {
    const b = asked('\u{1F44D}\u200d\u{1F44D}', other, 'No');
    assert.equal(blockHidden(b), true, JSON.stringify(other));
    const out = shownBlock(b).questions![0]!.options.map((o) => o.label);
    assert.notEqual(out[0], out[1], `told apart where they are shown: ${JSON.stringify(out)}`);
  }
  // Apart only by whitespace: plan()'s own refusal, not a hidden character.
  assert.equal(blockHidden(asked('Red wine', 'Redwine')), false);
});

test('a string is flagged hidden exactly when its shown form holds a ?, variation selectors around a joiner included', () => {
  const tricky = [
    '\u{1F44D}\ufe0f\ufe0f\u200d\u{1F525}',
    '\u{1F44D}\u200d\ufe0f\u{1F525}',
    '\u{1F44D}\ufe0f\u{1F3FD}\u200d\u{1F44D}',
    '\u{1F44D}\u{E0100}\u200d\u{1F525}',
  ];
  for (const t of tricky) {
    assert.equal(shownText(t, 20).includes('?'), false, JSON.stringify(t));
    assert.equal(unsafeLine(t), false, JSON.stringify(t));
    assert.equal(unsafeBody(t), false, JSON.stringify(t));
    assert.equal(blockHidden(asked(`Go ${t}`, 'No')), false, JSON.stringify(t));
  }
  const all = [...tricky, ...JOINED, 'a\u200db', '\u200d\u{1F468}', '\u{1F468}\u200d', 'a\ufe0f\u200db', '\u{1F468}\ufe0f\u200d\u200d\u{1F4BB}', 'x\u202ey', 'I \u2764\ufe0f it'];
  for (const t of all) {
    assert.equal(unsafeLine(t), safeLine(t).includes('?'), JSON.stringify(t));
    assert.equal(unsafeBody(t), safeBody(t).includes('?'), JSON.stringify(t));
  }
});

test('isSessionId accepts what Claude Code writes and nothing that could pass as a flag or a path', () => {
  for (const ok of ['a', 'abc-123', '0e9d3c1a-1111-4222-8333-444455556666', 'a.b_c-d', 'A'.repeat(128)]) assert.equal(isSessionId(ok), true, ok);
  for (const bad of ['', '-x', '.x', 'a b', 'a/b', 'a\nb', 'A'.repeat(129), 'ä']) assert.equal(isSessionId(bad), false, JSON.stringify(bad));
  for (const bad of [undefined, null, 7, {}, ['a']]) assert.equal(isSessionId(bad), false, String(bad));
  assert.equal(isSessionIdFromWake, isSessionId, 'wake re-exports the same function');
});
