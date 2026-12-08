import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { freeTextField, promptShown, readPrompt, sameOptions, showsOption } from '../src/prompt-screen.js';
import { LONG, PARA, SHORT } from './prompt-blocks.js';

const DIR = fileURLToPath(new URL('../../test/fixtures/prompts/', import.meta.url));
const screen = (name: string): string => readFileSync(`${DIR}${name}.ansi`, 'utf8');

// The option groups as drawn: the label's row, then the rows under it, and whether the second row's first word
// would have fit on the first (so the label ends there). Which rows are the label is decided against the block's own
// label and description (sameOptions), never by colour.
const COLOURS = [
  { digit: '1', rows: ['Red', 'A warm, bold colour.'], fits: true },
  { digit: '2', rows: ['Green', 'A natural, calming colour.'], fits: true },
  { digit: '3', rows: ['Blue', 'A cool, steady colour.'], fits: true },
];
const PT = [
  { digit: '1', rows: ['Red', 'Vermelho: cor quente e intensa.'], fits: true },
  { digit: '2', rows: ['Green', 'Verde: cor associada a natureza e calma.'], fits: true },
  { digit: '3', rows: ['Blue', 'Azul: cor fria e serena.'], fits: true },
];
// The block's options, as the hook gives them.
const BLOCK = [
  { label: 'Red', description: 'A warm, bold colour.' },
  { label: 'Green', description: 'A natural, calming colour.' },
  { label: 'Blue', description: 'A cool, steady colour.' },
];

const EXPECTED: Record<string, ReturnType<typeof readPrompt>> = {
  'bash-short': { kind: 'permission', tool: 'Bash', yesOnce: '1', no: '4', head: 'touch hello.txt', body: ['touch hello.txt'] },
  'bash-sleep': { kind: 'permission', tool: 'Bash', yesOnce: '1', no: '4', head: 'sleep 10 && touch slept.txt', body: ['sleep 10 && touch slept.txt'] },
  'bash-long': {
    kind: 'permission',
    tool: 'Bash',
    yesOnce: '1',
    no: '3',
    head: 'for i in 1 2 3 4 5 6; do',
    // The gutter is gone; a long line wraps onto a row of its own.
    body: [
      'for i in 1 2 3 4 5 6; do',
      '  mkdir -p "dir-$i"',
      '  echo "line $i" > "dir-$i/note.txt"',
      'done',
      'printf "%s\\n" "first line of a long output that keeps going and going past the width of',
      'the pane to see how it wraps"',
      'cat dir-*/note.txt | sort | uniq -c',
    ],
  },
  edit: { kind: 'permission', tool: 'Edit', yesOnce: '1', no: '3', head: 'note.txt', body: ['1  first line', '2 -fruit: apple', '2 +fruit: banana', '3  last line'] },
  write: { kind: 'permission', tool: 'Write', yesOnce: '1', no: '3', head: 'poem.txt', body: ['1 roses', '2 violets'] },
  'ask-single': { kind: 'question', question: 'Which colour do you prefer?', options: COLOURS, typeDigit: '4' },
  'ask-single-pt': { kind: 'question', question: 'Qual cor você prefere?', options: PT, typeDigit: '4' },
  // The free-text field focused or holding a draft: a digit would be typed into it.
  'ask-single-pt-type-focused': { kind: 'other' },
  'ask-single-pt-typed': { kind: 'other' },
  // multiSelect and multi-question forms, and their review screens, stay in the terminal.
  'ask-multi': { kind: 'other' },
  'ask-multi-toggled': { kind: 'other' },
  'ask-multi-review': { kind: 'other' },
  'ask-two': { kind: 'other' },
  'ask-two-second': { kind: 'other' },
  'ask-two-review': { kind: 'other' },
  // Tab pressed on No: the row is no longer a plain "No", and a digit would be typed.
  'edit-amend': { kind: 'other' },
  'edit-amend-typed': { kind: 'other' },
  'bash-short-after-no': { kind: 'other' },
  'bash-long-after-no': { kind: 'other' },
  'bash-sleep-running': { kind: 'other' },
  'write-after-esc': { kind: 'other' },
  'idle-suggestion': { kind: 'other' },
  'idle-typed': { kind: 'other' },
  'idle-placeholder': { kind: 'other' },
  'folder-trust': { kind: 'other' },
};

// Long and multi-paragraph questions carry a "│ " bar; 2.1.339 draws another layout altogether.
const ASKED: Record<string, typeof LONG> = {
  'ask-cc21337-long-60x60': LONG,
  // The header scrolled out of view ("↑ N more lines"), the whole question still shown.
  'ask-cc21337-long-80x24': LONG,
  'ask-cc21339-long-80x22': LONG,
  // One row short: the box's top rule is scrolled off.
  'ask-cc21337-long-90x24': LONG,
  'ask-cc21337-long-90x50': LONG,
  'ask-cc21337-para-90x40': PARA,
  'ask-cc21337-short-90x40': SHORT,
  'ask-cc21339-long-60x60': LONG,
  'ask-cc21339-long-90x50': LONG,
  'ask-cc21339-long-200x50': LONG,
  'ask-cc21339-short-90x40': SHORT,
};
const NOT_ANSWERABLE = [
  // The dialog scrolls inside Claude Code and the question is off screen.
  'ask-cc21339-long-90x16',
  'ask-cc21339-multi-90x40',
  'ask-cc21339-two-90x40',
  'ask-cc21339-two-review-90x40',
  'ask-cc21337-short-focused-90x40',
  'ask-cc21337-short-typed-90x40',
  'ask-cc21339-short-focused-90x40',
  'ask-cc21339-short-typed-90x40',
];

const bare = (x: string): string => x.replace(/\s+/g, '');

for (const [name, q] of Object.entries(ASKED)) {
  test(`readPrompt reads the question and options of ${name}`, () => {
    const p = readPrompt(screen(name));
    assert.ok(p.kind === 'question', name);
    assert.equal(bare(p.question), bare(q.question));
    assert.ok(sameOptions(p.options, q.options));
    assert.deepEqual(p.options.map((o) => o.digit), q.options.map((_, i) => String(i + 1)));
    assert.equal(p.typeDigit, String(q.options.length + 1));
  });
}

for (const name of NOT_ANSWERABLE) {
  test(`readPrompt leaves ${name} to the terminal`, () => {
    assert.deepEqual(readPrompt(screen(name)), { kind: 'other' });
  });
}

test('the 2.1.339 box and a box with its top rule scrolled off still count as a prompt on screen', () => {
  for (const name of ['ask-cc21337-long-90x24', 'ask-cc21339-long-90x50', 'ask-cc21339-multi-90x40', 'ask-cc21339-two-90x40', 'ask-cc21339-two-review-90x40']) assert.ok(promptShown(screen(name)), name);
});

test('the focused field of 2.1.337 and 2.1.339 is empty with the cursor over its placeholder, and holds typed text', () => {
  for (const v of ['21337', '21339']) {
    const focused = screen(`ask-cc${v}-short-focused-90x40`);
    assert.equal(freeTextField(focused)?.typed, '', v);
    assert.equal(freeTextField(focused)?.focused, true, v);
    assert.equal(freeTextField(screen(`ask-cc${v}-short-typed-90x40`))?.typed, 'roxo, por favor', v);
    // A draft that reads like the placeholder, cursor on its first letter: not dim, so it counts as text.
    const draft = focused.replace('\x1b[2mype', 'ype');
    assert.notEqual(draft, focused);
    assert.notEqual(freeTextField(draft)?.typed, '', v);
  }
});

test('with the header scrolled off, a question cut at its top never reads as the whole one', () => {
  for (const name of ['ask-cc21337-long-80x24', 'ask-cc21339-long-80x22']) {
    const cut = screen(name).split('\n');
    cut.splice(cut.findIndex((l) => l.includes('O verificador não consegue')), 1);
    const p = readPrompt(cut.join('\n'));
    assert.ok(p.kind !== 'question' || bare(p.question) !== bare(LONG.question), name);
  }
});

test('a "│" bar on only some rows of the question stays part of its text', () => {
  const p = readPrompt(screen('ask-cc21337-long-90x50').replace(/│ (?=\x1b\[0m\x1b\[1me o CI)/, ''));
  assert.ok(p.kind === 'question' && p.question.startsWith('│'));
});

test('every captured screen has an expectation', () => {
  const names = readdirSync(DIR).filter((f) => f.endsWith('.ansi')).map((f) => f.slice(0, -'.ansi'.length)).sort();
  assert.equal(names.length, 44);
  assert.deepEqual(names, [...Object.keys(EXPECTED), ...Object.keys(ASKED), ...NOT_ANSWERABLE].sort());
});

for (const [name, want] of Object.entries(EXPECTED)) {
  test(`readPrompt on ${name}`, () => {
    assert.deepEqual(readPrompt(screen(name)), want);
  });
}

// Colour plays no part: the plain-text capture reads the same as the ANSI one.
test('readPrompt reads a prompt the same from its plain-text capture as from its ANSI', () => {
  for (const name of ['bash-short', 'bash-sleep', 'bash-long', 'edit', 'write', 'ask-single', 'ask-single-pt']) {
    assert.deepEqual(readPrompt(readFileSync(`${DIR}${name}.txt`, 'utf8')), EXPECTED[name], name);
  }
});

const optionsOf = (s: string) => {
  const r = readPrompt(s);
  return r.kind === 'question' ? r.options : [];
};

test("the options on screen match the block's labels and descriptions, in the dark theme's grey or not", () => {
  const ansi = screen('ask-single');
  const recoloured = {
    'as captured': ansi,
    'another RGB': ansi.replaceAll('38;2;153;153;153', '38;2;102;102;102'),
    'SGR 90': ansi.replaceAll('38;2;153;153;153', '90'),
    'dim': ansi.replaceAll('38;2;153;153;153', '2'),
    'plain text': readFileSync(`${DIR}ask-single.txt`, 'utf8'),
  };
  for (const [name, s] of Object.entries(recoloured)) {
    assert.ok(sameOptions(optionsOf(s), BLOCK), name);
    assert.ok(!sameOptions(optionsOf(s), BLOCK.map((o) => ({ ...o, description: 'Something else.' }))), `${name}: another description`);
    assert.ok(!sameOptions(optionsOf(s), BLOCK.slice(0, 2)), `${name}: fewer options`);
  }
});

const group = (rows: string[], fits = true) => ({ digit: '1', rows, fits });

test('an option matches its label alone, or its label and description; anything else does not', () => {
  const red = { label: 'Red', description: 'A warm, bold colour.' };
  assert.ok(showsOption(group(['Red']), red), 'no description drawn');
  assert.ok(showsOption(group(['Red']), { label: 'Red' }));
  assert.ok(showsOption(group(['Red', 'A warm, bold', 'colour.']), red), 'a wrapped description');
  assert.ok(!showsOption(group(['Red', 'A warm']), red), 'half a description');
  assert.ok(!showsOption(group(['Red', 'Alert', 'A warm, bold colour.']), red), 'a longer label is another option');
  assert.ok(!showsOption(group(['Red', 'Alert']), { label: 'Red', description: 'A warm, bold colour.' }));
  assert.ok(!showsOption(group(['Red Alert']), red), 'one row holding more than the label');
  assert.ok(!showsOption(group(['Re']), red));
  assert.ok(!showsOption(group([]), red));
  assert.ok(!showsOption(group(['Red']), { label: '' }));
  assert.ok(!showsOption(group(['Red', 'A warm, bold colour.', 'More.']), red));
  assert.ok(!showsOption(group(['Red', 'A warm, bold colour.'], false), red), 'a row that may continue the label');
});

test("a description matches whitespace aside, with the room's markdown marks drawn or not, or cut short with …", () => {
  const red = { label: 'Red', description: 'A **warm**, `bold` colour, like_this.' };
  assert.ok(showsOption(group(['Red', 'A **warm**, `bold`', 'colour, like_this.']), red), 'drawn as written');
  assert.ok(showsOption(group(['Red', 'A  warm,   bold colour,', 'like_this.']), red), 'its marks left out; a _ inside a word is no mark');
  assert.ok(!showsOption(group(['Red', 'A warm, bold colour, likethis.']), red));
  assert.ok(showsOption(group(['Red', 'A warm, bold col…']), red), 'cut, its marks left out');
  assert.ok(showsOption(group(['Red', 'A **warm**, `bold` col…']), red), 'cut, drawn as written');
  assert.ok(!showsOption(group(['Red', 'A warm, cold col…']), red), 'cut, but not its start');
  assert.ok(!showsOption(group(['Red', 'A wa…']), red), 'too little left to tell');
  assert.ok(!showsOption(group(['Red', '…']), red));
  assert.ok(!showsOption(group(['Red', 'A **warm**, bold colour, like_this.…']), red), 'longer than the description');
  assert.ok(!showsOption(group(['Red', 'A **warm**, bold colour, like_this. More']), red));
  assert.ok(!showsOption(group(['Red', 'A *warm*, bold colour, like_this.']), { label: 'Red', description: 'A warm, bold colour, like_this.' }), 'marks the room did not write');
  // The label itself is matched as written: no marks dropped, no cut.
  assert.ok(!showsOption(group(['Red']), { label: '**Red**' }));
  assert.ok(!showsOption(group(['Re…']), { label: 'Red' }));
  assert.ok(!showsOption(group(['Red green…']), { label: 'Red green blue' }));
});

// ask-single with option 1 drawn as `label` over `description`, between rules `width` wide.
const drawn = (label: string, description: string, width = 93): string =>
  screen('ask-single')
    .replace(/(1\.\x1b\[0m \x1b\[0m\x1b\[38;2;177;185;249m)Red(\x1b\[0m\r\n {5}\x1b\[0m\x1b\[38;2;153;153;153m)A warm, bold colour\./, `$1${label}$2${description}`)
    .replaceAll('─'.repeat(93), '─'.repeat(width));

test('a row under a label reads one way only: a description where its first word would have fit, else neither', () => {
  const wide = drawn('Red', 'wine');
  assert.notEqual(wide, screen('ask-single'), 'the fixture changed');
  assert.deepEqual(optionsOf(wide)[0], { digit: '1', rows: ['Red', 'wine'], fits: true });
  assert.ok(showsOption(optionsOf(wide)[0]!, { label: 'Red', description: 'wine' }));
  assert.ok(!showsOption(optionsOf(wide)[0]!, { label: 'Red wine' }), '"wine" fitted after "Red": no wrap there');
  // In a pane too narrow for "wine" after the label, it may be the label wrapping or a description: neither is taken.
  const long = 'Red, the colour of old bricks';
  const narrow = drawn(long, 'wine', 40);
  assert.equal(optionsOf(narrow)[0]!.fits, false);
  assert.ok(!showsOption(optionsOf(narrow)[0]!, { label: long, description: 'wine' }));
  assert.ok(!showsOption(optionsOf(narrow)[0]!, { label: `${long} wine` }));
  // On one row, "Red wine" is that label only.
  const one = screen('ask-single').replace(/(\x1b\[38;2;177;185;249m)Red(\x1b\[0m)/, '$1Red wine$2');
  assert.ok(showsOption(optionsOf(one)[0]!, { label: 'Red wine', description: 'A warm, bold colour.' }));
  assert.ok(!showsOption(optionsOf(one)[0]!, { label: 'Red', description: 'wine A warm, bold colour.' }));
});

test("a label row that ends near the box's edge leaves its next row unread", () => {
  // "❯ 1. " + label + " wine" ending at least 3 columns short of the 93-column rule is a sure fit. The cursor,
  // outside ASCII, is counted two wide.
  const fit = drawn(`Red ${'a'.repeat(75)}`, 'wine');
  const edge = drawn(`Red ${'a'.repeat(76)}`, 'wine');
  assert.equal(optionsOf(fit)[0]!.fits, true);
  assert.equal(optionsOf(edge)[0]!.fits, false);
  // A character outside ASCII may take two columns: counted as two.
  assert.equal(optionsOf(drawn(`Red ${'色'.repeat(42)}`, 'wine'))[0]!.fits, false);
  assert.equal(optionsOf(drawn(`Red ${'é'.repeat(37)}`, 'wine'))[0]!.fits, true);
});

test('the next word is measured up to a plain space only: a no-break or other space does not end it', () => {
  for (const sp of ['\u00a0', '\u3000', '\u2007', '\u202f']) {
    const s = drawn('Red', `wine${sp}${'y'.repeat(85)}`);
    assert.equal(optionsOf(s)[0]!.rows[1], `wine${sp}${'y'.repeat(85)}`);
    assert.equal(optionsOf(s)[0]!.fits, false, JSON.stringify(sp));
  }
  assert.equal(optionsOf(drawn('Red', `wine ${'y'.repeat(85)}`))[0]!.fits, true, 'a plain space ends it');
  // The label row is measured with any trailing space other than U+0020 still in it.
  assert.equal(optionsOf(drawn(`Red ${'a'.repeat(74)}`, 'wine'))[0]!.fits, true);
  assert.equal(optionsOf(drawn(`Red ${'a'.repeat(74)}\u3000`, 'wine'))[0]!.fits, false);
});

const rows = (s: string): string[] => s.split('\n');

test('the feedback survey is never a prompt, alone or under one', () => {
  const survey = ' How is Claude doing this session? (optional)\r\n 1: Bad    2: Fine   3: Good   0: Dismiss\r';
  assert.deepEqual(readPrompt(survey), { kind: 'other' });
  assert.deepEqual(readPrompt(`${screen('ask-single')}\r\n${survey}`), { kind: 'other' });
  assert.deepEqual(readPrompt(`${screen('bash-short')}\r\n${survey}`), { kind: 'other' });
});

test('a survey anywhere on screen, even above the box, makes it no prompt', () => {
  const r = rows(screen('ask-single'));
  const rule = r.findIndex((l) => l.includes('─'.repeat(40)));
  const above = [...r.slice(0, rule - 1), ' How is Claude doing this session? (optional)\r', ' 1: Bad    2: Fine   3: Good   0: Dismiss\r', ...r.slice(rule)];
  assert.deepEqual(readPrompt(above.join('\n')), { kind: 'other' });
});

test('promptShown: any box opened by a full rule and a prompt header, answerable here or not', () => {
  for (const name of Object.keys(EXPECTED)) {
    const box = !/after|running|idle|folder-trust/.test(name);
    assert.equal(promptShown(screen(name)), box, name);
  }
});

test('anything below the footer makes the screen no prompt', () => {
  assert.deepEqual(readPrompt(`${screen('bash-short')}\r\n Press 1 to continue\r`), { kind: 'other' });
});

test('a box whose header scrolled out of view is no prompt', () => {
  const r = rows(screen('bash-short'));
  const header = r.findIndex((l) => l.includes('mBash command\x1b'));
  assert.ok(header > 0);
  assert.deepEqual(readPrompt(r.slice(header).join('\n')), { kind: 'other' });
  assert.deepEqual(readPrompt(r.slice(header + 1).join('\n')), { kind: 'other' });
});

test('prompt-like words in the conversation never anchor a box', () => {
  const fake = [' Bash command', '', ' touch nope', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'];
  const r = rows(screen('idle-suggestion'));
  const rule = r.findIndex((l) => l.includes('─'.repeat(40)));
  assert.deepEqual(readPrompt([...r.slice(0, rule), ...fake.map((l) => `  ${l}\r`), ...r.slice(rule)].join('\n')), { kind: 'other' });
  // Indented as conversation text, under the screen: still no box, since no full rule opens it at column 0.
  assert.deepEqual(readPrompt(['  ' + '─'.repeat(90), ...fake.map((l) => `  ${l}`)].join('\n')), { kind: 'other' });
});

test('a permission without a plain Yes or a plain No row is no prompt', () => {
  const s = screen('bash-short');
  assert.deepEqual(readPrompt(s.replace('4. \x1b[0mNo', '4. \x1b[0mNo thanks')), { kind: 'other' });
  assert.deepEqual(readPrompt(s.replace('\x1b[38;2;177;185;249mYes\x1b[0m', '\x1b[38;2;177;185;249mYes please\x1b[0m')), { kind: 'other' });
});

test('option digits must run 1..n with one cursor', () => {
  const s = screen('bash-short');
  assert.deepEqual(readPrompt(s.replace('3. \x1b[0mYes, and switch', '5. \x1b[0mYes, and switch')), { kind: 'other' });
  assert.deepEqual(readPrompt(s.replace('   \x1b[0m\x1b[38;2;153;153;153m4. \x1b[0mNo', ' ❯ \x1b[0m\x1b[38;2;153;153;153m4. \x1b[0mNo')), { kind: 'other' });
});

test('an unknown tool header is no prompt', () => {
  assert.deepEqual(readPrompt(screen('bash-short').replace('mBash command\x1b', 'mFetch url\x1b')), { kind: 'other' });
});

test('a label wrapped onto a second row is never matched: the row could as well be a description', () => {
  const s = screen('ask-single').replace(
    /( {2}\x1b\[0m\x1b\[38;2;153;153;153m2\.\x1b\[0m )Green\r\n/,
    `$1Green, ${'the colour of a field in spring '.repeat(2)}and of wet moss\r\n     long label\r\n`,
  );
  assert.notEqual(s, screen('ask-single'), 'the fixture changed');
  const options = optionsOf(s);
  const label = `Green, ${'the colour of a field in spring '.repeat(2)}and of wet moss`;
  assert.deepEqual(options[1], { digit: '2', rows: [label, 'long label', 'A natural, calming colour.'], fits: false });
  const wrapped = [BLOCK[0]!, { ...BLOCK[1]!, label: `${label} long label` }, BLOCK[2]!];
  assert.ok(!sameOptions(options, wrapped), 'the wrapped label');
  assert.ok(!sameOptions(options, BLOCK), 'the shorter label is not this option');
  assert.ok(!sameOptions(options, [BLOCK[0]!, { ...BLOCK[1]!, label, description: 'long label A natural, calming colour.' }, BLOCK[2]!]), 'nor a label ending at the edge');
});

test('a focused "Type something." counts as the empty field only when dim: in a colour, or plain, it may be a draft', () => {
  const pt = { question: 'Qual cor você prefere?', options: PT };
  const focused = screen('ask-single-pt-type-focused');
  assert.ok(focused.includes('\x1b[2mType something.'), 'the capture draws it dim');
  assert.deepEqual(freeTextField(focused), { focused: true, typed: '', ...pt });
  for (const sgr of ['38;2;102;102;102', '90', '0']) {
    assert.deepEqual(freeTextField(focused.replace('\x1b[2mType something.', `\x1b[${sgr}mType something.`)), { focused: true, typed: 'Type something.', ...pt }, sgr);
  }
  assert.deepEqual(freeTextField(readFileSync(`${DIR}ask-single-pt-type-focused.txt`, 'utf8')), { focused: true, typed: 'Type something.', ...pt }, 'no colour at all');
  // Unfocused, the row shows its label whatever the theme: nothing is typed into it from there.
  assert.deepEqual(freeTextField(readFileSync(`${DIR}ask-single-pt.txt`, 'utf8')), { focused: false, typed: '', ...pt });
});

test('freeTextField tells the focused empty field, a typed draft and an unfocused field apart, with its question', () => {
  const pt = { question: 'Qual cor você prefere?', options: PT };
  assert.deepEqual(freeTextField(screen('ask-single-pt-type-focused')), { focused: true, typed: '', ...pt });
  assert.deepEqual(freeTextField(screen('ask-single-pt-typed')), { focused: true, typed: 'Magenta please', ...pt });
  assert.deepEqual(freeTextField(screen('ask-single-pt')), { focused: false, typed: '', ...pt });
  assert.equal(freeTextField(screen('bash-short')), undefined);
  assert.equal(freeTextField(screen('ask-two')), undefined);
});
