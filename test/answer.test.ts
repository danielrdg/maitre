import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWER_CONFIRM_MS, ANSWER_POLL_MS, MAYBE_NOT, NO_MATCH, TYPED_NOT_SENT, answerRoom } from '../src/answer.js';
import { takeClosing, releaseClosing } from '../src/closing.js';
import type { HookLine } from '../src/events.js';
import { roomDir } from '../src/paths.js';
import { openRoom } from '../src/room-open.js';
import { ownState, type RoomState } from '../src/room-state.js';
import { readRoom, type RoomRecord } from '../src/rooms.js';
import { herdrSandbox, type FakeReact, type HerdrSandbox } from './herdr-sandbox.js';
import { LONG, SHORT } from './prompt-blocks.js';

const DIR = fileURLToPath(new URL('../../test/fixtures/prompts/', import.meta.url));
const screen = (name: string): string => readFileSync(`${DIR}${name}.ansi`, 'utf8');
const FAST = { trustTimeoutMs: 120_000, pollMs: 10 };
const QUICK = { confirmMs: 1_500, pollMs: 20, stepMs: 1_000 };
const PANE = 'w1:p1';
const ID = 'toolu_1';

let sb: HerdrSandbox;
beforeEach(() => {
  sb = herdrSandbox();
});
afterEach(() => sb.restore());

const BASH_SHORT = { command: 'touch hello.txt', description: 'Create empty hello.txt in current directory' };
const BASH_LONG = {
  command: 'for i in 1 2 3 4 5 6; do\n  mkdir -p "dir-$i"\n  echo "line $i" > "dir-$i/note.txt"\ndone\nprintf "%s\\n" "first line"\ncat dir-*/note.txt | sort | uniq -c',
  description: 'Create six dirs',
};
const colours = (third = 'Blue') => ({
  questions: [
    {
      question: 'Which colour do you prefer?',
      header: 'Colour',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'A warm, bold colour.' },
        { label: 'Green', description: 'A natural, calming colour.' },
        { label: third, description: 'A cool, steady colour.' },
      ],
    },
  ],
});
// What the room's Claude wrote for the ask-single-pt captures.
const portuguese = () => {
  const q = colours();
  q.questions[0]!.question = 'Qual cor você prefere?';
  for (const [i, d] of ['Vermelho: cor quente e intensa.', 'Verde: cor associada a natureza e calma.', 'Azul: cor fria e serena.'].entries()) q.questions[0]!.options[i]!.description = d;
  return q;
};
// The same screen in another theme: its descriptions and digits in another colour than the dark theme's grey.
const THEMES = { 'another RGB': '38;2;102;102;102', 'SGR 90': '90' };
const themed = (name: string, sgr: string): string => screen(name).replaceAll('38;2;153;153;153', sgr);

function line(event: string, extra: Partial<HookLine>): HookLine {
  return { v: 1, ts: Date.now(), room: 'x', session: 's1', event, ...extra };
}

function append(...lines: HookLine[]): void {
  mkdirSync(roomDir('x'), { recursive: true });
  for (const l of lines) appendFileSync(join(roomDir('x'), 'events.jsonl'), JSON.stringify(l) + '\n');
}

function events(): HookLine[] {
  const file = join(roomDir('x'), 'events.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as HookLine) : [];
}

function state(): RoomState | undefined {
  return ownState(events());
}

// A room blocked on `tool` with `input`, its tab showing `fixture`; `react` says what each key does.
async function blocked(tool: string, input: unknown, fixture: string, react: Record<string, FakeReact> = {}, extra: Partial<HookLine> = {}): Promise<RoomRecord> {
  const rec = await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  append(line('PreToolUse', { tool, tool_use_id: ID, input }), line('PermissionRequest', { tool, input, ...extra }));
  setPane({ agent: 'blocked', screen: screen(fixture), react });
  return rec;
}

function setPane(patch: Record<string, unknown>): void {
  const s = sb.state();
  Object.assign(s.panes[PANE]!, patch);
  sb.setState(s);
}

const sent = () => sb.calls().filter((c) => (c[0] === 'agent' && c[1] === 'send-keys') || (c[0] === 'pane' && c[1] === 'send-text'));
const keys = () => sent().map((c) => (c[1] === 'send-text' ? `text:${c[3]}` : c.slice(3).join(' ')));
const answered = () => events().filter((l) => l.event === 'MaitreAnswered');
const hook = (tool: string, input: unknown, event = 'PostToolUse') => ({ hook_event_name: event, session_id: 's1', tool_name: tool, tool_use_id: ID, tool_input: input, tool_response: {} });
const gone = (fixture: string, agent = 'idle'): FakeReact => ({ agent, screen: screen(fixture) });
const refused = { ok: false, reason: NO_MATCH, needsYou: true };

test('the confirmation waits 10 s, polling every 200 ms', () => {
  assert.equal(ANSWER_CONFIRM_MS, 10_000);
  assert.equal(ANSWER_POLL_MS, 200);
});

test('an answer for another toolUseId is refused, sending nothing', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': gone('bash-short-after-no') });
  assert.deepEqual(await answerRoom('x', { toolUseId: 'toolu_other', choice: 'yes-once' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
  assert.deepEqual(answered(), []);
});

test('a room herdr calls idle is refused, sending nothing', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short');
  setPane({ agent: 'idle' });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK), refused);
  setPane({ agent: 'working' });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('option labels on screen that differ from the block are refused, sending nothing', async () => {
  await blocked('AskUserQuestion', colours('Yellow'), 'ask-single');
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('another question on screen than the block is refused, sending nothing', async () => {
  await blocked('AskUserQuestion', colours(), 'ask-single-pt');
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('a permission whose tool differs from the screen is refused, sending nothing', async () => {
  const rec = await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  // A Write of the very file the Edit box on screen names.
  const input = { file_path: join(rec.dir, 'note.txt'), content: 'banana' };
  append(line('PreToolUse', { tool: 'Write', tool_use_id: ID, input }), line('PermissionRequest', { tool: 'Write', input }));
  setPane({ agent: 'blocked', screen: screen('edit') });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('a Bash command on screen other than the block\'s is refused (the room moved to another prompt)', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-long');
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('an overlay or a screen that is no prompt is refused, sending nothing', async () => {
  for (const s of ['idle-suggestion', 'edit-amend', 'ask-single-pt-type-focused', 'ask-single-pt-typed']) {
    await blocked('AskUserQuestion', portuguese(), 'ask-single-pt');
    setPane({ screen: screen(s) });
    assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK), refused, s);
    assert.deepEqual(sent(), [], s);
    sb.restore();
    sb = herdrSandbox();
  }
});

test('an option is answered with exactly its digit, confirmed by its PostToolUse', async () => {
  const input = colours();
  await blocked('AskUserQuestion', input, 'ask-single', { '2': { hook: hook('AskUserQuestion', input) } });
  const r = await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['2']);
  assert.deepEqual(sent()[0]!.slice(2, 3), [PANE]);
  const a = answered();
  assert.equal(a.length, 1);
  assert.deepEqual({ tool_use_id: a[0]!.tool_use_id, kind: a[0]!.kind, choice: a[0]!.choice }, { tool_use_id: ID, kind: 'question', choice: 'Green' });
  assert.equal(state()?.block, undefined);
});

for (const [theme, sgr] of Object.entries(THEMES)) {
  test(`an option is answered with its digit in a theme whose descriptions are not the dark grey (${theme})`, async () => {
    const input = colours();
    await blocked('AskUserQuestion', input, 'ask-single', { '2': { hook: hook('AskUserQuestion', input) } });
    setPane({ screen: themed('ask-single', sgr) });
    const r = await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(keys(), ['2']);
  });

  test(`free text is typed and sent in a theme whose descriptions are not the dark grey (${theme})`, async () => {
    const input = portuguese();
    await blocked('AskUserQuestion', input, 'ask-single-pt', {
      '4': { screen: themed('ask-single-pt-type-focused', sgr) },
      text: { screen: themed('ask-single-pt-typed', sgr) },
      enter: { agent: 'working', screen: screen('bash-sleep-running'), hook: hook('AskUserQuestion', input) },
    });
    setPane({ screen: themed('ask-single-pt', sgr) });
    const r = await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(keys(), ['4', 'text:Magenta please', 'enter']);
  });
}

test("free text in a theme that draws the focused field's label in a colour, not dim, stops after the focus key", async () => {
  const input = portuguese();
  const undimmed = screen('ask-single-pt-type-focused').replace('\x1b[2mType something.', '\x1b[38;2;102;102;102mType something.');
  await blocked('AskUserQuestion', input, 'ask-single-pt', {
    '4': { screen: undimmed },
    text: { screen: screen('ask-single-pt-typed') },
    enter: { agent: 'working', screen: screen('bash-sleep-running'), hook: hook('AskUserQuestion', input) },
  });
  const r = await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK);
  assert.deepEqual(r, { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(keys(), ['4'], 'it may be a draft: nothing is typed after it');
});

test('a draft that reads exactly "Type something." is never typed into', async () => {
  const input = portuguese();
  const draft = screen('ask-single-pt-type-focused').replace('\x1b[2mType something.', 'Type something.');
  await blocked('AskUserQuestion', input, 'ask-single-pt', {
    '4': { screen: draft },
    text: { screen: screen('ask-single-pt-typed').replace('Magenta please', 'Type something.Magenta please') },
  });
  const r = await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK);
  assert.deepEqual(r, { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(keys(), ['4']);
});

test('free text that is exactly "Type something." is typed, read back undimmed and sent', async () => {
  const input = portuguese();
  await blocked('AskUserQuestion', input, 'ask-single-pt', {
    '4': { screen: screen('ask-single-pt-type-focused') },
    text: { screen: screen('ask-single-pt-typed').replace('Magenta please', 'Type something.') },
    enter: { agent: 'working', screen: screen('bash-sleep-running'), hook: hook('AskUserQuestion', input) },
  });
  const r = await answerRoom('x', { toolUseId: ID, text: 'Type something.' }, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['4', 'text:Type something.', 'enter']);
});

test('an option is answered from a screen with no colour at all', async () => {
  const input = colours();
  await blocked('AskUserQuestion', input, 'ask-single', { '2': { hook: hook('AskUserQuestion', input) } });
  setPane({ screen: readFileSync(`${DIR}ask-single.txt`, 'utf8') });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['2']);
});

test("descriptions on screen that differ from the block's are refused, sending nothing", async () => {
  await blocked('AskUserQuestion', colours(), 'ask-single-pt');
  setPane({ screen: screen('ask-single-pt').replace('Qual cor você prefere?', 'Which colour do you prefer?') });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK), refused);
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('a label on screen longer than the block\'s, wrapped onto the next row, is refused', async () => {
  const input = colours();
  await blocked('AskUserQuestion', input, 'ask-single', { '1': { hook: hook('AskUserQuestion', input) } });
  // "Red" then a row "Alert": the screen's option is "Red Alert", whatever colour either row has.
  for (const s of [screen('ask-single'), themed('ask-single', '90')]) {
    setPane({ screen: s.replace(/(Red\x1b\[0m\r\n)/, '$1     Alert\r\n') });
    assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Red' }, process.env, QUICK), refused);
  }
  assert.deepEqual(sent(), []);
});

test('a label wrapped onto a second row is refused, sending nothing: that row could be a description', async () => {
  const input = colours();
  const head = `Green, ${'the colour of a field in spring '.repeat(2)}and of wet moss`;
  input.questions[0]!.options[1]!.label = `${head} long label`;
  await blocked('AskUserQuestion', input, 'ask-single', { '2': { hook: hook('AskUserQuestion', input) } });
  setPane({ screen: themed('ask-single', '90').replace(/(2\.\x1b\[0m )Green\r\n/, `$1${head}\r\n     long label\r\n`) });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: input.questions[0]!.options[1]!.label }, process.env, QUICK), refused);
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Red' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('"Red" over "wine" answers a block whose option is Red with that description, never one labelled "Red wine"', async () => {
  const draw = (s: string) => s.replace(/(\x1b\[38;2;177;185;249m)Red(\x1b\[0m\r\n {5}\x1b\[0m\x1b\[38;2;153;153;153m)A warm, bold colour\./, '$1Red$2wine');
  const wine = colours();
  wine.questions[0]!.options[0] = { label: 'Red wine', description: '' };
  await blocked('AskUserQuestion', wine, 'ask-single');
  setPane({ screen: draw(screen('ask-single')) });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Red wine' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
  sb.restore();
  sb = herdrSandbox();
  const red = colours();
  red.questions[0]!.options[0] = { label: 'Red', description: 'wine' };
  await blocked('AskUserQuestion', red, 'ask-single', { '1': { hook: hook('AskUserQuestion', red) } });
  setPane({ screen: draw(screen('ask-single')) });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'Red' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['1']);
});

test("a description drawn without the room's markdown marks, and cut short with …, still matches", async () => {
  const input = colours();
  input.questions[0]!.options[1]!.description = 'A **natural**, `calming` colour that goes on long enough to be cut.';
  await blocked('AskUserQuestion', input, 'ask-single', { '2': { hook: hook('AskUserQuestion', input) } });
  setPane({ screen: screen('ask-single').replace('A natural, calming colour.', 'A natural, calming colour that goes…') });
  const r = await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['2']);
});

test('a question whose text, labels or descriptions hold hidden or bidi characters is refused before any key', async () => {
  const cases: [string, (q: ReturnType<typeof colours>) => void][] = [
    ['a label', (q) => void (q.questions[0]!.options[1]!.label = 'Gr\u200been')],
    ['a reversed label', (q) => void (q.questions[0]!.options[2]!.label = '\u202eeulB')],
    ['a description', (q) => void (q.questions[0]!.options[0]!.description = 'A warm\u2066, bold colour.')],
    ['the question', (q) => void (q.questions[0]!.question = 'Which colour\u200f do you prefer?')],
    ['two labels told apart only by a joiner', (q) => {
      q.questions[0]!.options[0]!.label = '\u{1F44D}\u200d\u{1F44D}';
      q.questions[0]!.options[1]!.label = '\u{1F44D}\u{1F44D}';
    }],
  ];
  for (const [name, spoil] of cases) {
    const input = colours();
    spoil(input);
    await blocked('AskUserQuestion', input, 'ask-single', { '2': { hook: hook('AskUserQuestion', input) } });
    for (const a of [{ choice: input.questions[0]!.options[1]!.label }, { text: 'Magenta' }]) {
      const r = await answerRoom('x', { toolUseId: ID, ...a }, process.env, QUICK);
      assert.deepEqual(r, { ok: false, reason: 'this question holds hidden or control characters; answer in the tab', needsYou: true }, name);
    }
    assert.deepEqual(sent(), [], name);
    sb.restore();
    sb = herdrSandbox();
  }
});

test('yes-once sends the digit of the plain Yes row', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': gone('bash-sleep-running', 'working') });
  const r = await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['1']);
  assert.equal(answered()[0]!.choice, 'yes-once');
  assert.equal(answered()[0]!.kind, 'permission');
});

test('no sends the digit of the row labelled No, which moves with the option count', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': gone('bash-short-after-no') });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['4']);
  assert.equal(answered()[0]!.choice, 'no');
  assert.equal(state()?.state, 'ready', 'a denial from the lounge rests the room');

  sb.restore();
  sb = herdrSandbox();
  await blocked('Bash', BASH_LONG, 'bash-long', { '3': gone('bash-long-after-no') });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['3']);
});

test('a Bash command holding an invisible character still matches its screen, filtered alike', async () => {
  const command = 'touch he\u200bllo.txt';
  await blocked('Bash', { ...BASH_SHORT, command }, 'bash-short', { '4': gone('bash-short-after-no') });
  setPane({ screen: screen('bash-short').replace(' touch hello.txt\r', ` ${command}\r`) });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['4']);
});

test('an Edit is matched by its file, shown relative to the room\'s folder', async () => {
  const rec = await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  const input = { file_path: join(rec.dir, 'note.txt'), old_string: 'apple', new_string: 'banana' };
  append(line('PreToolUse', { tool: 'Edit', tool_use_id: ID, input }), line('PermissionRequest', { tool: 'Edit', input }));
  setPane({ agent: 'blocked', screen: screen('edit'), react: { '3': gone('write-after-esc') } });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['3']);
});

test('an Edit of another file than the one on screen is refused', async () => {
  const rec = await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  const input = { file_path: join(rec.dir, 'sub', 'note.txt'), old_string: 'apple', new_string: 'banana' };
  append(line('PreToolUse', { tool: 'Edit', tool_use_id: ID, input }), line('PermissionRequest', { tool: 'Edit', input }));
  setPane({ agent: 'blocked', screen: screen('edit') });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

test('free text sends the digit of Type something., then the text as one argv item, then Enter', async () => {
  const input = portuguese();
  await blocked('AskUserQuestion', input, 'ask-single-pt', {
    '4': { screen: screen('ask-single-pt-type-focused') },
    text: { screen: screen('ask-single-pt-typed') },
    enter: { agent: 'working', screen: screen('bash-sleep-running'), hook: hook('AskUserQuestion', input) },
  });
  const r = await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['4', 'text:Magenta please', 'enter']);
  assert.deepEqual(sent()[1], ['pane', 'send-text', PANE, 'Magenta please']);
  const a = answered();
  assert.equal(a[0]!.choice, 'text');
  assert.ok(!JSON.stringify(a).includes('Magenta'), 'the text itself never goes in the line');
});

test('free text whose field never focuses gets no text and no Enter', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt');
  const r = await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK);
  assert.deepEqual(r, { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(keys(), ['4']);
});

test('free text that does not show in the field as sent gets no Enter', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt', {
    '4': { screen: screen('ask-single-pt-type-focused') },
    text: { screen: screen('ask-single-pt-typed') },
  });
  const r = await answerRoom('x', { toolUseId: ID, text: 'Cyan please' }, process.env, QUICK);
  assert.deepEqual(r, { ok: false, reason: TYPED_NOT_SENT, needsYou: true });
  assert.deepEqual(keys(), ['4', 'text:Cyan please']);
});

test('free text that herdr typed before it failed is reported as typed, not sent, with no Enter', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt', {
    '4': { screen: screen('ask-single-pt-type-focused') },
    text: { screen: screen('ask-single-pt-typed') },
  });
  process.env.FAKE_HERDR_SEND_TEXT_FAIL = '1';
  try {
    const r = await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK);
    assert.deepEqual(r, { ok: false, reason: TYPED_NOT_SENT, needsYou: true });
  } finally {
    delete process.env.FAKE_HERDR_SEND_TEXT_FAIL;
  }
  assert.deepEqual(keys(), ['4', 'text:Magenta please']);
});

test('free text with a newline, a control character or a leading dash is refused before any key', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt');
  for (const text of ['two\nlines', 'bell\x07', 'esc\x1b[2J', '-rf', '   ', 'line\u2028sep', 'para\u2029sep', 'bidi\u202eflip', 'zero\u200bwidth', 'isolate\u2066x']) {
    const r = await answerRoom('x', { toolUseId: ID, text }, process.env, QUICK);
    assert.equal(r.ok, false, JSON.stringify(text));
  }
  assert.deepEqual(sent(), []);
});

test('blocked to idle with the prompt gone confirms and appends MaitreAnswered', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': gone('bash-short-after-no') });
  const before = Date.now();
  const r = await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK);
  assert.deepEqual(r, { ok: true, lines: ['x: denied'] });
  const a = answered();
  assert.equal(a.length, 1);
  assert.equal(a[0]!.tool_use_id, ID);
  assert.ok(a[0]!.ts >= before);
});

test('idle with the prompt still on screen does not confirm', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': { agent: 'idle' } });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK), { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(answered(), []);
});

test('still blocked when the wait ends: may not have been delivered', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short');
  const r = await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, { confirmMs: 600, pollMs: 50 });
  assert.deepEqual(r, { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(keys(), ['1']);
  assert.deepEqual(answered(), []);
});

test('a matching PostToolUse confirms while herdr still says blocked', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': { hook: hook('Bash', BASH_SHORT) } });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, true);
  assert.equal(answered().length, 1);
});

test('a PostToolUseFailure with the same id confirms too; one with another id does not', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': { hook: { ...hook('Bash', BASH_SHORT, 'PostToolUseFailure'), tool_use_id: 'toolu_2' } } });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, { confirmMs: 600, pollMs: 50 })).ok, false);
  sb.restore();
  sb = herdrSandbox();
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': { hook: hook('Bash', BASH_SHORT, 'PostToolUseFailure') } });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, true);
});

test('a truncated permission refuses yes-once, and still takes no', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': gone('bash-short-after-no') }, { input_truncated: true });
  const r = await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.reason, /cut/);
  assert.deepEqual(sent(), []);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['4']);
});

test('a permission takes only yes-once or no; a question only one of its labels or text', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short');
  for (const a of [{ choice: 'Yes' }, { choice: 'always' }, { text: 'hi' }, {}, { choice: 'no', text: 'x' }]) {
    assert.equal((await answerRoom('x', { toolUseId: ID, ...a }, process.env, QUICK)).ok, false, JSON.stringify(a));
  }
  assert.deepEqual(sent(), []);
  sb.restore();
  sb = herdrSandbox();
  await blocked('AskUserQuestion', colours(), 'ask-single');
  for (const a of [{ choice: 'green' }, { choice: 'yes-once' }, {}, { choice: 'Green', text: 'x' }]) {
    assert.equal((await answerRoom('x', { toolUseId: ID, ...a }, process.env, QUICK)).ok, false, JSON.stringify(a));
  }
  assert.deepEqual(sent(), []);
});

test('a multiSelect or multi-question block is refused, to be answered in the terminal', async () => {
  const multi = colours();
  multi.questions[0]!.multiSelect = true;
  await blocked('AskUserQuestion', multi, 'ask-single');
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
  sb.restore();
  sb = herdrSandbox();
  const two = colours();
  two.questions.push({ ...two.questions[0]!, question: 'Which drink?' });
  await blocked('AskUserQuestion', two, 'ask-single');
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'Green' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
});

test('a second answer for the same toolUseId after success is refused, sending nothing more', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': gone('bash-short-after-no') });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  // Even with the same prompt back on screen and herdr blocked again: the block is gone.
  setPane({ agent: 'blocked', screen: screen('bash-short') });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), refused);
  assert.deepEqual(keys(), ['4']);
  assert.equal(answered().length, 1);
});

test('two answers at once for one room: the second is refused at once', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': gone('bash-short-after-no') });
  const first = answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK);
  const second = await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK);
  assert.equal(second.ok, false);
  assert.equal((await first).ok, true);
  assert.deepEqual(keys(), ['4']);
});

test('a room being closed is refused, sending nothing', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short');
  const held = takeClosing('x');
  assert.notEqual(held, 'busy');
  try {
    const r = await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK);
    assert.equal(r.ok, false);
  } finally {
    if (held !== 'busy') releaseClosing('x', held.token);
  }
  assert.deepEqual(sent(), []);
});

test('an unknown room or a bad name is refused', async () => {
  assert.equal((await answerRoom('nope', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, false);
  assert.equal((await answerRoom('../x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
});

const HOOK = fileURLToPath(new URL('../../hooks/maitre-hook.mjs', import.meta.url));

// The room hook itself, as Claude Code runs it: an input over its cap reaches events.jsonl cut.
function viaHook(payload: Record<string, unknown>): void {
  execFileSync(process.execPath, [HOOK], { input: JSON.stringify(payload), env: { ...process.env, MAITRE_ROOM: 'x', MAITRE_HOME: sb.home } });
}

async function blockedViaHook(tool: string, input: unknown, fixture: string, react: Record<string, FakeReact>): Promise<void> {
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  for (const event of ['PreToolUse', 'PermissionRequest']) viaHook({ hook_event_name: event, session_id: 's1', tool_name: tool, tool_use_id: ID, tool_input: input });
  setPane({ agent: 'blocked', screen: screen(fixture), react });
}

test('a Bash command cut by the hook cannot be approved, and can still be denied', async () => {
  await blockedViaHook('Bash', { command: `touch hello.txt ${'x'.repeat(6000)}`, description: 'long' }, 'bash-short', { '4': gone('bash-short-after-no') });
  const b = state()?.block;
  assert.equal(b?.truncated, true, 'the hook cut it');
  assert.equal(b?.toolUseId, ID);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['4']);
});

test('a Write whose content the hook cut cannot be approved, and can still be denied', async () => {
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  const rec = readRoom('x')!;
  const input = { file_path: join(rec.dir, 'poem.txt'), content: 'roses\n'.repeat(1500) };
  for (const event of ['PreToolUse', 'PermissionRequest']) viaHook({ hook_event_name: event, session_id: 's1', tool_name: 'Write', tool_use_id: ID, tool_input: input });
  setPane({ agent: 'blocked', screen: screen('write'), react: { '3': gone('write-after-esc') } });
  assert.equal(state()?.block?.truncated, true, 'the hook cut it');
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['3']);
});

// Fix round 1: the review's probes.

const REAL_LONG = [
  'for i in 1 2 3 4 5 6; do',
  '  mkdir -p "dir-$i"',
  '  echo "line $i" > "dir-$i/note.txt"',
  'done',
  'printf "%s\\n" "first line of a long output that keeps going and going past the width of the pane to see how it wraps"',
  'cat dir-*/note.txt | sort | uniq -c',
].join('\n');
const SEVERAL = { ok: false, reason: 'several prompts are waiting; answer in the tab', needsYou: true };

test('labels equal but for whitespace are refused, never answered with the wrong digit', async () => {
  const input = colours('Login');
  input.questions[0]!.options[1]!.label = 'Log in';
  await blocked('AskUserQuestion', input, 'ask-single', { '2': { hook: hook('AskUserQuestion', input) }, '3': { hook: hook('AskUserQuestion', input) } });
  setPane({ screen: screen('ask-single').replace('2.\x1b[0m Green\r', '2.\x1b[0m Log in\r').replace('3.\x1b[0m Blue\r', '3.\x1b[0m Login\r') });
  for (const choice of ['Login', 'Log in']) assert.equal((await answerRoom('x', { toolUseId: ID, choice }, process.env, QUICK)).ok, false, choice);
  assert.deepEqual(sent(), []);
});

test('yes-once needs the whole command on screen: a shorter one is refused', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': gone('bash-sleep-running', 'working') });
  setPane({ screen: screen('bash-short').replace(' touch hello.txt\r', ' touch hello\r') });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
});

test('yes-once on a multi-line command: the whole box must be the command, not one line more or less', async () => {
  await blocked('Bash', { command: REAL_LONG, description: 'six dirs' }, 'bash-long', { '1': gone('bash-sleep-running', 'working') });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['1']);
  for (const command of [REAL_LONG.split('\n').slice(0, -1).join('\n'), `${REAL_LONG}\nrm -rf dir-*`]) {
    sb.restore();
    sb = herdrSandbox();
    await blocked('Bash', { command, description: 'six dirs' }, 'bash-long', { '1': gone('bash-sleep-running', 'working'), '3': gone('bash-long-after-no') });
    assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false, command);
    assert.deepEqual(sent(), []);
    assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true, 'No keeps the prefix match');
    assert.deepEqual(keys(), ['3']);
  }
});

async function editRoom(tool: 'Edit' | 'Write', input: (dir: string) => Record<string, unknown>, fixture: string, react: Record<string, FakeReact>): Promise<void> {
  const rec = await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  const i = input(rec.dir);
  append(line('PreToolUse', { tool, tool_use_id: ID, input: i }), line('PermissionRequest', { tool, input: i }));
  setPane({ agent: 'blocked', screen: screen(fixture), react });
}

test('yes-once on an Edit needs its new_string in the rows shown', async () => {
  const react = { '1': gone('bash-sleep-running', 'working'), '3': gone('write-after-esc') };
  await editRoom('Edit', (d) => ({ file_path: join(d, 'note.txt'), old_string: 'apple', new_string: 'banana' }), 'edit', react);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['1']);
  sb.restore();
  sb = herdrSandbox();
  await editRoom('Edit', (d) => ({ file_path: join(d, 'note.txt'), old_string: 'apple', new_string: 'cherry' }), 'edit', react);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
});

test('yes-once on a Write needs the start of its content in the rows shown', async () => {
  const react = { '1': gone('bash-sleep-running', 'working') };
  await editRoom('Write', (d) => ({ file_path: join(d, 'poem.txt'), content: 'roses\nviolets\n' }), 'write', react);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, true);
  sb.restore();
  sb = herdrSandbox();
  await editRoom('Write', (d) => ({ file_path: join(d, 'poem.txt'), content: 'tulips\nviolets\n' }), 'write', react);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
});

test('R47: two prompts waiting (a subagent asked too) refuses every answer', async () => {
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  const other = { command: 'touch other.txt', description: 'other' };
  append(
    line('PreToolUse', { tool: 'Bash', tool_use_id: 'toolu_0', input: other, agent_id: 'sub1' }),
    line('PermissionRequest', { tool: 'Bash', input: other, agent_id: 'sub1' }),
    line('PreToolUse', { tool: 'Bash', tool_use_id: ID, input: BASH_SHORT }),
    line('PermissionRequest', { tool: 'Bash', input: BASH_SHORT }),
  );
  setPane({ agent: 'blocked', screen: screen('bash-short'), react: { '4': gone('bash-short-after-no') } });
  assert.equal(state()?.block?.toolUseId, ID);
  for (const choice of ['no', 'yes-once']) assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice }, process.env, QUICK), SEVERAL);
  assert.deepEqual(sent(), []);
  // Once the other one is answered (its PostToolUse), the room's own prompt can be.
  append(line('PostToolUse', { tool: 'Bash', tool_use_id: 'toolu_0', agent_id: 'sub1' }));
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['4']);
});

test('free text: another question on screen after the type digit gets no text and no Enter', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt', {
    '4': { screen: screen('ask-single-pt-type-focused').replace('Qual cor você prefere?', 'Qual fruta você prefere?') },
    text: { screen: screen('ask-single-pt-typed') },
  });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK), { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(keys(), ['4']);
});

test('free text: another question on screen after the text gets no Enter', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt', {
    '4': { screen: screen('ask-single-pt-type-focused') },
    text: { screen: screen('ask-single-pt-typed').replace('Qual cor você prefere?', 'Qual fruta você prefere?') },
  });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK), { ok: false, reason: TYPED_NOT_SENT, needsYou: true });
  assert.deepEqual(keys(), ['4', 'text:Magenta please']);
});

test('free text: herdr no longer blocked after the digit gets no text, after the text no Enter', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt', { '4': { agent: 'idle', screen: screen('ask-single-pt-type-focused') } });
  assert.equal((await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK)).ok, false);
  assert.deepEqual(keys(), ['4']);
  sb.restore();
  sb = herdrSandbox();
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt', {
    '4': { screen: screen('ask-single-pt-type-focused') },
    text: { agent: 'working', screen: screen('ask-single-pt-typed') },
  });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK), { ok: false, reason: TYPED_NOT_SENT, needsYou: true });
  assert.deepEqual(keys(), ['4', 'text:Magenta please']);
});

test('free text: a hook line naming another block after the digit gets no text', async () => {
  await blocked('AskUserQuestion', portuguese(), 'ask-single-pt', { '4': { screen: screen('ask-single-pt-type-focused'), hook: { hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'AskUserQuestion', tool_use_id: ID, tool_input: portuguese(), tool_response: {} } } });
  // Its own PostToolUse after the digit: the block is gone, so nothing more is typed.
  const r = await answerRoom('x', { toolUseId: ID, text: 'Magenta please' }, process.env, QUICK);
  assert.equal(r.ok, false);
  assert.deepEqual(keys(), ['4']);
});

test('yes-once is not confirmed by idle alone: the user may have pressed No in the tab', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '1': gone('bash-short-after-no') });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK), { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(answered(), []);
});

test('herdr still blocked with no prompt on screen does not confirm', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': { screen: screen('bash-short-after-no') } });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(answered(), []);
});

test('a box still on screen, even one not answerable here, is not a prompt gone', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': { agent: 'idle', screen: screen('ask-multi') } });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), { ok: false, reason: MAYBE_NOT, needsYou: true });
});

test('an exception after the key answers may not have been delivered', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': { agent: 'blocked' } });
  const file = join(roomDir('x'), 'events.jsonl');
  const dir = join(sb.dir, 'not-a-file');
  mkdirSync(dir);
  // Right after the key the events file becomes a directory: reading it throws.
  process.env.FAKE_HERDR_THEN_agent_send_keys = JSON.stringify({ after: 1, moves: [[file, `${file}.bak`], [dir, file]] });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), { ok: false, reason: MAYBE_NOT, needsYou: true });
  assert.deepEqual(keys(), ['4']);
});

test('a hook line between the screen read and the key refuses the key', async () => {
  await blocked('Bash', BASH_SHORT, 'bash-short', { '4': gone('bash-short-after-no') });
  const file = join(roomDir('x'), 'events.jsonl');
  const next = { command: 'touch next.txt', description: 'next' };
  const swapped = join(sb.dir, 'events-next.jsonl');
  const extra = [line('PostToolUse', { tool: 'Bash', tool_use_id: ID }), line('PreToolUse', { tool: 'Bash', tool_use_id: 'toolu_2', input: next }), line('PermissionRequest', { tool: 'Bash', input: next })];
  writeFileSync(swapped, readFileSync(file, 'utf8') + extra.map((l) => JSON.stringify(l) + '\n').join(''));
  process.env.FAKE_HERDR_THEN_pane_read = JSON.stringify({ after: 1, moves: [[swapped, file]] });
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), refused);
  assert.deepEqual(sent(), []);
});

// Fix round 2.

// The screen with `row` inserted right after the last row containing `after` (the box is at the bottom).
function insertRow(s: string, after: string, row: string): string {
  const r = s.split('\n');
  let at = r.length - 1;
  while (at >= 0 && !r[at]!.includes(after)) at--;
  assert.ok(at >= 0, after);
  return [...r.slice(0, at + 1), row, ...r.slice(at + 1)].join('\n');
}

const WRITE_BLANK = insertRow(screen('write'), 'roses', ' \x1b[0m\x1b[2m 2 \x1b[0m\r').replace(' 2 \x1b[0mviolets\r', ' 3 \x1b[0mviolets\r');
const EDIT_BLANK = insertRow(screen('edit'), 'first line', '\x1b[0m\x1b[2m 2  \x1b[0m\r');
const EDIT_EXTRA = insertRow(screen('edit'), 'fruit: banana', '\x1b[0m\x1b[38;2;80;200;80m\x1b[48;2;2;40;0m 3 +\x1b[0m\x1b[38;2;248;248;242m\x1b[48;2;2;40;0mrm -rf ~\x1b[0m\r');
const APPROVED = { '1': gone('bash-sleep-running', 'working'), '3': gone('write-after-esc') };

test('a Write with a blank line is approved: a bare line number is an empty line', async () => {
  await editRoom('Write', (d) => ({ file_path: join(d, 'poem.txt'), content: 'roses\n\nviolets\n' }), 'write', APPROVED);
  setPane({ screen: WRITE_BLANK });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['1']);
});

test('an Edit with a blank context row is approved', async () => {
  await editRoom('Edit', (d) => ({ file_path: join(d, 'note.txt'), old_string: 'apple', new_string: 'banana' }), 'edit', APPROVED);
  setPane({ screen: EDIT_BLANK });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['1']);
});

test('a Write is approved only when the rows shown are its whole content', async () => {
  await editRoom('Write', (d) => ({ file_path: join(d, 'poem.txt'), content: 'roses\nviolets\nlilies\n' }), 'write', APPROVED);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['3']);
});

test('an Edit whose diff shows a changed row outside its old or new text is not approved', async () => {
  await editRoom('Edit', (d) => ({ file_path: join(d, 'note.txt'), old_string: 'apple', new_string: 'banana' }), 'edit', APPROVED);
  setPane({ screen: EDIT_EXTRA });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
  setPane({ screen: insertRow(screen('edit'), 'fruit: apple', '\x1b[0m\x1b[38;2;220;90;90m\x1b[48;2;61;1;0m 3 -\x1b[0mkeep me\r') });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'yes-once' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
  setPane({ screen: EDIT_EXTRA });
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
});

test("another session's prompt under the room's marker (its tab may show it) counts as a second prompt, until it ends", async () => {
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  const other = { command: 'touch other.txt', description: 'other' };
  append(
    line('PreToolUse', { tool: 'Bash', tool_use_id: ID, input: BASH_SHORT }),
    line('PermissionRequest', { tool: 'Bash', input: BASH_SHORT }),
    line('PreToolUse', { session: 'bg', tool: 'Bash', tool_use_id: 'toolu_bg', input: other, outside: true }),
    line('PermissionRequest', { session: 'bg', tool: 'Bash', input: other, outside: true }),
  );
  setPane({ agent: 'blocked', screen: screen('bash-short'), react: { '4': gone('bash-short-after-no') } });
  assert.equal(state()?.block?.toolUseId, ID, "the room's own block is still the one the lounge answers");
  assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK), SEVERAL);
  assert.deepEqual(sent(), []);
  append(line('SessionEnd', { session: 'bg', outside: true }));
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'no' }, process.env, QUICK)).ok, true);
  assert.deepEqual(keys(), ['4']);
});

test("a question another session under the room's marker asks is never answered as the room's", async () => {
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'do it' }, process.env, FAST);
  const ask = { questions: [{ question: 'Clean up?', options: [{ label: 'A' }, { label: 'B' }] }] };
  append(
    line('UserPromptSubmit', { prompt: 'go' }),
    line('PreToolUse', { session: 'bg', tool: 'AskUserQuestion', tool_use_id: ID, input: ask, outside: true }),
    line('PermissionRequest', { session: 'bg', tool: 'AskUserQuestion', input: ask, outside: true }),
  );
  assert.equal((await answerRoom('x', { toolUseId: ID, choice: 'A' }, process.env, QUICK)).ok, false);
  assert.deepEqual(sent(), []);
});

for (const fixture of ['ask-cc21337-long-90x50', 'ask-cc21337-long-90x24', 'ask-cc21339-long-90x50', 'ask-cc21339-long-60x60', 'ask-cc21337-long-80x24', 'ask-cc21339-long-80x22']) {
  test(`a long question is answered with its option's digit (${fixture})`, async () => {
    const input = { questions: [LONG] };
    await blocked('AskUserQuestion', input, fixture, { '4': { hook: hook('AskUserQuestion', input) } });
    const r = await answerRoom('x', { toolUseId: ID, choice: 'Pausar até resolver disco/CI' }, process.env, QUICK);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(keys(), ['4']);
  });
}

for (const [name, input, fixture] of [
  ['another question in the 2.1.339 layout', { questions: [{ ...LONG, question: 'Outra pergunta?' }] }, 'ask-cc21339-long-90x50'],
  ['another question under the bar', { questions: [{ ...LONG, question: 'Outra pergunta?' }] }, 'ask-cc21337-long-90x50'],
  ['other options in the 2.1.339 layout', { questions: [{ ...LONG, options: [...LONG.options].reverse() }] }, 'ask-cc21339-long-90x50'],
  ['a dialog scrolled past its question', { questions: [LONG] }, 'ask-cc21339-long-90x16'],
] as const) {
  test(`refused, sending nothing: ${name}`, async () => {
    await blocked('AskUserQuestion', input, fixture);
    assert.deepEqual(await answerRoom('x', { toolUseId: ID, choice: 'Pausar até resolver disco/CI' }, process.env, QUICK), refused);
    assert.deepEqual(sent(), []);
  });
}

for (const v of ['21337', '21339']) {
  test(`free text goes through the field as ${v} draws it`, async () => {
    const input = { questions: [SHORT] };
    await blocked('AskUserQuestion', input, `ask-cc${v}-short-90x40`, {
      '3': { screen: screen(`ask-cc${v}-short-focused-90x40`) },
      text: { screen: screen(`ask-cc${v}-short-typed-90x40`) },
      enter: { agent: 'working', screen: screen('bash-sleep-running'), hook: hook('AskUserQuestion', input) },
    });
    const r = await answerRoom('x', { toolUseId: ID, text: 'roxo, por favor' }, process.env, QUICK);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(keys(), ['3', 'text:roxo, por favor', 'enter']);
  });
}
