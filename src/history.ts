import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { readJsonLines, type SkipReason } from './jsonl-file.js';
import { textOf } from './minutes.js';
import type { PrValue } from './outcome-read.js';
import { maitreHome } from './paths.js';
import { CheckError } from './pending.js';
import { parseViewState, type Gh } from './pr-watch.js';
import type { Project } from './projects.js';
import { MODEL } from './room-open.js';
import { modelKey, type ModelKey } from './room-state.js';
import { isTaskType, type TaskType } from './task-types.js';

const DAY = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;

export const HISTORY = {
  days: 90,
  quietMs: 6 * 60 * 60 * 1000,
  // Equal to OUTCOMES.followMs, not read from it: outcomes → room-open → wake → minutes → transcripts → history is
  // an import cycle, and reading OUTCOMES here at load time throws when outcomes is loaded first.
  followMs: 14 * DAY,
  maxLineBytes: MIB,
  maxFileBytes: 256 * MIB,
  promptChars: 6000,
  urlsKept: 50,
  maxPrChecks: 10,
  pool: 4,
  rotateBytes: MIB,
  readCapBytes: 1.5 * MIB,
  readLineBytes: 2048,
  writeLineBytes: 1024,
  projectChars: 100,
} as const;

export const INTERACTIVE = ['claude-desktop', 'cli'];

export type SessionSkip = 'not interactive' | 'no prompt' | 'maitre room' | 'temp dir';

export interface SessionSummary {
  prompt: string;
  model: 'haiku' | 'sonnet' | 'opus' | 'fable' | null;
  startedAt: number | null;
  lastTimestamp: number | null;
  cwd: string | null;
  project: Project | null;
  branch: string | null;
  // Every branch the transcript was on, base branches left out.
  branches: string[];
  prUrls: string[];
  uuid: string | null;
}

export interface SummaryContext {
  maitreHome: string;
  tmp: string;
  projects: Project[];
}

const MARKER =
  /^(<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook|task-notification|system-reminder)>|\[Request interrupted)/;
const REMINDERS = /^(\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/;
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;
const PR_URL_IN_TEXT = /https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+/g;
const BASE_BRANCHES = ['main', 'master', 'dev', 'develop', 'HEAD'];
const UUID = /^[A-Za-z0-9-]{1,128}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';

function trimSep(p: string): string {
  const n = normalize(p);
  return n.length > 1 && n.endsWith(sep) ? n.slice(0, -1) : n;
}

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir === sep ? dir : dir + sep);
}

export function projectOf(cwd: string, projects: Project[]): Project | null {
  const at = trimSep(cwd);
  let best: Project | null = null;
  let bestLen = -1;
  for (const p of projects) {
    const root = trimSep(p.path);
    if ((under(at, root) || under(at, `${root}--worktrees`)) && root.length > bestLen) {
      best = p;
      bestLen = root.length;
    }
  }
  return best;
}

export function sessionKind(s: Pick<SessionSummary, 'project' | 'branch'>): 'code' | 'scratch' {
  return s.project !== null && s.branch !== null && !BASE_BRANCHES.includes(s.branch) ? 'code' : 'scratch';
}

function promptOf(obj: Record<string, unknown>): string | undefined {
  if (obj.type !== 'user' || obj.isMeta === true || obj.isSidechain === true || obj.isCompactSummary === true) return undefined;
  if (obj.promptSource === 'system' || !isObject(obj.message)) return undefined;
  const content = obj.message.content;
  if (Array.isArray(content) && content.some((p) => !isObject(p) || p.type !== 'text')) return undefined;
  const text = textOf(content).replace(REMINDERS, '').trim();
  return text === '' || MARKER.test(text) ? undefined : text;
}

const uuidOf = (obj: Record<string, unknown>): string | null => (typeof obj.uuid === 'string' && UUID.test(obj.uuid) ? obj.uuid : null);

// The first line that carries an entrypoint decides, so readers stop there for any other kind of session.
const entrypointOf = (obj: Record<string, unknown>): string | undefined => (nonEmpty(obj.entrypoint) ? obj.entrypoint : undefined);
const notInteractive = (entrypoint: string): boolean => !INTERACTIVE.includes(entrypoint);

// A resumed conversation copies its earlier lines, uuids included, into a new transcript, so this names the conversation.
export function firstPromptUuid(lines: Iterable<string>): string | null {
  let entrypoint: string | undefined;
  for (const raw of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObject(obj)) continue;
    if (entrypoint === undefined) {
      entrypoint = entrypointOf(obj);
      if (entrypoint !== undefined && notInteractive(entrypoint)) return null;
    }
    if (promptOf(obj) !== undefined) return uuidOf(obj);
  }
  return null;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function placeSkip(cwd: string, ctx: SummaryContext): SessionSkip | undefined {
  const at = trimSep(cwd);
  if (under(at, trimSep(ctx.maitreHome))) return 'maitre room';
  if (under(at, trimSep(ctx.tmp))) return 'temp dir';
  return undefined;
}

function remember(seen: Set<string>, url: string, cap: number): void {
  if (seen.has(url)) return;
  seen.add(url);
  if (seen.size > cap) seen.delete(seen.values().next().value as string);
}

export function summarizeSession(lines: Iterable<string>, ctx: SummaryContext): { session: SessionSummary } | { skip: SessionSkip } {
  let entrypoint: string | undefined;
  let placeHeld: SessionSkip | undefined;
  let cwd: string | null = null;
  let branch: string | null = null;
  const branches = new Set<string>();
  let prompt: string | undefined;
  let uuid: string | null = null;
  let startedAt: number | null = null;
  let lastTimestamp: number | null = null;
  const models = new Map<ModelKey, number>();
  const structured = new Set<string>();
  // Twice the cap: after the structured URLs (at most `urlsKept`) are taken out, enough text ones remain.
  const inText = new Set<string>();
  const textCap = 2 * HISTORY.urlsKept;

  for (const raw of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObject(obj)) continue;

    if (entrypoint === undefined) {
      entrypoint = entrypointOf(obj);
      if (entrypoint !== undefined) {
        if (notInteractive(entrypoint)) return { skip: 'not interactive' };
        if (placeHeld !== undefined) return { skip: placeHeld };
      }
    }
    if (cwd === null && nonEmpty(obj.cwd)) {
      cwd = obj.cwd;
      placeHeld = placeSkip(cwd, ctx);
      if (placeHeld !== undefined && entrypoint !== undefined) return { skip: placeHeld };
    }
    if (nonEmpty(obj.gitBranch)) {
      branch = obj.gitBranch;
      if (!BASE_BRANCHES.includes(branch)) branches.add(branch);
    }

    if (typeof obj.timestamp === 'string') {
      const t = Date.parse(obj.timestamp);
      if (Number.isFinite(t)) {
        startedAt ??= t;
        lastTimestamp = t;
      }
    }

    if (prompt === undefined) {
      prompt = promptOf(obj);
      if (prompt !== undefined) uuid = uuidOf(obj);
    }

    if (obj.type === 'assistant' && obj.isSidechain !== true && isObject(obj.message)) {
      const key = modelKey(typeof obj.message.model === 'string' ? obj.message.model : undefined);
      if (key !== 'unknown') models.set(key, (models.get(key) ?? 0) + 1);
    }

    if (typeof obj.prUrl === 'string' && PR_URL.test(obj.prUrl)) remember(structured, obj.prUrl, HISTORY.urlsKept);
    for (const m of raw.matchAll(PR_URL_IN_TEXT)) remember(inText, m[0], textCap);
  }

  if (entrypoint === undefined) return { skip: 'not interactive' };
  if (prompt === undefined) return { skip: 'no prompt' };

  let model: SessionSummary['model'] = null;
  let most = 0;
  for (const [key, n] of models) {
    if (n > most) {
      model = key as SessionSummary['model'];
      most = n;
    }
  }

  const first = [...structured].reverse();
  const prUrls = [...first, ...[...inText].reverse().filter((u) => !structured.has(u))].slice(0, HISTORY.urlsKept);

  return {
    session: { prompt: clip(prompt, HISTORY.promptChars), model, startedAt, lastTimestamp, cwd, project: cwd === null ? null : projectOf(cwd, ctx.projects), branch, branches: [...branches], prUrls, uuid },
  };
}

export interface PrView {
  state: PrValue;
  headRefName: string;
  number: number;
}

export function parsePrView(stdout: string): PrView {
  const state = parseViewState(stdout);
  const v = JSON.parse(stdout) as Record<string, unknown>;
  if (typeof v.headRefName !== 'string') throw new CheckError('gh pr view: unexpected headRefName');
  if (typeof v.number !== 'number' || !Number.isInteger(v.number)) throw new CheckError('gh pr view: unexpected number');
  return { state, headRefName: v.headRefName, number: v.number };
}

export function pickPr(branches: string[], views: PrView[]): PrValue | null {
  let best: PrView | null = null;
  for (const v of views) if (branches.includes(v.headRefName) && (best === null || v.number > best.number)) best = v;
  return best === null ? null : best.state;
}

const GONE = /Could not resolve to a (Repository|PullRequest)/i;

export async function resolvePr(s: Pick<SessionSummary, 'branches' | 'prUrls'>, gh: Gh): Promise<PrValue | null> {
  if (s.branches.length === 0 || s.prUrls.length === 0) return null;
  const views: PrView[] = [];
  for (const url of s.prUrls.slice(0, HISTORY.maxPrChecks)) {
    try {
      views.push(parsePrView(await gh(['pr', 'view', url, '--json', 'state,headRefName,number'], tmpdir())));
    } catch (e) {
      if (!GONE.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  }
  return pickPr(s.branches, views);
}

export function historyFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(maitreHome(env), 'state', 'history.jsonl');
}

export function saltFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(maitreHome(env), 'state', 'history.salt');
}

export function sessionHash(saltHex: string, id: string): string {
  return createHmac('sha256', Buffer.from(saltHex, 'hex')).update(id).digest('hex');
}

export interface HistorySession {
  session: string;
  kind: 'code' | 'scratch';
  project: string | null;
  taskType: TaskType;
  typeGuessed: boolean;
  model: string | null;
  startedAt: number | null;
  lastEventAt: number;
  pr: PrValue | null;
}

export interface HistoryUpdate {
  session: string;
  pr: PrValue;
  prSeenAt: number;
}

const SESSION = /^[0-9a-f]{64}$/;
const PRS: readonly string[] = ['OPEN', 'MERGED', 'CLOSED'];
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const prOf = (v: unknown): PrValue | null => (typeof v === 'string' && PRS.includes(v) ? (v as PrValue) : null);
const modelOf = (v: unknown): string | null => (typeof v === 'string' && MODEL.test(v) ? v : null);
const projectName = (v: unknown): string | null => (typeof v === 'string' ? Array.from(v).slice(0, HISTORY.projectChars).join('') : null);

export function historyLine(h: HistorySession): object {
  return {
    v: 1,
    source: 'claude-code',
    session: h.session,
    kind: h.kind,
    project: projectName(h.project),
    taskType: h.taskType,
    ...(h.typeGuessed ? { typeGuessed: true } : {}),
    model: modelOf(h.model),
    startedAt: h.startedAt,
    lastEventAt: h.lastEventAt,
    pr: h.pr,
  };
}

export function historyUpdateLine(u: HistoryUpdate): object {
  return { v: 1, update: 'pr', session: u.session, pr: u.pr, prSeenAt: u.prSeenAt };
}

export type HistoryParsed = { close: HistorySession } | { update: HistoryUpdate } | { skip: SkipReason };

export function parseHistoryLine(text: string): HistoryParsed {
  if (Buffer.byteLength(text, 'utf8') > HISTORY.readLineBytes) return { skip: 'too long' };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { skip: 'not JSON' };
  }
  if (!isObject(json)) return { skip: 'not JSON' };
  const o = json;
  if (o.v !== 1) return { skip: 'version' };
  const session = typeof o.session === 'string' && SESSION.test(o.session) ? o.session : undefined;
  if (o.update !== undefined) {
    const pr = prOf(o.pr);
    const prSeenAt = num(o.prSeenAt);
    return o.update !== 'pr' || session === undefined || pr === null || prSeenAt === undefined ? { skip: 'fields' } : { update: { session, pr, prSeenAt } };
  }
  const lastEventAt = num(o.lastEventAt);
  if (o.source !== 'claude-code' || session === undefined || (o.kind !== 'code' && o.kind !== 'scratch') || !isTaskType(o.taskType) || lastEventAt === undefined) {
    return { skip: 'fields' };
  }
  return {
    close: {
      session,
      kind: o.kind,
      project: projectName(o.project),
      taskType: o.taskType,
      typeGuessed: o.typeGuessed === true,
      model: modelOf(o.model),
      startedAt: num(o.startedAt) ?? null,
      lastEventAt,
      pr: prOf(o.pr),
    },
  };
}

export function joinHistory(parsed: HistoryParsed[]): { sessions: HistorySession[]; orphans: number } {
  const closes = new Map<string, HistorySession>();
  const newest = new Map<string, { pr: PrValue; prSeenAt: number }>();
  const updates: HistoryUpdate[] = [];
  let orphans = 0;
  for (const p of parsed) {
    if ('close' in p) {
      closes.delete(p.close.session);
      closes.set(p.close.session, p.close);
    } else if ('update' in p) updates.push(p.update);
  }
  for (const u of updates) {
    if (!closes.has(u.session)) {
      orphans++;
      continue;
    }
    const seen = newest.get(u.session);
    if (seen === undefined || u.prSeenAt >= seen.prSeenAt) newest.set(u.session, { pr: u.pr, prSeenAt: u.prSeenAt });
  }
  const sessions = [...closes.values()].map((h) => {
    const n = newest.get(h.session);
    return n === undefined ? h : { ...h, pr: n.pr };
  });
  return { sessions, orphans };
}

export interface HistoryRead {
  sessions: HistorySession[];
  read: number;
  skipped: Partial<Record<SkipReason, number>>;
  orphans: number;
  rotated: boolean;
  warning?: string;
}

export function readHistory(env: NodeJS.ProcessEnv = process.env, opts: { capBytes?: number } = {}): HistoryRead {
  const { parsed, ...rest } = readJsonLines(historyFile(env), parseHistoryLine, {
    names: { line: 'history', file: 'history' },
    capBytes: opts.capBytes ?? HISTORY.readCapBytes,
  });
  return { ...joinHistory(parsed), ...rest };
}
