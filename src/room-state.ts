import { isDeepStrictEqual } from 'node:util';
import { ANSWERED_EVENT, HOLD_DUE_EVENT, START_EVENT, UNSEEN_EVENT, type HookLine } from './events.js';
import { safeBody, safeLine, unsafeBody, unsafeLine } from './text.js';

export const BRIEF_HEADER = '# Brief from the maître reception';

// 'queue', 'couch', 'parked' and 'dance' are never the reducer's: LiveRooms shows them from queue.json,
// the registry and pr.json.
export type LiveState = 'coffee' | 'work' | 'smoke' | 'blocked' | 'ready' | 'whisky' | 'exit' | 'queue' | 'couch' | 'parked' | 'dance';
export type ModelKey = 'haiku' | 'sonnet' | 'opus' | 'fable' | 'unknown';

export interface Block {
  kind: 'permission' | 'question';
  tool: string;
  detail: string;
  input?: string;
  truncated?: boolean;
  toolUseId?: string;
  // Set when a subagent asked: the main agent's Stop does not end a subagent's prompt.
  agentId?: string;
  questions?: { question: string; multiSelect?: boolean; options: { label: string; description?: string }[] }[];
  // A declared block's identity: the ts of the `maitre status blocked` line that posted it.
  since?: number;
  // A declared block maître sent an answer to: shown without buttons until the room's own events clear it.
  answered?: true;
  // Set on the wire by LiveRooms on maître's own starting or trust note. Only the trust note gets buttons.
  starting?: true;
  // maître's starting note for Claude Code's folder-trust dialog, and the folder it asks about.
  trust?: true;
  folder?: string;
  // Set on the wire by LiveRooms when the question, a label or a description holds hidden, bidi or control
  // characters (blockHidden): it is sent filtered, and gets no buttons.
  hidden?: true;
  // A session's prompt: the id the lounge issued for it, copied from the PermissionRequest line.
  promptId?: string;
  // A session's Bash prompt whose input holds only command, description and timeout, whole: its command.
  command?: string;
  // A session's Bash prompt that asks to run outside the sandbox.
  sandboxOff?: true;
}

// Joiners and variation selectors: kept between emoji, yet a joiner that forms no known emoji draws as the two alone.
const JOINS = /[\u200d\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;

const bare = (s: string): string => s.replace(/\s+/g, '');

// Two labels that read the same once joiners, variation selectors and whitespace are dropped, but not once only
// whitespace is: labels apart by whitespace alone are plan()'s own refusal, which compares them as bare.
const lookalike = (q: { options: { label: string }[] }): boolean => {
  const seen = new Map<string, string>();
  for (const o of q.options) {
    const key = bare(o.label.replace(JOINS, ''));
    const was = seen.get(key);
    if (was !== undefined && was !== bare(o.label)) return true;
    seen.set(key, bare(o.label));
  }
  return false;
};

// A question that could look like another on screen or in the lounge: two labels told apart only by an
// invisible character, or one reversed by a bidi override. Never answered from the lounge.
export function blockHidden(b: Block): boolean {
  return (b.questions ?? []).some(
    (q) => unsafeBody(q.question) || lookalike(q) || q.options.some((o) => unsafeLine(o.label) || unsafeBody(o.description ?? '')),
  );
}

// The block as the lounge shows it: a hidden one filtered and marked, its detail always filtered. A plain block's
// labels stay exactly as the room wrote them, since the page sends a label back as the answer.
export function shownBlock(b: Block): Block {
  const detail = safeLine(b.detail);
  const folder = b.folder === undefined ? undefined : safeLine(b.folder);
  if (!blockHidden(b)) return detail === b.detail && folder === b.folder ? b : { ...b, detail, ...(folder !== undefined ? { folder } : {}) };
  const questions = b.questions!.map((q) => ({
    ...q,
    question: safeBody(q.question),
    options: q.options.map((o) => ({
      ...o,
      label: safeLine(lookalike(q) ? o.label.replace(JOINS, '?') : o.label),
      ...(o.description !== undefined ? { description: safeBody(o.description) } : {}),
    })),
  }));
  return { ...b, detail, ...(folder !== undefined ? { folder } : {}), questions, hidden: true };
}

// What the lounge knows of a Claude Code session that is no room's: where it runs and what can be done with it.
// Not HookLine.outside, which marks a room's hook line from a Claude outside the room.
export interface OutsideInfo {
  host: 'desktop' | 'herdr' | 'tmux' | 'terminal' | 'unknown';
  plugin: boolean;
  label: string;
  folder: string;
  // The label is the session's own title, not the folder name or id that stands in for one.
  titled?: true;
  startedAt?: number;
  open?: 'herdr' | 'tmux';
  message?: true;
  outdated?: true;
}

export interface RoomState {
  room: string;
  session: string;
  model: ModelKey;
  state: LiveState;
  since: number;
  updatedAt: number;
  task: string;
  steps: string[];
  // Tool calls so far, subagents' included: the lounge deals one card for each. Absent means unknown.
  tools?: number;
  reply?: string;
  block?: Block;
  subagents: { id: string; type: string; model: ModelKey }[];
  prUrl?: string;
  waitingOn?: string;
  // `maitre status holding`: a named pending item the room stays for, until a time. The reason is the room's own
  // text, cleaned here: it reaches the lounge, the janitor's log and the room's own input (the due line).
  // `due`: the lounge told it the
  // time came. Any other `maitre status` ends it; Stop, prompts and the room's exit do not.
  hold?: { reason: string; until: number; due?: true };
  // Filled from the room registry by LiveRooms, never by the reducer.
  project?: string;
  branch?: string;
  kind?: 'code' | 'scratch';
  couchReasons?: string[];
  queuePosition?: number;
  queueReason?: string;
  // A parked room shown in another state (dancing): it is still woken, it has no tab.
  parked?: true;
  // A room maître opened, still open: only such a room is answered or written to from the lounge.
  registered?: true;
  // The pass job of this opening's PR (state/pass); `maxRounds` only in `issues`, `reason` only in `held`.
  pass?: { state: 'queued' | 'verifying' | 'issues' | 'ready' | 'merging' | 'merged' | 'held'; round: number; sha: string; maxRounds?: number; reason?: string };
  // Set on another Claude session's figure: the room whose marker it inherited (see RoomSessions).
  guestOf?: string;
  // Set by LiveSessions on a session's figure (never a room's).
  outside?: OutsideInfo;
  // From pr.json: url only when it is a GitHub PR URL.
  notice?: { kind: 'ci' | 'review' | 'merged' | 'closed'; text: string; url?: string };
}

interface Pending {
  id: string;
  tool: string;
  input: unknown;
  agentId?: string;
}

interface Track {
  pending: Pending[];
  watchId?: string;
  // waitingOn came from `maitre status waiting`, not from a watch command.
  declaredWait?: boolean;
  // The declared block came from maître while the room started (MaitreStatus starting).
  startingBlock?: boolean;
  // The main turn ended with no subagent left running, and nothing was asked or run since.
  turnOver?: boolean;
  finished: string[];
  // The call a hook block with no toolUseId asked about; `input` is absent when it cannot be compared.
  orphan?: { tool: string; input?: unknown };
}

// Correlation bookkeeping rides on a symbol key: object spread keeps it, JSON.stringify drops it,
// so the state sent to the lounge stays the declared RoomState shape.
const TRACK = Symbol('room-state-track');
type Tracked = RoomState & { [TRACK]?: Track };

const MAX_PENDING = 20;
const MAX_FINISHED = 50;
const MAX_SUBAGENTS = 20;
const MAX_STEPS = 5;
const TASK_MAX = 120;
const REPLY_MAX = 500;
const DETAIL_MAX = 200;
const INPUT_MAX = 4096;
const STEP_INPUT_MAX = 80;
export const DECLARED_TOOL = 'maitre status';
const WATCH = /\bgh (pr|run) (checks|watch)\b|--watch\b/;
const PR_URL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/;

export function modelKey(id: string | undefined): ModelKey {
  const m = /haiku|sonnet|opus|fable/.exec(typeof id === 'string' ? id.toLowerCase() : '');
  return m ? (m[0] as ModelKey) : 'unknown';
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  let t = flat.slice(0, max - 1);
  const last = t.charCodeAt(t.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) t = t.slice(0, -1);
  return t + '…';
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function field(input: unknown, key: string): string | undefined {
  return isObject(input) && typeof input[key] === 'string' ? input[key] : undefined;
}

function json(v: unknown): string {
  return typeof v === 'string' ? v : (JSON.stringify(v) ?? '');
}

function parseQuestions(input: unknown): NonNullable<Block['questions']> {
  const raw = isObject(input) && Array.isArray(input.questions) ? input.questions : [];
  const out: NonNullable<Block['questions']> = [];
  for (const q of raw) {
    if (!isObject(q) || typeof q.question !== 'string') continue;
    const options: { label: string; description?: string }[] = [];
    for (const o of Array.isArray(q.options) ? q.options : []) {
      if (!isObject(o) || typeof o.label !== 'string') continue;
      options.push(typeof o.description === 'string' ? { label: o.label, description: o.description } : { label: o.label });
    }
    out.push(q.multiSelect === true ? { question: q.question, multiSelect: true, options } : { question: q.question, options });
  }
  return out;
}

type Part = [string, string | undefined];

// Every value line is marked, so a value can never pass for a section header.
function labelled(parts: Part[]): string | undefined {
  if (parts.some(([, v]) => v === undefined)) return undefined;
  return parts.map(([k, v]) => `${k}:\n${v!.split('\n').map((l) => `│ ${l}`).join('\n')}`).join('\n\n');
}

function editParts(e: unknown, prefix: string): Part[] {
  const parts: Part[] = [[`${prefix}old_string`, field(e, 'old_string')], [`${prefix}new_string`, field(e, 'new_string')]];
  if (isObject(e) && e.replace_all === true) parts.push([`${prefix}replace_all`, 'true']);
  return parts;
}

function editsText(input: unknown): string | undefined {
  const edits = isObject(input) && Array.isArray(input.edits) ? input.edits : undefined;
  if (edits === undefined || edits.length === 0) return undefined;
  return labelled(edits.flatMap((e, i) => editParts(e, `edit ${i + 1} `)));
}

function inputText(tool: string, input: unknown): string | undefined {
  if (tool === 'Bash') return field(input, 'command');
  if (tool === 'Edit') return labelled(editParts(input, ''));
  if (tool === 'MultiEdit') return editsText(input);
  if (tool === 'Write') return labelled([['file_path', field(input, 'file_path')], ['content', field(input, 'content')]]);
  return undefined;
}

// What a permission would run, in full up to INPUT_MAX. The hook sends an input it could not keep whole
// as a plain string, or with input_truncated.
function blockInput(tool: string, ev: HookLine): { input: string; truncated: boolean } {
  return cappedInput(inputText(tool, ev.input) ?? json(ev.input), ev);
}

function cappedInput(text: string, ev: HookLine): { input: string; truncated: boolean } {
  const raw = safeBody(text);
  let input = raw;
  if (raw.length > INPUT_MAX) {
    input = raw.slice(0, INPUT_MAX);
    if (/[\ud800-\udbff]$/.test(input)) input = input.slice(0, -1);
  }
  return { input, truncated: input !== raw || ev.input_truncated === true || typeof ev.input === 'string' };
}

const valueText = (v: unknown): string => (typeof v === 'string' ? v : json(v));

// Every key of the input: the ones inputText draws, then each other one as its own labelled part.
function fullInputText(tool: string, input: unknown): string | undefined {
  if (!isObject(input)) return undefined;
  let parts: Part[];
  let drawn: string[];
  if (tool === 'Bash') {
    parts = [['command', field(input, 'command')]];
    drawn = ['command'];
  } else if (tool === 'Edit') {
    parts = [['file_path', field(input, 'file_path')], ...editParts(input, '')];
    drawn = ['file_path', 'old_string', 'new_string', ...(input.replace_all === true ? ['replace_all'] : [])];
  } else if (tool === 'MultiEdit') {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    if (edits.length === 0) return undefined;
    parts = [['file_path', field(input, 'file_path')], ...edits.flatMap((e, i) => editParts(e, `edit ${i + 1} `))];
    drawn = ['file_path', 'edits'];
  } else if (tool === 'Write') {
    parts = [['file_path', field(input, 'file_path')], ['content', field(input, 'content')]];
    drawn = ['file_path', 'content'];
  } else return undefined;
  const rest = Object.keys(input).filter((k) => !drawn.includes(k));
  if (tool === 'Bash' && rest.length === 0) return field(input, 'command');
  return labelled([...parts, ...rest.map((k): Part => [k, valueText(input[k])])]);
}

const PLAIN_BASH = new Set(['command', 'description', 'timeout']);

// A session's permission is answered from what its card shows, so the card shows every key of the input, and the
// facts the answer rules read are taken from the raw input here. Rooms answered on screen keep blockInput.
export function sessionPrompt(block: Block, ev: HookLine): Block {
  if (block.kind !== 'permission') return block;
  const out: Block = { ...block };
  const text = fullInputText(block.tool, ev.input);
  if (text !== undefined) Object.assign(out, cappedInput(text, ev));
  const input = ev.input;
  if (block.tool === 'Bash' && isObject(input)) {
    if (input.dangerouslyDisableSandbox === true) out.sandboxOff = true;
    const command = field(input, 'command');
    if (out.truncated !== true && command !== undefined && Object.keys(input).every((k) => PLAIN_BASH.has(k))) out.command = command;
  }
  return out;
}

function shortInput(input: unknown): string {
  const s =
    field(input, 'command') ??
    field(input, 'file_path') ??
    field(input, 'pattern') ??
    field(input, 'url') ??
    field(input, 'query') ??
    field(input, 'description') ??
    parseQuestions(input)[0]?.question ??
    json(input);
  return clip(s, STEP_INPUT_MAX);
}

function pushStep(steps: string[], step: string): string[] {
  return [...steps, step].slice(-MAX_STEPS);
}

function fresh(ev: HookLine, prev: RoomState | undefined, keep = false): Tracked {
  const kept = keep && prev !== undefined ? prev : undefined;
  return {
    room: ev.room,
    session: ev.session,
    model: prev?.model ?? 'unknown',
    state: 'coffee',
    since: ev.ts,
    updatedAt: ev.ts,
    task: kept?.task ?? '',
    steps: kept?.steps ?? [],
    tools: kept?.tools ?? 0,
    ...(kept?.reply !== undefined ? { reply: kept.reply } : {}),
    ...(kept?.prUrl !== undefined ? { prUrl: kept.prUrl } : {}),
    ...(kept?.hold !== undefined ? { hold: kept.hold } : {}),
    subagents: [],
    [TRACK]: { pending: [], finished: [] },
  };
}

const OPENS_SESSION = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse']);

// 'new' starts a fresh room, 'stale' is a late event from an older session (e.g. its SessionEnd
// after /clear) and is dropped. MaitreStatus/MaitreExit come from the CLI and always apply.
function sessionOf(prev: RoomState, ev: HookLine, event: string): 'current' | 'new' | 'stale' {
  const session = str(ev.session) ?? '';
  if (event.startsWith('Maitre') || session === '' || prev.session === '' || session === prev.session) return 'current';
  return OPENS_SESSION.has(event) ? 'new' : 'stale';
}

function upsertSubagent(list: RoomState['subagents'], id: string, patch: { type?: string; model?: ModelKey }): RoomState['subagents'] {
  const old = list.find((a) => a.id === id);
  const next = { id, type: patch.type ?? old?.type ?? '', model: patch.model ?? old?.model ?? 'unknown' };
  return old ? list.map((a) => (a.id === id ? next : a)) : [...list, next].slice(-MAX_SUBAGENTS);
}

// maître's own line while a room (re)starts: no sign that a Claude is there.
export function isStartingNote(ev: Pick<HookLine, 'event' | 'status' | 'starting'>): boolean {
  return ev.event === 'MaitreStatus' && ev.status === 'blocked' && ev.starting === true;
}

// Blocked by that note alone: a room whose Claude is gone has no question left to answer.
export function startingOnly(s: RoomState): boolean {
  return s.state === 'blocked' && s.block?.tool === DECLARED_TOOL && (s as Tracked)[TRACK]?.startingBlock === true;
}

// Smoking on a `maitre status waiting` alone, the turn over: Claude sits at its prompt.
export function waitingAtPrompt(s: RoomState): boolean {
  const track = (s as Tracked)[TRACK];
  return s.state === 'smoke' && track?.declaredWait === true && track.turnOver === true;
}

// A MaitreAnswered line is the one line that never starts a room: with no state it gives none.
export function reduce(prev: RoomState, ev: HookLine): RoomState;
export function reduce(prev: RoomState | undefined, ev: HookLine): RoomState | undefined;
export function reduce(prev: RoomState | undefined, ev: HookLine): RoomState | undefined {
  const event = str(ev.event) ?? '';
  if (event === UNSEEN_EVENT && prev !== undefined) return prev;
  // Only RoomSessions reads a run's start: it says nothing of a Claude yet.
  if (event === START_EVENT) return prev;
  // Marks the hold it names as told, whatever the room does; nothing else.
  if (event === HOLD_DUE_EVENT) return prev?.hold !== undefined && prev.hold.until === ev.until ? { ...prev, hold: { ...prev.hold, due: true } } : prev;
  // An answer maître delivered: it clears only the hook block it names, and is nothing else.
  if (event === ANSWERED_EVENT) {
    if (prev === undefined) return undefined;
    // A declared block maître answered stays up, marked, until the room's own events clear it.
    if (ev.declared_since !== undefined) {
      const b = prev.block;
      if (b?.tool !== DECLARED_TOOL || b.since !== ev.declared_since || b.answered === true) return prev;
      return { ...prev, block: { ...b, answered: true }, updatedAt: ev.ts };
    }
    const answered = str(ev.tool_use_id);
    if (answered === undefined || answered === '' || prev.block?.toolUseId !== answered || prev.block.tool === DECLARED_TOOL) return prev;
  }
  const session = prev === undefined ? undefined : sessionOf(prev, ev, event);
  if (session === 'stale') return prev!;
  // An exited room never comes back for its own session's late lines. SessionStart only fires on a
  // real (re)start, so it reopens the room even with the same id (--resume); the other openers need a new id.
  // maître's starting note marks a (re)start too: a resume can stop on a question before its SessionStart.
  const restarting = isStartingNote(ev);
  const reopens =
    prev?.state === 'exit' &&
    (event === 'SessionStart' || restarting || (OPENS_SESSION.has(event) && (str(ev.session) ?? '') !== '' && ev.session !== prev.session));
  if (prev?.state === 'exit' && !reopens) return prev;
  // The note names the session a wake resumes; a fresh open names none. Only the room's own session coming
  // back (--resume, or the note of its wake) is the same conversation: what the room was asked, did,
  // replied and opened stays, and only its live state starts over. Any other start begins from nothing.
  const resumes = restarting ? (str(ev.resumes) ?? '') : '';
  const sameNote = restarting && prev !== undefined && resumes !== '' && resumes === prev.session;
  const reset = prev === undefined || session === 'new' || reopens || (restarting && !sameNote);
  const same = reopens && (restarting ? sameNote : (str(ev.session) ?? '') === prev!.session);
  const base: Tracked = reset ? fresh({ ...ev, room: str(ev.room) ?? '', session: str(ev.session) || resumes }, prev, same) : (prev as Tracked);
  const s: Tracked = { ...base, room: str(ev.room) || base.room, session: base.session || (str(ev.session) ?? ''), updatedAt: ev.ts };
  const track: Track = { pending: [], finished: [], ...base[TRACK] };
  const agentId = str(ev.agent_id);
  const main = ev.agent_id === undefined;
  const id = str(ev.tool_use_id);
  const tool = str(ev.tool) ?? '';

  // Declared states (`maitre status`) belong to the room: tool events and Stop never clear them.
  const isDeclaredBlock = () => s.block?.tool === DECLARED_TOOL;
  const dropWait = () => {
    delete s.waitingOn;
    delete track.watchId;
    delete track.declaredWait;
  };
  // The main agent's turn ending clears only its own prompts, not a subagent's or a declared one.
  const dropMainBlock = () => {
    if (s.block && !isDeclaredBlock() && s.block.agentId === undefined) delete s.block;
  };
  const dropMainPending = () => {
    track.pending = track.pending.filter((p) => p.agentId !== undefined);
  };
  // A late PostToolUse(Agent) lists a finished subagent again to show its model; no other line would remove it.
  const dropFinished = () => {
    s.subagents = s.subagents.filter((a) => !track.finished.includes(a.id));
  };
  const dropHookWait = () => {
    if (s.waitingOn !== undefined && !track.declaredWait) dropWait();
  };
  const dropDeclared = () => {
    if (isDeclaredBlock()) delete s.block;
    if (track.declaredWait) dropWait();
  };
  const dropAll = () => {
    delete s.block;
    dropWait();
  };
  const held = (): LiveState | undefined => (s.block ? 'blocked' : s.waitingOn !== undefined ? 'smoke' : undefined);
  const active = (): LiveState => held() ?? 'work';
  const settle = (useId: string | undefined, blockClears: boolean) => {
    track.pending = track.pending.filter((p) => p.id !== useId);
    let changed = false;
    if (s.block && blockClears) {
      delete s.block;
      changed = true;
    }
    if (useId !== undefined && track.watchId === useId) {
      dropWait();
      changed = true;
    }
    return changed;
  };
  // A PostToolUse input is capped lower than a PermissionRequest's, and an answered question may carry its answers:
  // those match on tool and asker alone.
  const orphanMatches = () =>
    track.orphan?.tool === tool &&
    s.block?.agentId === agentId &&
    (tool === 'AskUserQuestion' || track.orphan.input === undefined || ev.input_truncated === true || isDeepStrictEqual(track.orphan.input, ev.input));
  const hookBlockMatches = (useId: string | undefined) =>
    s.block !== undefined && !isDeclaredBlock() && (s.block.toolUseId === undefined ? orphanMatches() : s.block.toolUseId === useId);

  if (main && (event === 'UserPromptSubmit' || event === 'PreToolUse')) delete track.turnOver;

  switch (event) {
    case 'SessionStart':
      if (str(ev.model)) s.model = modelKey(str(ev.model));
      // A compaction happens inside a turn or an idle session: neither starts over.
      if (ev.source === 'compact') break;
      if (track.startingBlock && isDeclaredBlock()) delete s.block;
      delete track.startingBlock;
      dropMainBlock();
      dropHookWait();
      s.state = held() ?? 'coffee';
      break;

    case 'UserPromptSubmit':
      if (!main) break;
      if (ev.synthetic === true) {
        dropMainBlock();
        dropHookWait();
      } else {
        let prompt = str(ev.prompt);
        if (prompt?.startsWith(BRIEF_HEADER)) prompt = prompt.slice(BRIEF_HEADER.length);
        if (s.task === '' && prompt !== undefined && prompt.trim() !== '') s.task = clip(prompt, TASK_MAX);
        delete s.reply;
        dropAll();
        dropMainPending();
        dropFinished();
      }
      s.state = active();
      break;

    case 'PreToolUse': {
      if (id !== undefined) {
        const entry: Pending = agentId === undefined ? { id, tool, input: ev.input } : { id, tool, input: ev.input, agentId };
        track.pending = [...track.pending, entry].slice(-MAX_PENDING);
      }
      s.steps = pushStep(s.steps, `${tool}: ${shortInput(ev.input)}`);
      s.tools = (s.tools ?? 0) + 1;
      if (!main) break;
      const command = tool === 'Bash' ? field(ev.input, 'command') : undefined;
      if (command !== undefined && id !== undefined && !track.declaredWait && WATCH.test(command)) {
        s.waitingOn = clip(command, DETAIL_MAX);
        track.watchId = id;
      }
      s.state = active();
      break;
    }

    case 'PermissionRequest': {
      const match = [...track.pending].reverse().find((p) => p.tool === tool && isDeepStrictEqual(p.input, ev.input));
      const block: Block =
        tool === 'AskUserQuestion'
          ? (() => {
              const questions = parseQuestions(ev.input);
              return {
                kind: 'question',
                tool,
                detail: clip(questions[0]?.question ?? '', DETAIL_MAX),
                questions,
                ...(ev.input_truncated === true ? { truncated: true } : {}),
              };
            })()
          : {
              kind: 'permission',
              tool,
              detail: clip(field(ev.input, 'command') ?? field(ev.input, 'file_path') ?? json(ev.input), DETAIL_MAX),
              ...blockInput(tool, ev),
            };
      if (match) block.toolUseId = match.id;
      else track.orphan = { tool, input: ev.input_truncated === true ? undefined : ev.input };
      if (typeof ev.prompt_id === 'string') block.promptId = ev.prompt_id;
      const asker = match ? match.agentId : agentId;
      if (asker !== undefined) block.agentId = asker;
      // A prompt answered through its hook (a session's, or a room's that cannot be typed into) shows the whole input.
      s.block = block.promptId === undefined ? block : sessionPrompt(block, ev);
      s.state = 'blocked';
      break;
    }

    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const cleared = settle(id, hookBlockMatches(id));
      const response = isObject(ev.response) ? ev.response : {};
      const stdout = str(response.stdout);
      const pr = tool === 'Bash' && stdout !== undefined ? PR_URL.exec(stdout) : null;
      if (pr) s.prUrl = pr[0];
      const launched = str(response.agentId);
      if (tool === 'Agent' && launched) {
        s.subagents = upsertSubagent(s.subagents, launched, { model: modelKey(str(response.resolvedModel)) });
      }
      if (main || cleared) s.state = active();
      break;
    }

    case 'PermissionDenied':
      // Exact id only: a denial never clears a block it cannot be paired with.
      if (settle(id, s.block?.toolUseId !== undefined && s.block.toolUseId === id)) s.state = active();
      break;

    case 'Stop': {
      if (!main) break;
      const reply = [...(str(ev.last_message)?.trim() ?? '')];
      if (reply.length > 0) s.reply = reply.length <= REPLY_MAX ? reply.join('') : `${reply.slice(0, REPLY_MAX - 1).join('').trimEnd()}…`;
      dropMainBlock();
      if (isDeclaredBlock() && s.block!.answered === true) delete s.block;
      dropHookWait();
      dropMainPending();
      dropFinished();
      const background = typeof ev.background_running === 'number' && ev.background_running > 0;
      track.turnOver = !background;
      s.state = held() ?? (background ? 'work' : s.prUrl ? 'whisky' : 'ready');
      break;
    }

    case 'StopFailure':
      if (!main) break;
      dropMainBlock();
      dropHookWait();
      dropFinished();
      s.state = held() ?? 'ready';
      s.steps = pushStep(s.steps, 'stopped with an error');
      break;

    case 'SubagentStart': {
      const type = str(ev.agent_type);
      if (agentId && type) {
        s.subagents = upsertSubagent(s.subagents, agentId, { type });
        track.finished = track.finished.filter((f) => f !== agentId);
      }
      break;
    }

    case 'SubagentStop':
      if (agentId && str(ev.agent_type)) {
        const gone = agentId;
        s.subagents = s.subagents.filter((a) => a.id !== gone);
        track.finished = [...track.finished.filter((f) => f !== gone), gone].slice(-MAX_FINISHED);
        track.pending = track.pending.filter((p) => p.agentId !== gone);
        // A finished subagent cannot be waiting on its prompt any more; nothing else would clear it.
        if (s.block?.agentId === gone && !isDeclaredBlock()) {
          delete s.block;
          s.state = active();
        }
      }
      break;

    case 'MaitreStatus': {
      if (ev.status !== 'blocked' && ev.status !== 'waiting' && ev.status !== 'working' && ev.status !== 'holding') break;
      const text = str(ev.text) ?? '';
      dropDeclared();
      delete track.startingBlock;
      // maître's own starting note is no declaration of the room's: a woken room keeps its hold.
      if (ev.starting !== true) delete s.hold;
      if (ev.status === 'holding') {
        if (typeof ev.until === 'number' && Number.isFinite(ev.until) && text.trim() !== '') s.hold = { reason: safeLine(clip(text, DETAIL_MAX)), until: ev.until };
      } else if (ev.status === 'blocked') {
        if (ev.starting === true) track.startingBlock = true;
        const raw: unknown[] = Array.isArray(ev.options) ? ev.options : [];
        const options = raw.filter((o): o is string => typeof o === 'string').map((label) => ({ label }));
        s.block = { kind: 'question', tool: DECLARED_TOOL, detail: clip(text, DETAIL_MAX), questions: [{ question: text, options }], since: ev.ts };
        if (ev.starting === true && ev.trust === true) {
          s.block.trust = true;
          const folder = str(ev.folder);
          if (folder !== undefined) s.block.folder = folder;
        }
      } else {
        dropWait();
        if (ev.status === 'waiting') {
          s.waitingOn = clip(text, DETAIL_MAX);
          track.declaredWait = true;
        }
      }
      s.state = active();
      break;
    }

    case ANSWERED_EVENT:
      if (s.block !== undefined && s.block.toolUseId === id) {
        // A permission denied from the lounge interrupts the agent that asked; the main one then waits as after Stop.
        const denied = s.block.kind === 'permission' && ev.choice === 'no';
        const main = s.block.agentId === undefined;
        delete s.block;
        if (denied) track.pending = track.pending.filter((p) => p.id !== id);
        s.state = denied && main ? (held() ?? (s.prUrl ? 'whisky' : 'ready')) : active();
      }
      break;

    case 'SessionEnd':
    case 'MaitreExit':
      dropAll();
      s.state = 'exit';
      break;
  }

  s[TRACK] = track;
  s.since = !reset && prev !== undefined && prev.state === s.state && prev.block === s.block ? prev.since : ev.ts;
  return s;
}

// The block gone without a line of its own saying so (an answer, or the registry leaving 'waiting'). The state is
// what the reducer would give the same block's end: a denied main prompt interrupts the turn, anything else goes on.
export function dropBlock(s: RoomState, ts: number, denied: boolean): RoomState {
  if (s.block === undefined) return s;
  const main = s.block.agentId === undefined;
  const { block: _gone, ...rest } = s;
  const state: LiveState = s.waitingOn !== undefined ? 'smoke' : denied && main ? (s.prUrl ? 'whisky' : 'ready') : 'work';
  return { ...rest, state, updatedAt: ts, since: s.state === state ? s.since : ts };
}

// A session that started (a spare, claimed or not) or only stopped shows nothing yet: it has done no work we saw.
const SHOWS = new Set(['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart']);

// The room's run ended or a new one starts: maître's exit, start or starting note.
export function newRun(ev: Pick<HookLine, 'event' | 'status' | 'starting'>): boolean {
  return ev.event === 'MaitreExit' || ev.event === START_EVENT || isStartingNote(ev);
}

// Another session at work or waiting on you holds the room: the janitor neither parks nor closes it.
export function othersBusy(s: RoomSessions): boolean {
  return [...s.others].some(([id, o]) => s.shown(id) && (o.state === 'work' || o.state === 'smoke' || o.state === 'blocked'));
}

// A line that shows a Claude at work: any line of the room's own Claude, another session's only when it works.
export function atWork(ev: Pick<HookLine, 'event' | 'outside'>): boolean {
  return ev.outside !== true || SHOWS.has(ev.event);
}

// A room's lines split by who wrote them: the room's own Claude (every line not marked `outside`, the room's
// sessions across /clear and resumes included) and each other session its env leaked into, folded on its own.
export class RoomSessions {
  own: RoomState | undefined;
  readonly others = new Map<string, RoomState>();
  // Seen at work (SHOWS): Claude Code starts spare sessions ahead of use, which do nothing until claimed.
  private readonly active = new Set<string>();
  // The PR another session opened last, kept after it leaves.
  otherPr: string | undefined;
  // The MaitreStart of the latest run with no exit line yet.
  start: HookLine | undefined;

  // The other session a line went to; undefined when it was the room's own.
  add(ev: HookLine): string | undefined {
    if (ev.outside !== true) {
      if (ev.event === START_EVENT) this.start = ev;
      else if (ev.event === 'MaitreExit') {
        // Two runs can share a room: an earlier one ending leaves the latest's room open.
        if (typeof ev.run === 'string' && typeof this.start?.run === 'string' && ev.run !== this.start.run) return undefined;
        this.start = undefined;
      } else if (isStartingNote(ev) && ev.run !== this.start?.run) this.start = undefined; // it can beat its run's start line
      this.own = reduce(this.own, ev);
      // The room's run ended, or a new one starts: what other sessions left behind is no longer shown, until
      // they work again (one that died never sends its SessionEnd).
      if (newRun(ev)) {
        this.others.clear();
        this.active.clear();
      }
      return undefined;
    }
    const session = str(ev.session) ?? '';
    if (SHOWS.has(str(ev.event) ?? '')) this.active.add(session);
    const prev = this.others.get(session);
    const next = reduce(prev, ev);
    if (next?.prUrl !== undefined && next.prUrl !== prev?.prUrl) this.otherPr = next.prUrl;
    if (next === undefined || next.state === 'exit') {
      this.others.delete(session);
      this.active.delete(session);
    } else this.others.set(session, next);
    return session;
  }

  shown(session: string): boolean {
    return this.active.has(session) && this.others.has(session);
  }
}

// The room's own state, as RoomSessions folds it.
export function ownState(lines: Iterable<HookLine>): RoomState | undefined {
  const s = new RoomSessions();
  for (const l of lines) s.add(l);
  return s.own;
}
