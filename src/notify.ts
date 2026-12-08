import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { cleanEnv } from './env.js';
import { NO_WINDOWS_NOTICES, OSASCRIPT_FAILED, osascriptArgs } from './open-app.js';
import { answerBlock, displayEnv, offersChoice, type AnswerReply } from './lounge-reception.js';
import { shownText } from './pending.js';
import { answerOptions } from './session-decisions.js';
import { DECLARED_TOOL, type Block, type RoomState } from './room-state.js';

// A desktop notification for a room or session that needs you, with a button per option it can answer from there.
// A button goes through the answer route's own checks (answerBlock for a room, answerSession for a session), so a
// block that moved on is refused.
export interface NotifierDeps {
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
  // Whether this notify-send takes --action (default: its --help mentions it). A yes is kept; a no or a
  // timeout is asked again after REPROBE_MS.
  actions?: (env: NodeJS.ProcessEnv) => Promise<boolean>;
  displayEnv?: (env: NodeJS.ProcessEnv) => Promise<NodeJS.ProcessEnv | undefined>;
  answer?: (room: string, body: Record<string, unknown>) => Promise<AnswerReply>;
  answerSession?: (session: string, body: Record<string, unknown>) => Promise<AnswerReply>;
  // A notification without buttons; the body is ready to show.
  plain?: (title: string, body: string, env: NodeJS.ProcessEnv) => void;
  // The "Open lounge" button, with the desktop's environment.
  open: (env: NodeJS.ProcessEnv) => void;
  waitMs?: number;
  // How long a notify-send has after SIGTERM before SIGKILL.
  killMs?: number;
  helpMs?: number;
  now?: () => number;
  warn?: (line: string) => void;
}

export interface BlockNotifier {
  // Once per block (its toolUseId, or a declared block's since); never waits for the notification. Only a
  // registered room (one maître opened) gets option buttons: the answer route refuses any other.
  notifyBlock(room: string, block: Block, registered: boolean): void;
  roomUpdate(room: RoomState): void;
  // The blocks the lounge holds now were there before it started: only blocks after them are notified.
  watch(rooms: { snapshot(): RoomState[]; on(fn: (room: RoomState) => void): () => void }): void;
  idle(): Promise<void>;
  // Kills every notify-send still waiting (idle() resolves once they are gone); nothing is notified after it.
  stop(): void;
}

const APP = '--app-name=maître';
const OPEN = 'open';
const WAIT_MS = 10 * 60_000;
const HELP_MS = 2_000;
const KILL_MS = 3_000;
const REPROBE_MS = 5 * 60_000;
const LABEL_MAX = 40;
const BODY_MAX = 200;
const MAX_CHOICES = 3;
const MAX_STDOUT = 1024;
const MAX_NOTIFIED = 2_000;

const flat = (s: string) => s.replace(/[\t\n\r ]+/g, ' ').trim();
const label = (s: string) => shownText(flat(s), LABEL_MAX);
// Notification servers read the body as markup.
const bodyText = (s: string) => shownText(flat(s), BODY_MAX).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// macOS shows it as it is.
const unmarked = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function blockIdentity(room: string, block: Block): string {
  if (block.tool === DECLARED_TOOL && block.since !== undefined) return `${room}\0declared\0${block.since}`;
  if (block.toolUseId !== undefined) return `${room}\0tool\0${block.toolUseId}`;
  return `${room}\0other\0${block.kind}\0${block.tool}\0${block.detail}`;
}

// A session's prompt, or its coarse block when it has none; r.block is set.
function identity(r: RoomState): string {
  const block = r.block!;
  if (r.outside === undefined) return blockIdentity(r.room, block);
  return block.promptId !== undefined ? `${r.room}\0prompt\0${block.promptId}` : `${r.room}\0coarse\0${r.since}`;
}

interface Shown {
  body: string;
  send: (body: Record<string, unknown>) => Promise<AnswerReply>;
  // Per button key: its label and the answer it sends.
  choices: Map<string, { label: string; answer: Record<string, unknown> }>;
}

const TRUST_YES = 'Trust this folder';
const TRUST_NO = 'No (Claude exits)';

// Options only for a block the answer route takes one for: a single question asked by the hook, or a declared
// block of the room's Claude, or maître's folder-trust note, in a registered room. Permissions, multiSelect,
// several questions, maître's other notes and rooms run by hand: the tab.
function describe(block: Block, registered: boolean, send: Shown['send']): Shown {
  const qs = block.questions ?? [];
  const single = qs.length === 1 ? qs[0]! : undefined;
  const choices: Shown['choices'] = new Map();
  if (block.tool === DECLARED_TOOL && block.starting === true && block.trust === true) {
    const body = bodyText(block.folder !== undefined ? `Trust this folder? ${block.folder}` : block.detail);
    if (registered && block.since !== undefined && block.hidden !== true) {
      choices.set('trust', { label: TRUST_YES, answer: { blockSince: block.since, trust: 'yes' } });
      choices.set('no', { label: TRUST_NO, answer: { blockSince: block.since, trust: 'no' } });
    }
    return { body, send, choices };
  }
  const body = bodyText(single?.question ?? block.detail);
  const declared = block.tool === DECLARED_TOOL;
  let id: Record<string, unknown> = {};
  if (registered && declared && block.starting !== true && block.since !== undefined) id = { blockSince: block.since };
  else if (registered && !declared && block.kind === 'question' && block.toolUseId !== undefined) id = { toolUseId: block.toolUseId };
  if (Object.keys(id).length > 0 && single !== undefined && single.multiSelect !== true && block.hidden !== true) {
    // Two options whose clipped buttons read the same cannot be told apart: neither is offered.
    const shown = single.options.map((o) => label(o.label));
    single.options.forEach((o, i) => {
      if (choices.size < MAX_CHOICES && offersChoice(o.label, declared) && shown.indexOf(shown[i]!) === shown.lastIndexOf(shown[i]!)) choices.set(`o${i + 1}`, { label: o.label, answer: { ...id, choice: o.label } });
    });
  }
  return { body, send, choices };
}

// A notification approves only what its body shows in full: a one-line Bash command with nothing else that changes
// what runs (the reducer sets `command` only then), whole within the body.
function shownWhole(block: Block): boolean {
  if (block.tool !== 'Bash' || block.command === undefined || block.sandboxOff === true || block.truncated === true) return false;
  const text = `Bash: ${block.command}`;
  return block.detail === block.command && !/[\r\n]/.test(block.command) && shownText(flat(text), BODY_MAX) === text;
}

// Buttons for a session's prompt come from answerOptions, and yes only when shownWhole; this turns them into notification actions.
function describeSession(r: RoomState, block: Block, send: Shown['send'] | undefined): Shown {
  const qs = block.questions ?? [];
  const body = bodyText(
    block.tool === ''
      ? `needs you (${block.kind})`
      : block.kind === 'question' && qs.length === 1 && qs[0]!.question !== ''
        ? qs[0]!.question
        : block.detail !== ''
          ? `${block.tool}: ${block.detail}`
          : block.tool,
  );
  const choices: Shown['choices'] = new Map();
  const prompt = block.promptId;
  if (prompt !== undefined && r.outside?.plugin === true && send !== undefined) {
    const options = answerOptions(block);
    if (options.kind === 'permission') {
      if (options.choices.includes('yes-once') && shownWhole(block)) choices.set('yes', { label: 'Yes, this time', answer: { prompt, choice: 'yes-once' } });
      if (options.choices.includes('no')) choices.set('no', { label: 'No', answer: { prompt, choice: 'no' } });
    } else if (options.kind === 'question') {
      // Two options whose clipped buttons read the same cannot be told apart: neither is offered.
      const shown = options.labels.map(label);
      options.labels.forEach((l, i) => {
        if (choices.size < MAX_CHOICES && shown.indexOf(shown[i]!) === shown.lastIndexOf(shown[i]!)) choices.set(`o${i + 1}`, { label: l, answer: { prompt, choice: l } });
      });
    }
  }
  return { body, send: send ?? (async () => ({ status: 400, error: 'not available' })), choices };
}

function probeActions(env: NodeJS.ProcessEnv, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile('notify-send', ['--help'], { env, timeout, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout) => resolve(err === null && stdout.includes('--action')));
    } catch {
      resolve(false);
    }
  });
}

function resultLine(r: AnswerReply): string {
  if ('error' in r) return r.error;
  if (r.ok && r.needsYou !== true) return 'answered';
  return r.lines[0] ?? 'not answered';
}

export function blockNotifier(env: NodeJS.ProcessEnv, deps: NotifierDeps): BlockNotifier {
  const run = deps.spawn ?? spawn;
  const display = deps.displayEnv ?? displayEnv;
  const answer = deps.answer ?? ((room, body) => answerBlock(room, body, env));
  const warn = deps.warn ?? ((l) => console.error(l));
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const offLinux = platform === 'darwin' || platform === 'win32';
  let noted = false;
  const notified = new Set<string>();
  // Each child with what ends it: SIGTERM, then SIGKILL if it is still there after killMs.
  const children = new Map<ChildProcess, () => void>();
  const pending = new Set<Promise<void>>();
  let probe: { result: Promise<boolean>; at: number; ok?: boolean } | undefined;
  let stopped = false;
  let unwatch: (() => void) | undefined;

  const remember = (id: string) => {
    notified.add(id);
    if (notified.size > MAX_NOTIFIED) notified.delete(notified.values().next().value!);
  };

  // A prompt whose id went stale keeps its block: it must not come back as a coarse one.
  const rememberBlock = (r: RoomState) => {
    remember(identity(r));
    if (r.outside !== undefined && r.block?.promptId !== undefined) remember(identity({ ...r, block: { ...r.block, promptId: undefined } }));
  };

  const hold = (p: Promise<void>) => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  const supports = (e: NodeJS.ProcessEnv): Promise<boolean> => {
    const t = now();
    if (probe === undefined || (probe.ok === false && t - probe.at >= REPROBE_MS)) {
      const p: NonNullable<typeof probe> = { result: (deps.actions ?? ((x) => probeActions(x, deps.helpMs ?? HELP_MS)))(e).catch(() => false), at: t };
      void p.result.then((ok) => (p.ok = ok));
      probe = p;
    }
    return probe.result;
  };

  // Every child is reaped: it exits, or is killed after waitMs or on stop.
  const track = (child: ChildProcess): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      let out = '';
      let done = false;
      let hard: NodeJS.Timeout | undefined;
      const end = () => {
        if (done || hard !== undefined) return;
        child.kill('SIGTERM');
        hard = setTimeout(() => {
          if (!done) child.kill('SIGKILL');
        }, deps.killMs ?? KILL_MS);
      };
      children.set(child, end);
      const timer = setTimeout(end, deps.waitMs ?? WAIT_MS);
      timer.unref();
      const finish = (code: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(hard);
        children.delete(child);
        resolve({ code, out });
      };
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (c: string) => {
        if (out.length < MAX_STDOUT) out += c;
      });
      child.on('error', () => finish(null));
      child.on('close', (code: number | null) => finish(code));
    });

  const note = (line: string) => {
    if (!noted) warn(`maitre: ${line}`);
    noted = true;
  };

  // No buttons off Linux, so nothing to wait for or open.
  const native = (title: string, body: string, e: NodeJS.ProcessEnv) => {
    if (stopped) return;
    if (platform === 'win32') return note(NO_WINDOWS_NOTICES);
    hold(
      track(run('osascript', osascriptArgs(unmarked(title), unmarked(body)), { env: e, stdio: 'ignore' })).then(({ code }) => {
        if (code !== 0 && !stopped) note(OSASCRIPT_FAILED);
      }),
    );
  };

  const plain =
    deps.plain ??
    (offLinux ? native : undefined) ??
    ((title: string, body: string, e: NodeJS.ProcessEnv) => {
      if (stopped) return;
      hold(track(run('notify-send', [APP, '--', title, body], { env: e, stdio: 'ignore' })).then(() => {}));
    });

  const show = async (title: string, { body, send, choices }: Shown) => {
    // Before display and supports: both run Linux tools.
    if (offLinux) return plain(title, body, cleanEnv(env));
    const e = cleanEnv((await display(env)) ?? env);
    if (stopped) return;
    if (!(await supports(e))) return plain(title, body, e);
    if (stopped) return;
    const buttons = [...choices].map(([k, c]) => `--action=${k}=${label(c.label)}`);
    const args = [APP, ...buttons, `--action=${OPEN}=Open lounge`, '--wait', '--', title, body];
    const { code, out } = await track(run('notify-send', args, { env: e, stdio: ['ignore', 'pipe', 'ignore'] }));
    if (stopped) return;
    // An error exit with nothing picked: a notify-send that does not know --action after all.
    if (code !== 0) return code !== null && out.trim() === '' ? plain(title, body, e) : undefined;
    const key = out.split('\n').map((l) => l.trim()).find((l) => l === OPEN || choices.has(l));
    if (key === OPEN) return deps.open(e);
    const choice = key === undefined ? undefined : choices.get(key);
    if (choice === undefined) return;
    plain(title, bodyText(resultLine(await send(choice.answer))), e);
  };

  const notifyBlock = (room: string, block: Block, registered: boolean): void => {
    if (stopped || block.answered === true) return;
    const id = blockIdentity(room, block);
    if (notified.has(id)) return;
    remember(id);
    fire(room, `maître · ${bodyText(room)}`, describe(block, registered, (b) => answer(room, b)));
  };

  const fire = (name: string, title: string, shown: Shown): void => {
    hold(show(title, shown).catch((err: unknown) => warn(`maitre: notification for ${name}: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`)));
  };

  const sessionUpdate = (r: RoomState, outside: NonNullable<RoomState['outside']>): void => {
    const block = r.block;
    if (stopped || r.state !== 'blocked' || block === undefined) return;
    if (notified.has(identity(r))) return;
    rememberBlock(r);
    const answerSession = deps.answerSession;
    fire(r.room, `maître · ${bodyText(outside.label)}`, describeSession(r, block, answerSession && ((b) => answerSession(r.session, b))));
  };

  // A room sent with no kind and no record is still starting: maître may not have written its record yet. Its
  // block waits, unremembered, for the next send, once the record lands or the lounge's start grace ends.
  const roomUpdate = (room: RoomState): void => {
    if (room.outside !== undefined) return sessionUpdate(room, room.outside);
    if (room.registered !== true && room.kind === undefined) return;
    if (room.state === 'blocked' && room.block !== undefined) notifyBlock(room.room, room.block, room.registered === true);
  };

  return {
    notifyBlock,
    roomUpdate,
    watch(rooms) {
      for (const r of rooms.snapshot()) if (r.block !== undefined) rememberBlock(r);
      unwatch?.();
      unwatch = rooms.on((r) => {
        try {
          roomUpdate(r);
        } catch (err) {
          warn(`maitre: notification for ${r.room}: ${(err as Error).message}`);
        }
      });
    },
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
    stop() {
      stopped = true;
      unwatch?.();
      unwatch = undefined;
      for (const end of children.values()) end();
    },
  };
}
