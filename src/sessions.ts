import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { warnOnce } from './floors.js';
import type { HookLine } from './events.js';
import { findTranscript, roots, under, type OutsideScan, type OutsideSession } from './outside.js';
import { maitreHome } from './paths.js';
import { transcriptStamp, transcriptTurns } from './minutes.js';
import { message, shownText } from './pending.js';
import { readIndex } from './projects.js';
import { dropBlock, modelKey, reduce, sessionPrompt, shownBlock, type Block, type LiveState, type OutsideInfo, type RoomState } from './room-state.js';
import { PLACE_TTL_MS, placeFor, type Place } from './session-place.js';
import { isSessionId, safeBody } from './text.js';
import { claudeProjectsDir } from './transcripts.js';

export const ENTRYPOINTS = ['cli', 'claude-desktop'] as const;
export const NO_REGISTRY_MS = 30 * 60_000;
export const MISSES_TO_LEAVE = 2;
export const SHOW_GRACE_MS = 5_000;
export const MAX_SESSIONS = 200;
// A session that ended with no registry facts: how long the registry still listing it is taken for a dying process.
export const ENDED_GRACE_MS = 10_000;
// A session with no transcript is looked up again after this long, not at every view.
export const NO_TRANSCRIPT_MS = 5_000;

const TASK_MAX = 120;
const LABEL_MAX = 40;
const FOLDER_MAX = 80;
const REPLY_MAX = 500;
const REPLY_TAIL_BYTES = 256 * 1024;
const REPLY_CACHE = 256;
const ENDED_KEPT = 1000;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

export const sessionKey = (session: string): string => `@${session}`;

export interface SessionsDeps {
  now?: () => number;
  place?: (cwd: string, addDirs: string[]) => Promise<Place>;
  isRoomSession?: (session: string) => boolean;
  openPrompt?: (session: string, prompt: string) => boolean;
  promptGone?: (session: string, prompt: string) => void;
  sessionGone?: (session: string) => void;
  interactive?: (session: string) => boolean;
  actions?: (f: OutsideSession) => Pick<OutsideInfo, 'open' | 'message'>;
  lastReply?: (session: string) => string | undefined;
}

interface Entry {
  session: string;
  // The reducer's own return value: it carries its private bookkeeping into the next reduce.
  reduced?: RoomState;
  // What the plugin's lines said, for a session the registry does not (yet) list.
  cwd?: string;
  entrypoint?: string;
  permissionMode?: string;
  firstLine?: number;
  lastLine?: number;
  facts?: OutsideSession;
  found: boolean;
  misses: number;
  // The registry showed 'waiting' since the current block opened: only then does leaving it mean the prompt is over.
  waitSeen: boolean;
  // Folded from replayed lines with no live hook line since: the registry's status is the truer one.
  replayed: boolean;
  // No transcript was found for the coarse reply: not looked for again before this time.
  noReplyUntil?: number;
  coarse?: { state: LiveState; since: number };
  placeFor?: string;
  // When the place was last asked for, and which ask is current: a branch can change under the same folder.
  placedAt?: number;
  placeAsk?: number;
  place?: Place;
  outdated: boolean;
  shown: boolean;
  sent?: string;
}

const clipBody = (s: string, max: number): string => {
  const chars = [...safeBody(s).trim()];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
};

function defaultLastReply(env: NodeJS.ProcessEnv): (session: string) => string | undefined {
  const cache = new Map<string, { path: string; stamp: string; reply: string | undefined }>();
  return (session) => {
    const hit = cache.get(session);
    let path = hit?.path;
    let stamp = path === undefined ? undefined : transcriptStamp(path, session, env);
    if (stamp === undefined) {
      path = findTranscript(claudeProjectsDir(env), session);
      stamp = path === undefined ? undefined : transcriptStamp(path, session, env);
      if (path === undefined || stamp === undefined) {
        cache.delete(session);
        return undefined;
      }
    }
    if (hit !== undefined && hit.stamp === stamp && hit.path === path) return hit.reply;
    const reply = transcriptTurns(path!, session, env, REPLY_TAIL_BYTES).reverse().find((t) => t.who === 'assistant')?.text;
    if (cache.size >= REPLY_CACHE) cache.delete(cache.keys().next().value!);
    cache.set(session, { path: path!, stamp, reply });
    return reply;
  };
}

// Every Claude Code session that is no room's, folded from the plugin's lines and the registry scan.
export class LiveSessions {
  private readonly entries = new Map<string, Entry>();
  // Sessions that sent their SessionEnd, when, and the registry's process for them: a late line of theirs does not bring
  // the figure back, a SessionStart does, and so does the registry listing another process for the id (a resume whose
  // SessionStart was lost). With no process known, the registry listing it ENDED_GRACE_MS later counts.
  private readonly ended = new Map<string, { at: number; pid?: number; procStart?: string }>();
  // The last scan's ids with a live registry entry that is not interactive: the grace never shows them.
  private notInteractive = new Set<string>();
  private readonly listeners = new Set<(s: RoomState) => void>();
  private readonly now: () => number;
  private readonly home: string;
  private readonly place: (cwd: string, addDirs: string[]) => Promise<Place>;
  private readonly lastReply: (session: string) => string | undefined;
  private readonly maitreRoots: string[];

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly deps: SessionsDeps = {},
  ) {
    this.now = deps.now ?? Date.now;
    this.home = env.HOME || homedir();
    this.place = deps.place ?? (async (cwd, addDirs) => placeFor(cwd, addDirs, readIndex(env), env, this.now));
    this.lastReply = deps.lastReply ?? defaultLastReply(env);
    this.maitreRoots = roots(maitreHome(env));
  }

  // The one gate for a plugin line, with no side effect: a room's session, an entrypoint that is not interactive,
  // anything but a Claude hook event, an ended session's late line and a session past MAX_SESSIONS are all refused.
  private refusal(line: HookLine): 'drop' | 'full' | undefined {
    const session = line.session;
    if (!isSessionId(session) || typeof line.event !== 'string' || line.event.startsWith('Maitre')) return 'drop';
    if (!(ENTRYPOINTS as readonly unknown[]).includes(line.entrypoint) || this.deps.isRoomSession?.(session) === true) return 'drop';
    // The registry scan's rule too: a Claude working in maître's own home is maître's.
    if (typeof line.cwd === 'string' && isAbsolute(line.cwd) && under(line.cwd, this.maitreRoots)) return 'drop';
    if (this.entries.has(session)) return undefined;
    if (this.ended.has(session) && line.event !== 'SessionStart') return 'drop';
    return this.entries.size >= MAX_SESSIONS ? 'full' : undefined;
  }

  // Whether apply would take this line: the caller issues nothing for a line that is refused.
  takes(line: HookLine): boolean {
    return this.refusal(line) === undefined;
  }

  // A plugin line; false when the gate refused it.
  apply(line: HookLine, opts: { replay?: true } = {}): boolean {
    const refused = this.refusal(line);
    if (refused === 'full') warnOnce(`more than ${MAX_SESSIONS} Claude Code sessions: the newer ones are not shown`);
    if (refused !== undefined) return false;
    const session = line.session;
    const at = opts.replay === true ? line.ts : this.now();
    let e = this.entries.get(session);
    if (e === undefined) {
      this.ended.delete(session);
      e = this.open(session);
      if (e === undefined) return false;
      e.shown = this.deps.interactive?.(session) === true;
    }
    if (e.firstLine === undefined) e.firstLine = at;
    e.lastLine = at;
    e.replayed = opts.replay === true;
    // A live line passed the protocol check: the plugin was updated.
    if (opts.replay !== true) e.outdated = false;
    if (typeof line.cwd === 'string' && isAbsolute(line.cwd) && !CONTROL.test(line.cwd)) e.cwd = line.cwd;
    if (typeof line.entrypoint === 'string') e.entrypoint = line.entrypoint;
    if (typeof line.permission_mode === 'string') e.permissionMode = line.permission_mode;
    const prev = e.reduced;
    // Only a maître line leaves a state undefined, and those were refused above.
    const next = reduce(prev, { ...line, room: sessionKey(session) })!;
    if (line.event === 'PermissionRequest' && next.block !== undefined && next.block !== prev?.block) next.block = sessionPrompt(next.block, line);
    e.reduced = next;
    this.blockMoved(e, prev?.block, next.block);
    if (next.state === 'exit') {
      this.leave(e, at, true);
      this.sweep();
      return true;
    }
    this.settle(e);
    this.sweep();
    return true;
  }

  // Registry facts. Anything the plugin has not said comes from here, and a session the registry stops listing leaves.
  scanned(scan: OutsideScan): void {
    const at = this.now();
    const unknown = new Set(scan.unreadable);
    this.notInteractive = new Set(scan.other ?? []);
    const listed = new Set<string>();
    for (const f of scan.sessions) {
      if (!isSessionId(f.session) || this.deps.isRoomSession?.(f.session) === true) continue;
      const gone = this.ended.get(f.session);
      if (gone !== undefined) {
        const same = gone.pid === undefined ? at - gone.at < ENDED_GRACE_MS : f.pid === gone.pid && f.procStart === gone.procStart;
        if (same) continue;
        this.ended.delete(f.session);
      }
      let e = this.entries.get(f.session);
      if (e === undefined) {
        e = this.open(f.session);
        if (e === undefined) continue;
      }
      listed.add(f.session);
      e.facts = f;
      e.found = true;
      e.misses = 0;
      e.shown = true;
      const block = e.reduced?.block;
      if (block !== undefined) {
        if (f.status === 'waiting') e.waitSeen = true;
        else if (e.waitSeen || e.replayed) this.registryClosed(e, at, f.status === 'idle');
      }
      if (e.replayed && f.status === 'idle' && e.reduced?.state === 'work') e.reduced = { ...e.reduced, state: 'ready', since: at, updatedAt: at };
      const state = coarseState(f);
      if (e.coarse?.state !== state) e.coarse = { state, since: f.since ?? at };
    }
    for (const e of [...this.entries.values()]) {
      if (listed.has(e.session)) continue;
      if (e.found) {
        if (e.facts !== undefined && unknown.has(e.facts.pid)) continue;
        if (++e.misses >= MISSES_TO_LEAVE) this.leave(e, at, false);
      } else if (e.reduced !== undefined && e.lastLine !== undefined && at - e.lastLine >= NO_REGISTRY_MS) {
        this.leave(e, at, false);
      }
    }
    this.sweep();
    for (const e of this.entries.values()) this.settle(e);
  }

  outdated(session: string): void {
    const e = this.entries.get(session);
    if (e === undefined || e.outdated) return;
    e.outdated = true;
    this.refresh(e);
  }

  // A prompt answered from the lounge: the block it was for is over.
  answered(session: string, prompt: string, denied: boolean): void {
    const e = this.entries.get(session);
    if (e?.reduced?.block?.promptId !== prompt) return;
    e.reduced = dropBlock(e.reduced, this.now(), denied);
    e.waitSeen = false;
    this.refresh(e);
  }

  live(session: string): boolean {
    return this.entries.has(session);
  }

  block(session: string): Block | undefined {
    return this.entries.get(session)?.reduced?.block;
  }

  facts(session: string): OutsideSession | undefined {
    return this.entries.get(session)?.facts;
  }

  view(session: string): RoomState | undefined {
    const e = this.entries.get(session);
    return e?.shown === true ? this.viewOf(e) : undefined;
  }

  states(): RoomState[] {
    return [...this.entries.values()]
      .filter((e) => e.shown)
      .map((e) => this.viewOf(e))
      .sort((a, b) => (a.room < b.room ? -1 : a.room > b.room ? 1 : 0));
  }

  on(fn: (s: RoomState) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private open(session: string): Entry | undefined {
    if (this.entries.size >= MAX_SESSIONS) {
      warnOnce(`more than ${MAX_SESSIONS} Claude Code sessions: the newer ones are not shown`);
      return undefined;
    }
    const e: Entry = { session, found: false, misses: 0, waitSeen: false, replayed: false, outdated: false, shown: false };
    this.entries.set(session, e);
    return e;
  }

  // The prompt the reducer's block held is over when the block no longer holds that id.
  private blockMoved(e: Entry, was: Block | undefined, now: Block | undefined): void {
    if (was === now) return;
    e.waitSeen = false;
    if (was?.promptId !== undefined && was.promptId !== now?.promptId) this.deps.promptGone?.(e.session, was.promptId);
  }

  // The registry says the session is no longer waiting: idle means its turn ended, so a denial's outcome.
  private registryClosed(e: Entry, at: number, idle: boolean): void {
    const was = e.reduced!.block;
    e.reduced = dropBlock(e.reduced!, at, idle);
    e.waitSeen = false;
    this.blockMoved(e, was, undefined);
  }

  // A plugin session with no word from the registry stays hidden until it is known interactive or SHOW_GRACE_MS has passed;
  // one the registry lists only as not interactive stays hidden.
  private sweep(): void {
    const at = this.now();
    for (const e of this.entries.values()) {
      if (!e.shown && e.firstLine !== undefined && at - e.firstLine >= SHOW_GRACE_MS && !this.notInteractive.has(e.session)) {
        e.shown = true;
        this.settle(e);
      }
    }
  }

  private settle(e: Entry): void {
    this.refresh(e);
    this.ensurePlace(e);
  }

  private ensurePlace(e: Entry): void {
    const cwd = e.facts?.cwd ?? e.cwd;
    const at = this.now();
    if (cwd === undefined || (e.placeFor === cwd && e.placedAt !== undefined && at - e.placedAt < PLACE_TTL_MS)) return;
    if (e.placeFor !== cwd) delete e.place;
    e.placeFor = cwd;
    e.placedAt = at;
    const ask = (e.placeAsk ?? 0) + 1;
    e.placeAsk = ask;
    const found = (p: Place): void => {
      if (this.entries.get(e.session) !== e || e.placeAsk !== ask) return;
      e.place = p;
      this.refresh(e);
    };
    this.place(cwd, e.facts?.addDirs ?? []).then(found, () => found({}));
  }

  private leave(e: Entry, at: number, ended: boolean): void {
    const view = e.shown ? this.viewOf(e) : undefined;
    const open = e.reduced?.block?.promptId;
    if (open !== undefined) this.deps.promptGone?.(e.session, open);
    this.entries.delete(e.session);
    if (ended) {
      this.ended.delete(e.session);
      this.ended.set(e.session, { at, ...(e.facts !== undefined ? { pid: e.facts.pid, procStart: e.facts.procStart } : {}) });
      if (this.ended.size > ENDED_KEPT) this.ended.delete(this.ended.keys().next().value!);
    }
    this.deps.sessionGone?.(e.session);
    if (view === undefined) return;
    const { block: _gone, ...rest } = view;
    this.emit({ ...rest, state: 'exit', since: at, updatedAt: at });
  }

  private refresh(e: Entry): void {
    if (!e.shown) return;
    const view = this.viewOf(e);
    const json = JSON.stringify(view);
    if (json === e.sent) return;
    e.sent = json;
    this.emit(view);
  }

  private emit(view: RoomState): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(view);
      } catch (err) {
        warnOnce(`a session listener failed: ${message(err)}`);
      }
    }
  }

  private viewOf(e: Entry): RoomState {
    const f = e.facts;
    const r = e.reduced;
    const key = sessionKey(e.session);
    const base: RoomState = r !== undefined ? { ...r } : this.coarseView(e, key);
    if (r?.block !== undefined) {
      const block = { ...shownBlock(r.block) };
      if (block.promptId !== undefined && this.deps.openPrompt?.(e.session, block.promptId) !== true) delete block.promptId;
      base.block = block;
    }
    const cwd = f?.cwd ?? e.cwd;
    const entrypoint = f?.entrypoint ?? e.entrypoint;
    const host: OutsideInfo['host'] = f?.host ?? (entrypoint === 'claude-desktop' ? 'desktop' : 'unknown');
    const acts = f === undefined ? {} : (this.deps.actions?.(f) ?? {});
    const outside: OutsideInfo = {
      host,
      plugin: r !== undefined,
      label: shownText(f?.name ?? ((cwd !== undefined ? basename(cwd) : '') || e.session.slice(0, 8)), LABEL_MAX),
      folder: cwd === undefined ? '' : shownText(this.tilde(cwd), FOLDER_MAX),
      ...(acts.open !== undefined ? { open: acts.open } : {}),
      ...(acts.message === true ? { message: true as const } : {}),
      ...(e.permissionMode === 'bypassPermissions' || host === 'desktop' ? { mayHold: true as const } : {}),
      ...(e.outdated ? { outdated: true as const } : {}),
    };
    const place = e.place;
    return {
      ...base,
      room: key,
      session: e.session,
      task: shownText(base.task !== '' ? base.task : (f?.name ?? ''), TASK_MAX),
      ...(place?.project !== undefined ? { project: place.project } : {}),
      ...(place?.branch !== undefined ? { branch: place.branch } : {}),
      ...(place !== undefined ? { kind: place.project !== undefined ? ('code' as const) : ('scratch' as const) } : {}),
      outside,
    };
  }

  private coarseView(e: Entry, key: string): RoomState {
    const f = e.facts;
    const coarse = e.coarse ?? { state: 'work' as const, since: this.now() };
    const now = this.now();
    let reply: string | undefined;
    if (e.noReplyUntil === undefined || now >= e.noReplyUntil) {
      reply = this.lastReply(e.session);
      if (reply === undefined) e.noReplyUntil = now + NO_TRANSCRIPT_MS;
      else delete e.noReplyUntil;
    }
    return {
      room: key,
      session: e.session,
      model: modelKey(f?.model),
      state: coarse.state,
      since: coarse.since,
      updatedAt: f?.since ?? coarse.since,
      task: '',
      steps: [],
      ...(reply !== undefined && reply.trim() !== '' ? { reply: clipBody(reply, REPLY_MAX) } : {}),
      ...(coarse.state === 'blocked' ? { block: { kind: f?.waitingFor === 'permission prompt' ? ('permission' as const) : ('question' as const), tool: '', detail: '' } } : {}),
      subagents: [],
    };
  }

  private tilde(cwd: string): string {
    if (this.home === '' || this.home === '/') return cwd;
    if (cwd === this.home) return '~';
    return cwd.startsWith(`${this.home}/`) ? `~${cwd.slice(this.home.length)}` : cwd;
  }
}

function coarseState(f: OutsideSession): LiveState {
  if (f.status === 'idle') return 'ready';
  if (f.status === 'waiting') return 'blocked';
  return 'work';
}
