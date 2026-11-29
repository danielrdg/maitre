import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { freeTextField, promptShown, readPrompt, sameOptions, showsOption } from '../src/prompt-screen.js';

const DIR = fileURLToPath(new URL('../../test/fixtures/prompts/', import.meta.url));
const screen = (name: string): string => readFileSync(`${DIR}${name}.ansi`, 'utf8');

// The option groups as drawn: the label's row, then the rows under it. Which rows are the label is decided
// against the block's own label and description (sameOptions), never by colour.
const COLOURS = [
  { digit: '1', rows: ['Red', 'A warm, bold colour.'] },
  { digit: '2', rows: ['Green', 'A natural, calming colour.'] },
  { digit: '3', rows: ['Blue', 'A cool, steady colour.'] },
];
const PT = [
  { digit: '1', rows: ['Red', 'Vermelho: cor quente e intensa.'] },
  { digit: '2', rows: ['Green', 'Verde: cor associada a natureza e calma.'] },
  { digit: '3', rows: ['Blue', 'Azul: cor fria e serena.'] },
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

test('every captured screen has an expectation', () => {
  const names = readdirSync(DIR).filter((f) => f.endsWith('.ansi')).map((f) => f.slice(0, -'.ansi'.length)).sort();
  assert.equal(names.length, 25);
  assert.deepEqual(names, Object.keys(EXPECTED).sort());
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

test('an option matches its label alone, or its label and description; anything else does not', () => {
  const red = { label: 'Red', description: 'A warm, bold colour.' };
  assert.ok(showsOption(['Red'], red), 'no description drawn');
  assert.ok(showsOption(['Red'], { label: 'Red' }));
  assert.ok(showsOption(['Red', 'A warm, bold', 'colour.'], red), 'a wrapped description');
  assert.ok(!showsOption(['Red', 'A warm'], red), 'half a description');
  assert.ok(!showsOption(['Red', 'Alert', 'A warm, bold colour.'], red), 'a longer label is another option');
  assert.ok(!showsOption(['Red', 'Alert'], { label: 'Red', description: 'A warm, bold colour.' }));
  assert.ok(!showsOption(['Red Alert'], red), 'one row holding more than the label');
  assert.ok(!showsOption(['Re'], red));
  assert.ok(!showsOption([], red));
  assert.ok(!showsOption(['Red'], { label: '' }));
  assert.ok(!showsOption(['Red', 'A warm, bold colour.', 'More.'], red));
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

test('a wrapped question label matches its block label, with its description under it', () => {
  const s = screen('ask-single').replace(
    /( {2}\x1b\[0m\x1b\[38;2;153;153;153m2\.\x1b\[0m )Green\r\n/,
    '$1Green, the colour of a\r\n     long label\r\n',
  );
  assert.notEqual(s, screen('ask-single'), 'the fixture changed');
  const options = optionsOf(s);
  assert.deepEqual(options[1], { digit: '2', rows: ['Green, the colour of a', 'long label', 'A natural, calming colour.'] });
  const wrapped = [BLOCK[0]!, { ...BLOCK[1]!, label: 'Green, the colour of a long label' }, BLOCK[2]!];
  assert.ok(sameOptions(options, wrapped));
  assert.ok(!sameOptions(options, BLOCK), 'the shorter label is not this option');
  assert.ok(!sameOptions(options, [BLOCK[0]!, { ...BLOCK[1]!, label: 'Green, the colour of a' }, BLOCK[2]!]), 'nor half of it');
  // Recoloured, it still matches: the label is told from its description by their text.
  for (const sgr of ['38;2;102;102;102', '90']) assert.ok(sameOptions(optionsOf(s.replaceAll('38;2;153;153;153', sgr)), wrapped), sgr);
});

test('freeTextField tells the focused empty field, a typed draft and an unfocused field apart, with its question', () => {
  const pt = { question: 'Qual cor você prefere?', options: PT };
  assert.deepEqual(freeTextField(screen('ask-single-pt-type-focused')), { focused: true, typed: '', ...pt });
  assert.deepEqual(freeTextField(screen('ask-single-pt-typed')), { focused: true, typed: 'Magenta please', ...pt });
  assert.deepEqual(freeTextField(screen('ask-single-pt')), { focused: false, typed: '', ...pt });
  assert.equal(freeTextField(screen('bash-short')), undefined);
  assert.equal(freeTextField(screen('ask-two')), undefined);
});
