import { warnOnce } from './floors.js';
import type { AnswerReply } from './lounge-reception.js';
import { message } from './pending.js';
import { blockHidden, type Block } from './room-state.js';
import type { LiveSessions } from './sessions.js';
import { isSessionId, unsafeLine } from './text.js';

export const HOLD_MS = 25_000;
export const STALE_MS = HOLD_MS + 10_000;
export const DELIVER_MS = 3_000;
export const MAX_OPEN = 100;
export const DEFAULT_DENY = 'Denied from the maître lounge';
export const MOVED = 'this prompt moved on; look again';
export const NOT_PICKED = 'sent, but the session has not picked it up yet; check it';

export type SessionDecision = { behavior: 'allow' } | { behavior: 'deny'; message: string } | { behavior: 'answer'; label: string };
export type PollReply = { kind: 'wait' } | { kind: 'gone' } | { kind: 'decision'; decision: SessionDecision };

interface Entry {
  session: string;
  prompt: string;
  // Opened, polled or decided: what isOpen measures staleness from.
  touched: number;
  decision?: SessionDecision;
  wait?: (r: PollReply) => void;
  picked: ((ok: boolean) => void)[];
}

export const PROMPT_ID = /^[A-Za-z0-9_-]{1,32}$/;
const TEXT_MAX = 500;
const KEYS = new Set(['prompt', 'choice', 'message']);

// A room's place on the board: no session id can hold a ':'.
export const roomKey = (room: string): string => `room:${room}`;

// The prompts the plugin's hooks wait on, and those of rooms that cannot be typed into. A decision is the hook's until its response was written (delivered): a poll
// that dies before that does not consume it, and the next poll gets it again.
export class DecisionBoard {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners: ((session: string, prompt: string, d: SessionDecision) => void)[] = [];
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly staleMs: number;

  constructor(opts: { now?: () => number; holdMs?: number; staleMs?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.holdMs = opts.holdMs ?? HOLD_MS;
    this.staleMs = opts.staleMs ?? STALE_MS;
  }

  open(session: string, prompt: string): void {
    const at = this.now();
    // A decision nobody came for within staleMs is the hook's death, not a delay.
    for (const e of [...this.entries.values()]) if (e.decision !== undefined && at - e.touched >= this.staleMs) this.drop(e);
    const key = keyOf(session, prompt);
    const old = this.entries.get(key);
    if (old !== undefined) this.drop(old);
    this.entries.set(key, { session, prompt, touched: at, picked: [] });
    while (this.entries.size > MAX_OPEN) this.drop(this.entries.values().next().value!);
  }

  isOpen(session: string, prompt: string): boolean {
    const e = this.entries.get(keyOf(session, prompt));
    return e !== undefined && e.decision === undefined && this.now() - e.touched < this.staleMs;
  }

  poll(session: string, prompt: string, closed: Promise<void>): Promise<PollReply> {
    const e = this.entries.get(keyOf(session, prompt));
    if (e === undefined) return Promise.resolve({ kind: 'gone' });
    e.touched = this.now();
    if (e.decision !== undefined) return Promise.resolve({ kind: 'decision', decision: e.decision });
    // One waiter per prompt: a newer poll means the older connection is not the one the hook reads.
    e.wait?.({ kind: 'wait' });
    return new Promise((resolve) => {
      let done = false;
      const settle = (r: PollReply): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (e.wait === settle) delete e.wait;
        if (r.kind === 'wait') e.touched = this.now();
        resolve(r);
      };
      const timer = setTimeout(() => settle({ kind: 'wait' }), this.holdMs);
      timer.unref();
      e.wait = settle;
      void closed.then(() => settle({ kind: 'wait' }));
    });
  }

  // The poll's response was written: the decision is the hook's now.
  delivered(session: string, prompt: string): void {
    const e = this.entries.get(keyOf(session, prompt));
    if (e?.decision === undefined) return;
    const decision = e.decision;
    this.entries.delete(keyOf(session, prompt));
    for (const ok of e.picked) ok(true);
    for (const fn of this.listeners) {
      try {
        fn(session, prompt, decision);
      } catch (err) {
        warnOnce(`a decision listener failed: ${message(err)}`);
      }
    }
  }

  decide(session: string, prompt: string, d: SessionDecision): 'ok' | 'moved' {
    const e = this.entries.get(keyOf(session, prompt));
    if (e === undefined || e.decision !== undefined) return 'moved';
    e.decision = d;
    e.touched = this.now();
    e.wait?.({ kind: 'decision', decision: d });
    return 'ok';
  }

  pickedUp(session: string, prompt: string, ms: number): Promise<boolean> {
    const e = this.entries.get(keyOf(session, prompt));
    if (e === undefined) return Promise.resolve(false);
    return new Promise((resolve) => {
      const ok = (v: boolean): void => {
        clearTimeout(timer);
        e.picked = e.picked.filter((f) => f !== ok);
        resolve(v);
      };
      const timer = setTimeout(() => ok(false), ms);
      timer.unref();
      e.picked.push(ok);
    });
  }

  // A decision not yet delivered goes too: the prompt was answered in the session or moved on, and a late click must never be printed into it.
  close(session: string, prompt: string): void {
    const e = this.entries.get(keyOf(session, prompt));
    if (e !== undefined) this.drop(e);
  }

  closeSession(session: string): void {
    for (const e of [...this.entries.values()]) if (e.session === session) this.drop(e);
  }

  onDelivered(fn: (session: string, prompt: string, d: SessionDecision) => void): void {
    this.listeners.push(fn);
  }

  private drop(e: Entry): void {
    this.entries.delete(keyOf(e.session, e.prompt));
    e.wait?.({ kind: 'gone' });
    for (const ok of [...e.picked]) ok(false);
  }
}

const keyOf = (session: string, prompt: string): string => `${session}\0${prompt}`;

export type AnswerOptions =
  | { kind: 'permission'; choices: ('yes-once' | 'no')[] }
  | { kind: 'question'; labels: string[] }
  | { kind: 'none'; why: 'approve it in the session' | 'answer it in the session' };

const APPROVE: AnswerOptions = { kind: 'none', why: 'approve it in the session' };
const ANSWER: AnswerOptions = { kind: 'none', why: 'answer it in the session' };

// The lines the panel's input box shows without scrolling (lounge/style.css): a longer input could hide its end.
export const BOX_LINES = 12;

export const overBox = (block: Block): boolean => (block.input ?? block.detail).split('\n').length > BOX_LINES;

// What the lounge may send back for a session's prompt (Ruling 13), in one place. `hidden` is the filtered view's own
// mark: the panel only ever holds that, never the raw characters blockHidden reads.
export function answerOptions(block: Block): AnswerOptions {
  if (block.tool === '') return ANSWER;
  if (block.kind === 'permission') {
    if (block.tool === 'ExitPlanMode' || block.sandboxOff === true) return APPROVE;
    return { kind: 'permission', choices: block.truncated === true || overBox(block) ? ['no'] : ['yes-once', 'no'] };
  }
  const qs = block.questions ?? [];
  const q = qs[0];
  if (q === undefined || qs.length !== 1 || q.multiSelect === true || block.truncated === true || block.hidden === true || blockHidden(block)) return ANSWER;
  return { kind: 'question', labels: q.options.map((o) => o.label) };
}

const bad = (error: string): AnswerReply => ({ status: 400, error });

export async function answerSession(sessions: LiveSessions, board: DecisionBoard, session: string, body: unknown): Promise<AnswerReply> {
  if (!isSessionId(session)) return bad('invalid session id');
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return bad('the body must be a JSON object');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !KEYS.has(k))) return bad('the body holds only prompt, choice and message');
  const { prompt, choice, message } = b;
  if (typeof prompt !== 'string' || !PROMPT_ID.test(prompt)) return bad('invalid prompt id');
  if (typeof choice !== 'string' || choice === '' || choice.length > TEXT_MAX) return bad(`choice must be a text of 1 to ${TEXT_MAX} characters`);
  if (message !== undefined && (typeof message !== 'string' || message.length > TEXT_MAX || unsafeLine(message))) return bad(`message must be plain text of at most ${TEXT_MAX} characters`);

  // From here to decide there is no await: a second click cannot slip between the check and the decision.
  const block = sessions.live(session) ? sessions.block(session) : undefined;
  if (block === undefined || block.promptId !== prompt || !board.isOpen(session, prompt)) return { status: 409, error: MOVED };
  const options = answerOptions(block);
  let decision: SessionDecision;
  if (options.kind === 'none') return bad(options.why);
  if (options.kind === 'permission') {
    if (choice === 'yes-once') {
      if (!options.choices.includes('yes-once')) return bad('approve it in the session');
      decision = { behavior: 'allow' };
    } else if (choice === 'no' && options.choices.includes('no')) {
      decision = { behavior: 'deny', message: message?.trim() || DEFAULT_DENY };
    } else return bad('choice must be yes-once or no');
  } else {
    if (!options.labels.includes(choice)) return bad('choice must be one of the offered options');
    decision = { behavior: 'answer', label: choice };
  }
  if (board.decide(session, prompt, decision) === 'moved') return { status: 409, error: MOVED };
  if (await board.pickedUp(session, prompt, DELIVER_MS)) return { ok: true, lines: ['answered'] };
  return { ok: true, needsYou: true, lines: [NOT_PICKED] };
}
