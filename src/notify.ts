import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { cleanEnv } from './env.js';
import { answerBlock, displayEnv, offersChoice, type AnswerReply } from './lounge-reception.js';
import { shownText } from './pending.js';
import { DECLARED_TOOL, type Block, type RoomState } from './room-state.js';

// A desktop notification for a room that needs you, with a button per option it can answer from there. A
// button goes through answerBlock, the answer route's own checks, so a block that moved on is refused.
export interface NotifierDeps {
  spawn?: typeof spawn;
  // Whether this notify-send takes --action (default: its --help mentions it). A yes is kept; a no or a
  // timeout is asked again after REPROBE_MS.
  actions?: (env: NodeJS.ProcessEnv) => Promise<boolean>;
  displayEnv?: (env: NodeJS.ProcessEnv) => Promise<NodeJS.ProcessEnv | undefined>;
  answer?: (room: string, body: Record<string, unknown>) => Promise<AnswerReply>;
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

function identity(room: string, block: Block): string {
  if (block.tool === DECLARED_TOOL && block.since !== undefined) return `${room}\0declared\0${block.since}`;
  if (block.toolUseId !== undefined) return `${room}\0tool\0${block.toolUseId}`;
  return `${room}\0other\0${block.kind}\0${block.tool}\0${block.detail}`;
}

interface Shown {
  body: string;
  // Per button key: its label and the answer it sends.
  choices: Map<string, { label: string; answer: Record<string, unknown> }>;
}

const TRUST_YES = 'Trust this folder';
const TRUST_NO = 'No (Claude exits)';

// Options only for a block the answer route takes one for: a single question asked by the hook, or a declared
// block of the room's Claude, or maître's folder-trust note, in a registered room. Permissions, multiSelect,
// several questions, maître's other notes and rooms run by hand: the tab.
function describe(block: Block, registered: boolean): Shown {
  const qs = block.questions ?? [];
  const single = qs.length === 1 ? qs[0]! : undefined;
  const choices: Shown['choices'] = new Map();
  if (block.tool === DECLARED_TOOL && block.starting === true && block.trust === true) {
    const body = bodyText(block.folder !== undefined ? `Trust this folder? ${block.folder}` : block.detail);
    if (registered && block.since !== undefined && block.hidden !== true) {
      choices.set('trust', { label: TRUST_YES, answer: { blockSince: block.since, trust: 'yes' } });
      choices.set('no', { label: TRUST_NO, answer: { blockSince: block.since, trust: 'no' } });
    }
    return { body, choices };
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
  return { body, choices };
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

  const plain =
    deps.plain ??
    ((title: string, body: string, e: NodeJS.ProcessEnv) => {
      if (stopped) return;
      hold(track(run('notify-send', [APP, '--', title, body], { env: e, stdio: 'ignore' })).then(() => {}));
    });

  const show = async (room: string, block: Block, registered: boolean) => {
    const { body, choices } = describe(block, registered);
    const title = `maître · ${bodyText(room)}`;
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
    plain(title, bodyText(resultLine(await answer(room, choice.answer))), e);
  };

  const notifyBlock = (room: string, block: Block, registered: boolean): void => {
    if (stopped || block.answered === true) return;
    const id = identity(room, block);
    if (notified.has(id)) return;
    remember(id);
    hold(show(room, block, registered).catch((err: unknown) => warn(`maitre: notification for ${room}: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`)));
  };

  // A room sent with no kind and no record is still starting: maître may not have written its record yet. Its
  // block waits, unremembered, for the next send, once the record lands or the lounge's start grace ends.
  const roomUpdate = (room: RoomState): void => {
    if (room.registered !== true && room.kind === undefined) return;
    if (room.state === 'blocked' && room.block !== undefined) notifyBlock(room.room, room.block, room.registered === true);
  };

  return {
    notifyBlock,
    roomUpdate,
    watch(rooms) {
      for (const r of rooms.snapshot()) if (r.block !== undefined) remember(identity(r.room, r.block));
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
