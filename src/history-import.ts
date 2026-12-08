import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, mkdirSync, readSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import {
  HISTORY,
  historyFile,
  historyLine,
  historyUpdateLine,
  readHistory,
  firstPromptUuid,
  resolvePr,
  saltFile,
  sessionHash,
  sessionKind,
  summarizeSession,
  type HistorySession,
  type SessionSkip,
  type SessionSummary,
  type SummaryContext,
} from './history.js';
import { appendJsonLine, openRegular } from './jsonl-file.js';
import { maitreHome } from './paths.js';
import { shownText } from './pending.js';
import { ghRunner, limiter, type Gh } from './pr-watch.js';
import { readIndex } from './projects.js';
import { classifyRequest } from './router.js';
import type { TaskType } from './task-types.js';
import { safeLine } from './text.js';
import { claudeProjectsDir, findTranscripts, TranscriptSkip, transcriptLines, type TranscriptFile } from './transcripts.js';

export interface ImportOptions {
  days: number;
  dryRun: boolean;
  yes: boolean;
}

export interface ImportDeps {
  now?: () => number;
  gh?: Gh;
  classify?: (request: string) => Promise<{ taskType: TaskType; typeGuessed?: true }>;
  confirm?: (question: string) => Promise<boolean>;
  out?: (line: string) => void;
  warn?: (line: string) => void;
  maxFileBytes?: number;
}

export type ImportSkip = SessionSkip | 'in progress' | 'too big' | 'unreadable' | 'resumed';

export interface ImportReport {
  transcripts: number;
  skipped: Partial<Record<ImportSkip, number>>;
  toClassify: number;
  already: number;
  toFollow: number;
  imported: number;
  left: number;
  updates: number;
  declined: boolean;
}

const SKIP_ORDER: readonly ImportSkip[] = ['not interactive', 'no prompt', 'maitre room', 'temp dir', 'in progress', 'too big', 'unreadable', 'resumed'];
const SALT = /^[0-9a-f]{64}$/;
// The salt alone is not enough: a missing salt with sessions on file stops the import too.
const BAD_SALT_FIX = 'nothing imported; delete history.salt, history.jsonl and history.jsonl.1 to start over';
const NAMES = { line: 'history', file: 'history' };

const firstLine = (e: unknown): string => shownText((e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '', 120);

function readSalt(env: NodeJS.ProcessEnv): string | undefined {
  let fd: number;
  try {
    fd = openRegular(saltFile(env), constants.O_RDONLY);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`history.salt unreadable: ${firstLine((e as NodeJS.ErrnoException).code ?? e)}; nothing imported`);
  }
  try {
    const buf = Buffer.alloc(65);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, null);
      if (n === 0) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString('latin1');
    if (!SALT.test(text)) throw new Error(`history.salt is not 64 hex characters: ${BAD_SALT_FIX}`);
    return text;
  } finally {
    closeSync(fd);
  }
}

function ensureSalt(env: NodeJS.ProcessEnv): string {
  const path = saltFile(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openRegular(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const salt = readSalt(env);
    if (salt === undefined) throw new Error('history.salt vanished; nothing imported');
    return salt;
  }
  const salt = randomBytes(32).toString('hex');
  try {
    fchmodSync(fd, 0o600);
    if (writeSync(fd, salt) !== salt.length) throw new Error(`history.salt not fully written: ${BAD_SALT_FIX}`);
  } finally {
    closeSync(fd);
  }
  return salt;
}

function askStdin(question: string): Promise<boolean> {
  process.stdout.write(question);
  const rl = createInterface({ input: process.stdin });
  return new Promise((done) => {
    let answered = false;
    rl.once('line', (line) => {
      answered = true;
      rl.close();
      // A piped answer is not echoed, so the next output would share the question's line.
      if (process.stdin.isTTY !== true) process.stdout.write('\n');
      done(/^y(es)?$/i.test(line.trim()));
    });
    rl.once('close', () => {
      if (answered) return;
      process.stdout.write('\n');
      done(false);
    });
  });
}

interface ToClassify {
  file: TranscriptFile;
  key: string;
  s: SessionSummary;
}

interface Candidate {
  files: TranscriptFile[];
  h: HistorySession;
}

interface ToFollow {
  h: HistorySession;
  branches: string[];
  prUrls: string[];
}

const leftCheck = (e: unknown): string => `a PR check was left for the next run: ${firstLine(e)}`;

const lastEvent = (c: { file: TranscriptFile; s: SessionSummary }): number => c.s.lastTimestamp ?? c.file.mtimeMs;

export async function importHistory(opts: ImportOptions, env: NodeJS.ProcessEnv = process.env, deps: ImportDeps = {}): Promise<ImportReport> {
  const now = (deps.now ?? Date.now)();
  const out = deps.out ?? ((l: string) => console.log(l));
  const warn = deps.warn ?? ((l: string) => console.error(`maitre: warning: ${l}`));
  const gh = deps.gh ?? ghRunner(env);
  const classify = deps.classify ?? ((request: string) => classifyRequest(request, env));
  const confirm = deps.confirm ?? askStdin;
  const ctx: SummaryContext = { maitreHome: maitreHome(env), tmp: tmpdir(), projects: readIndex(env) };
  const lines = (file: TranscriptFile, maxFileBytes = deps.maxFileBytes) => transcriptLines(file.path, maxFileBytes !== undefined ? { maxFileBytes } : {});
  const summarize = (file: TranscriptFile, maxFileBytes?: number) => summarizeSession(lines(file, maxFileBytes), ctx);
  const append = (obj: object): void => appendJsonLine(historyFile(env), obj, { names: NAMES, writeLineBytes: HISTORY.writeLineBytes, rotateBytes: HISTORY.rotateBytes });

  const files = findTranscripts(claudeProjectsDir(env), { now, days: opts.days });
  const r = readHistory(env);
  if (r.warning !== undefined) throw new Error(`${r.warning}; nothing imported`);
  let salt = readSalt(env);
  if (salt === undefined && r.read > 0) {
    throw new Error('history.salt is missing but history.jsonl has sessions: delete history.jsonl and history.jsonl.1 to start over');
  }

  const report: ImportReport = { transcripts: files.length, skipped: {}, toClassify: 0, already: 0, toFollow: 0, imported: 0, left: 0, updates: 0, declined: false };
  const skip = (why: ImportSkip): void => {
    report.skipped[why] = (report.skipped[why] ?? 0) + 1;
  };
  const known = new Map(r.sessions.map((h) => [h.session, h]));
  const conversations = new Map<string, ToClassify[]>();
  const candidates = new Map<string, Candidate>();
  const already = new Set<string>();
  for (const file of files) {
    let key: string;
    let got: ReturnType<typeof summarize> | undefined;
    try {
      // No size cap here or in the follow-up: an imported conversation may have grown past it.
      // shortcut: a huge file with no early prompt is read whole each run, bound the key read if that gets slow.
      key = firstPromptUuid(lines(file, Infinity)) ?? file.id;
      const h = salt === undefined ? undefined : known.get(sessionHash(salt, key));
      if (h !== undefined) {
        already.add(h.session);
        if (h.pr === null || h.pr === 'OPEN') {
          const f = candidates.get(h.session);
          if (f === undefined) candidates.set(h.session, { files: [file], h });
          else f.files.push(file);
        }
        continue;
      }
      got = summarize(file);
    } catch (e) {
      if (!(e instanceof TranscriptSkip)) throw e;
      skip(e.reason);
      if (e.reason === 'too big') warn(`skipped a transcript over 256 MiB: ${safeLine(file.path)}`);
      continue;
    }
    if ('skip' in got) {
      skip(got.skip);
      continue;
    }
    const copies = conversations.get(key);
    if (copies === undefined) conversations.set(key, [{ file, key, s: got.session }]);
    else copies.push({ file, key, s: got.session });
  }
  const todo: ToClassify[] = [];
  for (const copies of conversations.values()) {
    copies.sort((a, b) => lastEvent(b) - lastEvent(a) || (a.file.path < b.file.path ? -1 : 1));
    for (let i = 1; i < copies.length; i++) skip('resumed');
    const newest = copies[0]!;
    if (lastEvent(newest) > now - HISTORY.quietMs) skip('in progress');
    else todo.push(newest);
  }
  report.already = already.size;
  report.toClassify = todo.length;

  const skipped = SKIP_ORDER.filter((k) => (report.skipped[k] ?? 0) > 0);
  const total = skipped.reduce((n, k) => n + (report.skipped[k] ?? 0), 0);
  const reasons = skipped.length === 0 ? '' : ` (${skipped.map((k) => `${report.skipped[k]} ${k}`).join(', ')})`;
  out(`found ${files.length} transcripts changed in the last ${opts.days} days; ${total} skipped${reasons}`);

  // Read before the counts: only a conversation's copies say its last event and its branches.
  const follow: ToFollow[] = [];
  for (const { files, h } of candidates.values()) {
    // A last event is never later than its file's mtime, so an old conversation is not read.
    if (files.every((f) => now - f.mtimeMs >= HISTORY.followMs)) continue;
    let newest: { file: TranscriptFile; s: SessionSummary } | undefined;
    const branches = new Set<string>();
    let unread: TranscriptSkip | undefined;
    for (const file of files) {
      let got: ReturnType<typeof summarize>;
      try {
        got = summarize(file, Infinity);
      } catch (e) {
        if (!(e instanceof TranscriptSkip)) throw e;
        unread = e;
        continue;
      }
      if (!('session' in got)) continue;
      for (const b of got.session.branches) branches.add(b);
      if (newest === undefined || lastEvent({ file, s: got.session }) > lastEvent(newest)) newest = { file, s: got.session };
    }
    if (newest === undefined) {
      if (unread !== undefined) warn(leftCheck(unread));
      continue;
    }
    // Without a branch and a PR link resolvePr asks gh nothing, so it is not counted.
    if (now - lastEvent(newest) >= HISTORY.followMs || branches.size === 0 || newest.s.prUrls.length === 0) continue;
    follow.push({ h, branches: [...branches], prUrls: newest.s.prUrls });
  }
  report.toFollow = follow.length;

  out(`${todo.length} sessions to classify (one Haiku call each), ${report.already} already imported`);
  if (follow.length > 0) out(`${follow.length} conversations to check again for a PR (gh only)`);

  if (opts.dryRun) {
    out('dry run: nothing classified or written');
    return report;
  }
  if (todo.length > 0 && !opts.yes && !(await confirm('import them? [y/N] '))) {
    out('nothing imported');
    return { ...report, declined: true };
  }
  if (todo.length > 0 && salt === undefined) salt = ensureSalt(env);

  const pool = limiter(HISTORY.pool);
  await Promise.all(
    todo.map(({ file, key, s }) =>
      pool(async () => {
        try {
          const kind = sessionKind(s);
          const pr = kind === 'code' ? await resolvePr(s, gh) : null;
          const c = await classify(s.prompt);
          append(
            historyLine({
              session: sessionHash(salt!, key),
              kind,
              project: s.project?.name ?? null,
              taskType: c.taskType,
              typeGuessed: c.typeGuessed === true,
              model: s.model,
              startedAt: s.startedAt,
              lastEventAt: s.lastTimestamp ?? file.mtimeMs,
              pr,
            }),
          );
          report.imported++;
        } catch (e) {
          report.left++;
          warn(`a session was left for the next run: ${firstLine(e)}`);
        }
      }),
    ),
  );

  await Promise.all(
    follow.map(({ h, branches, prUrls }) =>
      pool(async () => {
        try {
          const pr = await resolvePr({ branches, prUrls }, gh);
          if (pr === null || pr === h.pr) return;
          append(historyUpdateLine({ session: h.session, pr, prSeenAt: now }));
          report.updates++;
        } catch (e) {
          warn(leftCheck(e));
        }
      }),
    ),
  );

  out(`imported ${report.imported} sessions; ${report.left} left for the next run; ${report.updates} PR updates`);
  return report;
}
