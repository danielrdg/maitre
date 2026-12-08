import { isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isClosing } from './closing.js';
import { ANSWERED_EVENT, type HookLine } from './events.js';
import { backendFor, handleOf, type RoomBackend, type RoomHandle } from './room-backend.js';
import { roomSlug, sleep } from './paths.js';
import { shownText } from './pending.js';
import { freeTextField, promptShown, readPrompt, sameOptions, showsOption, type Prompt, type ShownOption } from './prompt-screen.js';
import { fileSize, isRecord, linesSince, probeRoom, readEventsTail, roomEventsFile } from './room-open.js';
import { blockHidden, newRun, ownState, type Block } from './room-state.js';
import { readRoom, type RoomRecord } from './rooms.js';
import { appendRoomLine } from './status.js';
import { DEFAULT_DENY, DELIVER_MS, answerOptions, roomKey, type DecisionBoard, type SessionDecision } from './session-decisions.js';
import { safeBody, unsafeLine } from './text.js';

export const ANSWER_CONFIRM_MS = 10_000;
export const ANSWER_POLL_MS = 200;
// How long the free-text field gets to show it is focused, then to show the text.
const STEP_MS = 3_000;
const TEXT_MAX = 2_000;
const SHOWN = 80;
export const NO_MATCH = 'could not match the prompt on screen; answer in the tab';
export const MAYBE_NOT = 'may not have been delivered; check the room';
export const TYPED_NOT_SENT = "your text is typed in the room's field but not sent; check the room";
export const NOT_WAITING = 'the room is not waiting for an answer from here; answer in its window';
export const IN_WINDOW = 'this one is answered in the room\'s window';
export const SEVERAL = 'several prompts are waiting; answer in the tab';
export const HIDDEN_QUESTION = 'this question holds hidden or control characters; answer in the tab';

export interface Answer {
  toolUseId: string;
  choice?: string;
  text?: string;
}

export type AnswerResult = { ok: true; lines: string[] } | { ok: false; reason: string; needsYou: true };

export interface AnswerDeps {
  confirmMs?: number;
  pollMs?: number;
  stepMs?: number;
}

const ANSWERABLE = new Set(['Bash', 'Edit', 'Write']);
const DETAIL_MAX = 200;
const MAX_PENDING = 50;

// The board the hooks of rooms that cannot be typed into wait on: the lounge's, set with its hook routes.
let hookBoard: DecisionBoard | undefined;
export function answerThrough(board: DecisionBoard): void {
  hookBoard = board;
}

// Rooms with an answer on its way, in this process (the lounge sends every answer).
const answering = new Set<string>();

const refuse = (reason: string): AnswerResult => ({ ok: false, reason, needsYou: true });
const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();
const bare = (s: string): string => s.replace(/\s+/g, '');
const freeText = (p: Plan): p is Extract<Plan, { text: string }> => 'text' in p;
// Screen text as the block holds outside text: filtered alike, whitespace (and so wrapping) ignored.
const seen = (s: string): string => bare(safeBody(s));

// What to send and what it is recorded as, once the block allows the answer.
type Plan =
  | { kind: 'question'; choice: string; index: number }
  | { kind: 'question'; choice: 'text'; text: string }
  | { kind: 'permission'; choice: 'yes-once' | 'no' };

function plan(block: Block, a: Answer): Plan | string {
  if (block.kind === 'question') {
    const qs = block.questions ?? [];
    if (qs.length !== 1 || qs[0]!.multiSelect === true) return "this question takes several answers; answer it in the room's terminal";
    if (blockHidden(block)) return HIDDEN_QUESTION;
    if ((a.choice === undefined) === (a.text === undefined)) return 'answer with one option or with text';
    if (a.choice !== undefined) {
      const labels = qs[0]!.options.map((o) => bare(o.label));
      // Labels told apart only by whitespace look alike on screen: no digit can be trusted.
      if (new Set(labels).size !== labels.length) return NO_MATCH;
      const index = qs[0]!.options.findIndex((o) => o.label === a.choice);
      return index < 0 ? 'that is not one of its options' : { kind: 'question', choice: a.choice, index };
    }
    const t = a.text!;
    if (t.trim() === '') return 'nothing to send';
    if (t.length > TEXT_MAX) return `the answer is too long (at most ${TEXT_MAX} characters)`;
    // Unproven through herdr and Claude Code: a newline may submit half the text, and a leading dash may
    // be read as an option by `pane send-text`.
    if (/[\n\r\u2028\u2029]/.test(t)) return 'the answer must be one line; answer in the tab for more';
    if (unsafeLine(t)) return 'the answer holds control, bidi or invisible characters';
    if (t.startsWith('-')) return 'an answer starting with "-" must be typed in the tab';
    return { kind: 'question', choice: 'text', text: t };
  }
  if (!ANSWERABLE.has(block.tool)) return NO_MATCH;
  if (a.text !== undefined || (a.choice !== 'yes-once' && a.choice !== 'no')) return 'a permission takes only "yes-once" or "no"';
  if (a.choice === 'yes-once' && block.truncated === true) return 'its input was cut, so it cannot be approved from here; deny it or answer in the tab';
  return { kind: 'permission', choice: a.choice };
}

export function blockNow(room: string, env: NodeJS.ProcessEnv): Block | undefined {
  const s = ownState(readEventsTail(room, env));
  return s?.state === 'blocked' ? s.block : undefined;
}

// How many permission requests are still open, in every session under the room's marker: the room's tab can
// show another session's prompt (Claude Code switches its view to a background session). Paired with their
// PreToolUse like the reducer does, closed by that tool's end, a denial, maître's answer, the asking agent's turn
// ending, its session starting over or ending, the room's Claude moving to a new session, its exit, or a new run
// of the room starting (another session that died sends no SessionEnd).
export function openRequests(lines: HookLine[]): number {
  let own = '';
  let pending: { id: string; session: string; tool: string; input: unknown; agent?: string }[] = [];
  let open: { id: string; session: string; agent?: string }[] = [];
  let unpaired = 0;
  for (const l of lines) {
    const session = typeof l.session === 'string' ? l.session : '';
    const agent = typeof l.agent_id === 'string' ? l.agent_id : undefined;
    const id = typeof l.tool_use_id === 'string' ? l.tool_use_id : undefined;
    if (l.outside !== true && session !== '' && session !== own) {
      if (own !== '') open = open.filter((o) => o.session !== own);
      own = session;
    }
    const mine = (o: { session: string }) => o.session === session;
    switch (l.event) {
      case 'PreToolUse':
        if (id !== undefined) pending = [...pending, { id, session, tool: l.tool ?? '', input: l.input, ...(agent !== undefined ? { agent } : {}) }].slice(-MAX_PENDING);
        break;
      case 'PermissionRequest': {
        const match = [...pending].reverse().find((p) => mine(p) && p.tool === (l.tool ?? '') && isDeepStrictEqual(p.input, l.input) && !open.some((o) => o.id === p.id));
        open = [...open, match ? { id: match.id, session, ...(match.agent !== undefined ? { agent: match.agent } : {}) } : { id: `?${unpaired++}`, session, ...(agent !== undefined ? { agent } : {}) }];
        break;
      }
      case 'PostToolUse':
      case 'PostToolUseFailure':
      case 'PermissionDenied':
      case ANSWERED_EVENT:
        open = open.filter((o) => o.id !== id);
        break;
      case 'Stop':
      case 'StopFailure':
        if (agent === undefined) open = open.filter((o) => !mine(o) || o.agent !== undefined);
        break;
      case 'UserPromptSubmit':
        if (agent === undefined && l.synthetic !== true) open = open.filter((o) => !mine(o) || o.agent !== undefined);
        break;
      case 'SubagentStop':
        if (agent !== undefined) open = open.filter((o) => !mine(o) || o.agent !== agent);
        break;
      case 'SessionStart':
      case 'SessionEnd':
        open = open.filter((o) => !mine(o));
        break;
    }
    if (newRun(l)) open = [];
  }
  return open.length;
}

// The labelled sections of an Edit or Write block's input ("key:" then "│ "-marked value lines).
function sections(input: string): Map<string, string> {
  const out = new Map<string, string>();
  let key: string | undefined;
  let values: string[] = [];
  const flush = () => {
    if (key !== undefined) out.set(key, values.join('\n'));
  };
  for (const l of input.split('\n')) {
    if (l === '│' || l.startsWith('│ ')) {
      if (key === undefined) return new Map();
      values.push(l.slice(2));
    } else if (l === '') continue;
    else if (l.endsWith(':')) {
      flush();
      key = l.slice(0, -1);
      values = [];
    } else return new Map();
  }
  flush();
  return out;
}

// A blank line shows as its number alone: an empty context row in an Edit, an empty line in a Write.
const DIFF_ROW = /^(\d+)(?: ([ +-])(.*))?$/;
const WRITE_ROW = /^(\d+)(?: (.*))?$/;

// Approving needs what would run on screen: the whole command, exactly this edit applied to the rows shown, the
// whole content.
function shownInFull(p: Extract<Prompt, { kind: 'permission' }>, block: Block): boolean {
  const input = block.input;
  if (input === undefined || block.truncated === true) return false;
  if (block.tool === 'Bash') return seen(p.body.join('\n')) === bare(input);
  const s = sections(input);
  if (block.tool === 'Edit') {
    const oldString = s.get('old_string');
    const newString = s.get('new_string');
    const rows = p.body.map((r) => DIFF_ROW.exec(r));
    if (oldString === undefined || newString === undefined || rows.some((m) => m === null)) return false;
    const diff = rows.map((m) => ({ mark: m![2] ?? ' ', text: m![3] ?? '' }));
    const side = (keep: string) => seen(diff.filter((d) => d.mark === ' ' || d.mark === keep).map((d) => d.text).join('\n'));
    // Diff rows are whole lines: the rows shown must be the old excerpt with exactly this edit applied, so a
    // changed row the edit does not explain refuses.
    const before = side('-');
    const from = bare(oldString);
    const to = bare(newString);
    if (from === '' || !before.includes(from)) return false;
    return (s.get('replace_all') === 'true' ? before.split(from).join(to) : before.replace(from, () => to)) === side('+');
  }
  const content = s.get('content');
  const rows = p.body.map((r) => WRITE_ROW.exec(r));
  if (content === undefined || rows.some((m) => m === null)) return false;
  return seen(rows.map((m) => m![2] ?? '').join('\n')) === bare(content);
}

// The prompt on screen is the block's: the same question and labels in order, or the same tool and the start
// of its command or its file; for yes-once, all of what would run.
function sameAsBlock(p: Prompt, block: Block, rec: RoomRecord, plan: Plan): boolean {
  if (block.kind === 'question') return sameQuestion(p.kind === 'question' ? p : undefined, block) && (!freeText(plan) || (p.kind === 'question' && p.typeDigit !== undefined));
  if (p.kind !== 'permission' || p.tool !== block.tool) return false;
  if (plan.choice === 'yes-once' && !shownInFull(p, block)) return false;
  if (block.tool === 'Bash') return p.head !== '' && block.input !== undefined && flat(block.input).startsWith(flat(safeBody(p.head)));
  // The detail holds the file path, flattened and clipped: a clipped one cannot be compared.
  const path = block.detail;
  if (path === '' || (path.length >= DETAIL_MAX && path.endsWith('…'))) return false;
  return p.head === path || (isAbsolute(path) && resolve(rec.dir, p.head) === path);
}

// The question and its options read by their text: each option's label, then its description if drawn.
function sameQuestion(p: { question: string; options: ShownOption[] } | undefined, block: Block): boolean {
  const q = block.questions?.[0];
  if (p === undefined || q === undefined) return false;
  return bare(p.question) === bare(q.question) && sameOptions(p.options, q.options);
}

interface Pane {
  backend: RoomBackend;
  handle: RoomHandle;
}

async function readScreen({ backend, handle }: Pane): Promise<string | undefined> {
  try {
    return await backend.read(handle, { ansi: true });
  } catch {
    return undefined;
  }
}

async function stillBlocked({ backend, handle }: Pane): Promise<boolean> {
  try {
    return (await backend.alive(handle)) === 'blocked';
  } catch {
    return false;
  }
}

async function until(ms: number, every: number, check: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.max(1, Math.min(every, deadline - Date.now())));
  }
}

interface Ctx {
  room: string;
  env: NodeJS.ProcessEnv;
  pane: Pane;
  id: string;
  block: Block;
  pollMs: number;
  stepMs: number;
}

// The block is still this one, the only one asked, and the room is not closing.
function stillOurs(c: Ctx): boolean {
  return blockNow(c.room, c.env)?.toolUseId === c.id && openRequests(readEventsTail(c.room, c.env)) <= 1 && !isClosing(c.room, c.env);
}

// Answers the room's current hook block from the lounge: only while herdr says blocked, only when the prompt
// on screen is that block's, and confirmed before MaitreAnswered is written. Never throws.
export async function answerRoom(room: string, answer: Answer, env: NodeJS.ProcessEnv = process.env, deps: AnswerDeps = {}): Promise<AnswerResult> {
  let slug: string;
  try {
    slug = roomSlug(room);
  } catch {
    return refuse('not a room name');
  }
  if (slug !== room) return refuse('not a room name');
  if (answering.has(slug)) return refuse('an answer to this room is already on its way');
  answering.add(slug);
  const progress: Progress = { sent: false, typed: false };
  try {
    return await answerLocked(slug, answer, env, deps, progress);
  } catch {
    return refuse(failed(progress));
  } finally {
    answering.delete(slug);
  }
}

// sent: the first key went out, so a failure may have reached Claude. typed: the free text sits in the field,
// with no Enter pressed yet.
interface Progress {
  sent: boolean;
  typed: boolean;
}

const failed = (p: Progress): string => (p.typed ? TYPED_NOT_SENT : p.sent ? MAYBE_NOT : NO_MATCH);

async function answerLocked(room: string, answer: Answer, env: NodeJS.ProcessEnv, deps: AnswerDeps, progress: Progress): Promise<AnswerResult> {
  const raw: unknown = readRoom(room, env);
  if (typeof raw !== 'object' || raw === null || !isRecord(raw as RoomRecord) || handleOf(raw as RoomRecord) === undefined) return refuse(`no running room named ${room}`);
  const rec = raw as RoomRecord;
  const pane: Pane = { backend: backendFor(rec), handle: handleOf(rec)! };
  if (isClosing(room, env)) return refuse(`${room} is closing`);
  const id = answer.toolUseId;
  const block = blockNow(room, env);
  if (typeof id !== 'string' || id === '' || block === undefined || block.toolUseId !== id) return refuse(NO_MATCH);
  if (!pane.backend.canType) return answerByHook(room, id, block, answer, env);
  // Two prompts at once (parallel subagents): the one on screen may not be the block's.
  if (openRequests(readEventsTail(room, env)) > 1) return refuse(SEVERAL);
  const p = plan(block, answer);
  if (typeof p === 'string') return refuse(p);
  if ((await probeRoom(rec, undefined, env)) !== 'blocked') return refuse(NO_MATCH);
  const prompt = readPrompt(await pane.backend.read(pane.handle, { ansi: true }));
  if (!sameAsBlock(prompt, block, rec, p)) return refuse(NO_MATCH);
  const c: Ctx = { room, env, pane, id, block, pollMs: deps.pollMs ?? ANSWER_POLL_MS, stepMs: deps.stepMs ?? STEP_MS };
  // Again right before the key: a hook line or a close since the reads above wins.
  if (!stillOurs(c)) return refuse(openRequests(readEventsTail(room, env)) > 1 ? SEVERAL : NO_MATCH);

  const file = roomEventsFile(room, env);
  const offset = fileSize(file);
  try {
    if (!(await send(c, prompt, p, progress))) return refuse(failed(progress));
  } catch {
    return refuse(failed(progress));
  }
  if (!(await confirmed(c, file, offset, p.choice === 'yes-once', deps.confirmMs ?? ANSWER_CONFIRM_MS))) return refuse(MAYBE_NOT);
  const lines = [described(room, block, p)];
  try {
    appendRoomLine(room, ANSWERED_EVENT, { tool_use_id: id, kind: p.kind, choice: p.choice }, env);
  } catch (err) {
    lines.push(`could not record the answer: ${(err as Error).message.split('\n')[0]}`);
  }
  return { ok: true, lines };
}

// The decision goes to the hook that waits on this block's own prompt, so no screen is read and a second prompt cannot
// take it. The buttons are the sessions' (answerOptions): any tool.
async function answerByHook(room: string, id: string, block: Block, a: Answer, env: NodeJS.ProcessEnv): Promise<AnswerResult> {
  const options = answerOptions(block);
  const choice = a.choice;
  if (options.kind === 'none' || a.text !== undefined || choice === undefined) return refuse(IN_WINDOW);
  let decision: SessionDecision;
  if (options.kind === 'question') {
    if (!options.labels.includes(choice)) return refuse('that is not one of its options');
    decision = { behavior: 'answer', label: choice };
  } else {
    if (!(options.choices as string[]).includes(choice)) return refuse(IN_WINDOW);
    decision = choice === 'no' ? { behavior: 'deny', message: DEFAULT_DENY } : { behavior: 'allow' };
  }
  const board = hookBoard;
  const key = roomKey(room);
  const prompt = block.promptId;
  // No await from the block's read to the decision: a hook line since cannot slip between.
  if (board === undefined || prompt === undefined || !board.isOpen(key, prompt) || board.decide(key, prompt, decision) === 'moved') return refuse(NOT_WAITING);
  if (!(await board.pickedUp(key, prompt, DELIVER_MS))) return refuse(MAYBE_NOT);
  const lines = [described(room, block, decision.behavior === 'answer' ? { kind: 'question', choice, index: 0 } : { kind: 'permission', choice: choice as 'yes-once' | 'no' })];
  try {
    appendRoomLine(room, ANSWERED_EVENT, { tool_use_id: id, kind: block.kind, choice }, env);
  } catch (err) {
    lines.push(`could not record the answer: ${(err as Error).message.split('\n')[0]}`);
  }
  return { ok: true, lines };
}

// false: stopped before Enter, with nothing submitted by maître.
async function send(c: Ctx, prompt: Prompt, p: Plan, progress: Progress): Promise<boolean> {
  const key = async (...keys: string[]) => {
    progress.sent = true;
    progress.typed = false;
    await c.pane.backend.keys(c.pane.handle, ...keys);
  };
  if (p.kind === 'permission') {
    if (prompt.kind !== 'permission') return false;
    await key(p.choice === 'yes-once' ? prompt.yesOnce : prompt.no);
    return true;
  }
  if (prompt.kind !== 'question') return false;
  if (!freeText(p)) {
    const option = prompt.options[p.index];
    const want = c.block.questions?.[0]?.options[p.index];
    if (option === undefined || want === undefined || want.label !== p.choice || !showsOption(option, want)) return false;
    await key(option.digit);
    return true;
  }
  const text = p.text;
  await key(prompt.typeDigit!);
  // The same question in the field's box, focused and holding `want`, and still the block's alone, while blocked.
  const field = async (want: (typed: string) => boolean) => {
    const s = await readScreen(c.pane);
    const f = s === undefined ? undefined : freeTextField(s);
    return f !== undefined && f.focused && want(f.typed) && sameQuestion(f, c.block);
  };
  const ready = async (want: (typed: string) => boolean) => (await until(c.stepMs, c.pollMs, () => field(want))) && stillOurs(c) && (await stillBlocked(c.pane)) && (await field(want));
  if (!(await ready((t) => t === ''))) return false;
  try {
    await c.pane.backend.text(c.pane.handle, text);
  } finally {
    // herdr may have typed it before failing.
    progress.typed = true;
  }
  if (!(await ready((t) => bare(t) === bare(text)))) return false;
  await key('enter');
  return true;
}

// Delivered: the block's PostToolUse(Failure) arrived, or herdr left blocked with no prompt box left on screen.
// A yes-once needs herdr working: idle with the box gone is also what "No" pressed in the tab looks like.
async function confirmed(c: Ctx, file: string, offset: number, approving: boolean, ms: number): Promise<boolean> {
  return until(ms, c.pollMs, async () => {
    if (linesSince(file, offset).some((l) => (l.event === 'PostToolUse' || l.event === 'PostToolUseFailure') && l.tool_use_id === c.id)) return true;
    let status: string;
    try {
      status = await c.pane.backend.alive(c.pane.handle);
    } catch {
      return false;
    }
    if (status !== 'working' && (approving || status !== 'idle')) return false;
    const s = await readScreen(c.pane);
    return s !== undefined && !promptShown(s);
  });
}

function described(room: string, block: Block, p: Plan): string {
  if (p.kind === 'permission') return `${room}: ${p.choice === 'no' ? 'denied' : `approved its ${block.tool} once`}`;
  return freeText(p) ? `${room}: answered with your text` : `${room}: answered "${shownText(p.choice, SHOWN)}"`;
}
