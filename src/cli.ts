import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { VERSION } from './version.js';
import { shellQuote } from './herdr.js';
import { EventTail } from './event-tail.js';
import { LiveRooms, forTicks, liveRoutes } from './live-api.js';
import { startTicks, type Ticks } from './lounge-ticks.js';
import { blockNotifier, type BlockNotifier } from './notify.js';
import { ReceptionQueue, receptionRoutes } from './lounge-reception.js';
import { LoungeTaken, claimLounge, liveLounge, readLoungeInfo, releaseLounge } from './lounge-file.js';
import { startLoungeServer, TicketStore } from './lounge-server.js';
import { ensureLounge, noWindowReason, notifyDesktop, openWindow, ticketUrl, uiLang } from './open-app.js';
import { configPath, excludedFolders, loadConfig, passSettings, saveConfig, settings } from './config.js';
import { maitreHome, roomSlug, REPO_ROOT } from './paths.js';
import { NO_PROJECTS, readIndex, scanProjects, writeIndex } from './projects.js';
import { formatCheck, runChecks, systemDoctorProbes } from './doctor.js';
import { closeRoom, formatDecisions, janitorTick } from './janitor.js';
import { defaultScanDeps, scanOutside } from './outside.js';
import { reserve } from './queue.js';
import { parseCrew, runCrew, type CrewArgs } from './crew-cli.js';
import { deliverToRoom, describeDelivery, describeOpen, listRoomRows, openRoom, type RoomRow, confirmOpts } from './room-open.js';
import { attach, runReception, startMaitre } from './reception.js';
import { parseSetupArgs, runSetup, type SetupOptions } from './setup.js';
import { recordRoomExit, reservedFlag, runRoom } from './room-run.js';
import { pruneSessions, replaySessions } from './session-files.js';
import { DecisionBoard, answerSession } from './session-decisions.js';
import { actionsFor } from './session-actions.js';
import { interactive, sessionRoutes } from './session-routes.js';
import { LiveSessions } from './sessions.js';
import { warnOnce } from './floors.js';
import { wakeRoom } from './wake.js';
import { wakeAllDead } from './doorman.js';
import { describeRoute, dispatchRoute, isRequestId, routeRequests } from './router.js';
import { loadTable } from './routing-table.js';
import { PR_URL, repoOf, runVerify, type VerifyResult } from './verify.js';
import { formatStatus, holdJob, listJobs, passLog, releaseJob } from './pass.js';
import { parseReverts, parseSquash, revertLogArgs, runCorrect } from './correct.js';
import { toolEnv } from './pending.js';
import { readJsonLines } from './jsonl-file.js';
import { isTaskType } from './task-types.js';
import { readOutcomes } from './outcome-read.js';
import { HISTORY, readHistory } from './history.js';
import { importHistory } from './history-import.js';
import { formatHistory, formatPass, formatStats, formatTable, loadTableSafe, summarize, summarizeHistory, summarizePass, type PassLogLine, type ProjectReverts } from './stats.js';
import { formatSuggestions, suggest } from './suggest.js';
import { safeLine } from './text.js';
import { STATUSES, holdUntil, runStatus, type HoldLimit, type RoomStatus } from './status.js';

export interface LoungeArgs {
  cmd: 'lounge' | 'serve' | 'help' | 'version';
  demo: boolean;
  port: number;
  open: boolean;
  // Unset without --lang: the config, else the locale, decides.
  lang?: 'en' | 'pt-BR';
}

export type CliArgs =
  | LoungeArgs
  | { cmd: 'room-run'; room: string; extra: string[]; home?: string; briefFile?: string; run?: string }
  | { cmd: 'room-open'; name: string; project?: string; model: string; taskType: string; brief?: string; briefFile?: string }
  | { cmd: 'room-send'; room: string; text: string }
  | { cmd: 'room-list' }
  | { cmd: 'room-close'; room: string }
  | { cmd: 'room-wake'; room: string }
  | { cmd: 'room-wake-dead' }
  | { cmd: 'crew'; args: CrewArgs }
  | { cmd: 'janitor'; dryRun: boolean }
  | { cmd: 'stats'; days: number }
  | { cmd: 'correct'; project: string; days: number; max: number; dryRun: boolean }
  | { cmd: 'pass-verify'; url: string }
  | { cmd: 'pass-status' }
  | { cmd: 'pass-hold'; url: string }
  | { cmd: 'pass-release'; url: string }
  | { cmd: 'history-import'; days: number; dryRun: boolean; yes: boolean }
  | { cmd: 'status'; status: RoomStatus; text: string; options: string[]; limit?: HoldLimit }
  | { cmd: 'index'; roots: string[] }
  | { cmd: 'projects' }
  | { cmd: 'doctor' }
  | { cmd: 'route'; ids: string[]; json: boolean }
  | { cmd: 'dispatch'; id: string }
  | { cmd: 'start' }
  | { cmd: 'reception' }
  | { cmd: 'open' }
  | { cmd: 'prompt' }
  | { cmd: 'setup'; opts: SetupOptions }
  | { cmd: 'usage'; error: string }
  | { cmd: 'usage-help'; text: string };

const ROOM_RUN_USAGE = 'usage: maitre room run <name> [--home <dir>] [--run <id>] [--brief-file <path>] [-- <claude args>]';
const RUN_ID = /^[A-Za-z0-9-]{1,64}$/;
const ROOM_OPEN_USAGE = 'usage: maitre room open <name> [--project <p>] --model <m> --task <type> (--brief "<text>" | --brief-file <path>)';
const ROOM_USAGE = 'usage: maitre room <open|send|list|close|wake|run> ...';
const INDEX_USAGE = 'usage: maitre index [--root <dir>]...';
const ROUTE_USAGE = 'usage: maitre route <id> [<id>...] [--json]';
const DISPATCH_USAGE = 'usage: maitre dispatch <id>';
const JANITOR_USAGE = 'usage: maitre janitor [--dry-run]';
const STATS_USAGE = 'usage: maitre stats [--days <n>]';
const CORRECT_USAGE = 'usage: maitre correct <project> [--days <n>] [--max <n>] [--dry-run]';
const PASS_USAGE = 'usage: maitre pass verify <pr-url> (exit 0 PASS, 1 ISSUES, 2 BLOCKED, 3 error) | maitre pass status | maitre pass hold|release <pr-url>';
const HISTORY_USAGE = 'usage: maitre history import [--days <n>] [--dry-run] [--yes]';
const SERVE_USAGE = 'usage: maitre serve [--port <n>]';
const PORT_USAGE = '--port needs a number from 0 to 65535';
const LOUNGE_WORDS = ['lounge', 'serve', 'help', '--help', '-h', '--version', '-v'];
const STATUS_USAGE = `usage: maitre status <working|waiting|blocked> "<text>" [--option <o>]... | maitre status holding "<reason>" --until <HH:MM|date-time> | --for <N>m|h|d`;

const DAY_MS = 86_400_000;
const usage = (error: string): CliArgs => ({ cmd: 'usage', error });
const isHelp = (s: string | undefined): boolean => s === '--help' || s === '-h';
const isName = (s: string | undefined): s is string => s !== undefined && !s.startsWith('-');
const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function parseRoomRun(argv: string[]): CliArgs {
  const [name, ...rest] = argv;
  if (isHelp(name)) return { cmd: 'usage-help', text: ROOM_RUN_USAGE };
  if (!isName(name)) return usage(ROOM_RUN_USAGE);
  let briefFile: string | undefined;
  let run: string | undefined;
  let home: string | undefined;
  let more = rest;
  // The terminal backend's: its window does not pass maître's environment on.
  if (more[0] === '--home') {
    if (more[1] === undefined || !isAbsolute(more[1])) return usage(ROOM_RUN_USAGE);
    home = more[1];
    more = more.slice(2);
  }
  if (more[0] === '--run') {
    if (more[1] === undefined || !RUN_ID.test(more[1])) return usage(ROOM_RUN_USAGE);
    run = more[1];
    more = more.slice(2);
  }
  if (more[0] === '--brief-file') {
    if (more[1] === undefined || more[1] === '--') return usage(ROOM_RUN_USAGE);
    briefFile = more[1];
    more = more.slice(2);
  }
  if (more.length > 0 && more[0] !== '--') return usage(ROOM_RUN_USAGE);
  const extra = more.slice(1);
  const reserved = reservedFlag(extra);
  if (reserved !== undefined) return usage(`${reserved.split('=')[0]} is set by maitre for every room and cannot be passed after --`);
  return { cmd: 'room-run', room: name, extra, ...(home !== undefined ? { home } : {}), ...(briefFile !== undefined ? { briefFile } : {}), ...(run !== undefined ? { run } : {}) };
}

const OPEN_FLAGS: Record<string, 'project' | 'model' | 'taskType' | 'brief' | 'briefFile'> = {
  '--project': 'project',
  '--model': 'model',
  '--task': 'taskType',
  '--brief': 'brief',
  '--brief-file': 'briefFile',
};

// Pairs are read positionally, so a value (a brief starting with "-") is never taken for a flag.
function parseRoomOpen(argv: string[]): CliArgs {
  const [name, ...rest] = argv;
  if (!isName(name)) return usage(ROOM_OPEN_USAGE);
  const got: Partial<Record<'project' | 'model' | 'taskType' | 'brief' | 'briefFile', string>> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = Object.hasOwn(OPEN_FLAGS, rest[i]) ? OPEN_FLAGS[rest[i]] : undefined;
    if (key === undefined || rest[i + 1] === undefined || got[key] !== undefined) return usage(ROOM_OPEN_USAGE);
    got[key] = rest[i + 1];
  }
  const { project, model, taskType, brief, briefFile } = got;
  if (model === undefined || taskType === undefined || (brief === undefined) === (briefFile === undefined)) return usage(ROOM_OPEN_USAGE);
  return {
    cmd: 'room-open',
    name,
    model,
    taskType,
    ...(project !== undefined ? { project } : {}),
    ...(brief !== undefined ? { brief } : { briefFile }),
  };
}

function parseRoom(argv: string[]): CliArgs {
  const [sub, ...rest] = argv;
  if (sub === 'run') return parseRoomRun(rest);
  if (sub === 'open') return parseRoomOpen(rest);
  if (sub === 'send') {
    return rest.length === 2 && isName(rest[0]) ? { cmd: 'room-send', room: rest[0], text: rest[1] } : usage('usage: maitre room send <room> "<text>"');
  }
  if (sub === 'list') return rest.length === 0 ? { cmd: 'room-list' } : usage('usage: maitre room list');
  if (sub === 'close') return rest.length === 1 && isName(rest[0]) ? { cmd: 'room-close', room: rest[0] } : usage('usage: maitre room close <room>');
  if (sub === 'wake' && rest.length === 1 && rest[0] === '--all-dead') return { cmd: 'room-wake-dead' };
  if (sub === 'wake') return rest.length === 1 && isName(rest[0]) ? { cmd: 'room-wake', room: rest[0] } : usage('usage: maitre room wake <room> | --all-dead');
  return usage(ROOM_USAGE);
}

function parseStatus(argv: string[]): CliArgs {
  const [status, text, ...rest] = argv;
  if (isHelp(status)) return { cmd: 'usage-help', text: STATUS_USAGE };
  if (!STATUSES.includes(status as RoomStatus) || text === undefined || text.trim() === '') return usage(STATUS_USAGE);
  if (status === 'holding') {
    const [flag, value, ...extra] = rest;
    if ((flag !== '--until' && flag !== '--for') || value === undefined || extra.length > 0) return usage(`a hold needs a reason and --until or --for; ${STATUS_USAGE}`);
    const limit: HoldLimit = { flag, value };
    const r = holdUntil(limit, Date.now());
    if (typeof r !== 'number') return usage(`${r.error}; ${STATUS_USAGE}`);
    return { cmd: 'status', status: 'holding', text, options: [], limit };
  }
  const options: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== '--option' || rest[i + 1] === undefined) return { cmd: 'usage', error: STATUS_USAGE };
    options.push(rest[i + 1]);
  }
  if (status !== 'blocked' && options.length > 0) return usage(`--option is only for blocked; ${STATUS_USAGE}`);
  return { cmd: 'status', status: status as RoomStatus, text, options };
}

function parseIndex(argv: string[]): CliArgs {
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] !== '--root' || argv[i + 1] === undefined) return { cmd: 'usage', error: INDEX_USAGE };
    roots.push(resolve(argv[i + 1]));
  }
  return { cmd: 'index', roots };
}

function parseRoute(argv: string[]): CliArgs {
  const json = argv.includes('--json');
  const ids = argv.filter((a) => a !== '--json');
  return ids.length > 0 && ids.every(isRequestId) ? { cmd: 'route', ids, json } : usage(ROUTE_USAGE);
}

function daysOf(v: string | undefined): number | undefined {
  const n = Number(v);
  return v !== undefined && /^[0-9]+$/.test(v) && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parseCorrect(rest: string[]): CliArgs {
  const [project, ...flags] = rest;
  if (!isName(project)) return usage(CORRECT_USAGE);
  const out = { cmd: 'correct' as const, project, days: 30, max: 3, dryRun: false };
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--dry-run') out.dryRun = true;
    else if (flag === '--days' || flag === '--max') {
      const n = daysOf(flags[++i]);
      if (n === undefined) return usage(CORRECT_USAGE);
      if (flag === '--days') out.days = n;
      else out.max = n;
    } else return usage(CORRECT_USAGE);
  }
  return out;
}

function parseHistory(rest: string[]): CliArgs {
  if (rest[0] !== 'import') return usage(HISTORY_USAGE);
  const seen = new Set<string>();
  let days: number = HISTORY.days;
  for (let i = 1; i < rest.length; i++) {
    const flag = rest[i];
    if (seen.has(flag)) return usage(HISTORY_USAGE);
    seen.add(flag);
    if (flag === '--days') {
      const n = daysOf(rest[++i]);
      if (n === undefined) return usage(HISTORY_USAGE);
      days = n;
    } else if (flag !== '--dry-run' && flag !== '--yes') return usage(HISTORY_USAGE);
  }
  return { cmd: 'history-import', days, dryRun: seen.has('--dry-run'), yes: seen.has('--yes') };
}

export function parseArgs(argv: string[]): CliArgs {
  if (argv.length === 0) return { cmd: 'start' };
  if (argv[0] === 'reception') return argv.length === 1 ? { cmd: 'reception' } : usage('usage: maitre reception');
  if (argv[0] === 'open' || argv[0] === 'prompt') return argv.length === 1 ? { cmd: argv[0] } : usage(`usage: maitre ${argv[0]}`);
  if (argv[0] === 'setup') {
    const opts = parseSetupArgs(argv.slice(1));
    return 'error' in opts ? usage(opts.error) : { cmd: 'setup', opts };
  }
  // Subcommands with free-form arguments parse positionally, so their text is never read as a flag.
  if (argv[0] === 'room') return parseRoom(argv.slice(1));
  if (argv[0] === 'crew') {
    const c = parseCrew(argv.slice(1));
    return 'error' in c ? usage(c.error) : { cmd: 'crew', args: c };
  }
  if (argv[0] === 'status') return parseStatus(argv.slice(1));
  if (argv[0] === 'index') return parseIndex(argv.slice(1));
  if (argv[0] === 'route') return parseRoute(argv.slice(1));
  if (argv[0] === 'dispatch') return argv.length === 2 && isRequestId(argv[1]) ? { cmd: 'dispatch', id: argv[1] } : usage(DISPATCH_USAGE);
  if (argv[0] === 'projects') return argv.length === 1 ? { cmd: 'projects' } : { cmd: 'usage', error: 'usage: maitre projects' };
  if (argv[0] === 'doctor') return argv.length === 1 ? { cmd: 'doctor' } : usage('usage: maitre doctor');
  if (argv[0] === 'stats') {
    if (argv.length === 1) return { cmd: 'stats', days: 90 };
    const n = daysOf(argv[2]);
    return argv.length === 3 && argv[1] === '--days' && n !== undefined ? { cmd: 'stats', days: n } : usage(STATS_USAGE);
  }
  if (argv[0] === 'history') return parseHistory(argv.slice(1));
  if (argv[0] === 'correct') return parseCorrect(argv.slice(1));
  if (argv[0] === 'pass') {
    if (argv.length === 2 && argv[1] === 'status') return { cmd: 'pass-status' };
    if (argv.length === 3 && (argv[1] === 'hold' || argv[1] === 'release') && PR_URL.test(argv[2])) return { cmd: argv[1] === 'hold' ? 'pass-hold' : 'pass-release', url: argv[2] };
    return argv.length === 3 && argv[1] === 'verify' && PR_URL.test(argv[2]) ? { cmd: 'pass-verify', url: argv[2] } : usage(PASS_USAGE);
  }
  if (argv[0] === 'janitor') {
    if (argv.length === 1) return { cmd: 'janitor', dryRun: false };
    return argv.length === 2 && argv[1] === '--dry-run' ? { cmd: 'janitor', dryRun: true } : usage(JANITOR_USAGE);
  }
  if (!LOUNGE_WORDS.includes(argv[0])) return usage(`unknown command: ${safeLine(argv[0])}; run maitre --help`);
  const out: LoungeArgs = { cmd: 'help', demo: false, port: 8737, open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === 'lounge') out.cmd = 'lounge';
    else if (a === 'serve') out.cmd = 'serve';
    else if (a === '--version' || a === '-v') out.cmd = 'version';
    else if (a === '--help' || a === '-h') out.cmd = 'help';
    else if (a === '--demo') out.demo = true;
    else if (a === '--no-open') out.open = false;
    else if (a === '--port') {
      const v = argv[++i] ?? '';
      if (!/^[0-9]+$/.test(v) || Number(v) > 65535) return usage(PORT_USAGE);
      out.port = Number(v);
    } else if (a === '--lang') {
      const l = argv[++i];
      if (l === 'en' || l === 'pt-BR') out.lang = l;
    }
  }
  if (out.cmd === 'serve') {
    if (argv.some((a) => a === '--demo' || a === '--no-open' || a === '--lang')) return usage(SERVE_USAGE);
    out.open = false;
  }
  return out;
}

const PASS_LOG_CAP = 4 * 1024 * 1024;
const passLogCut = (env: NodeJS.ProcessEnv): boolean =>
  [passLog(env), `${passLog(env)}.1`].some((f) => {
    try {
      return statSync(f).size > PASS_LOG_CAP;
    } catch {
      return false;
    }
  });

// Reverts are read from each project's local origin/<base>, without a fetch: stats stays offline.
function passStatsLines(days: number, now: number, env: NodeJS.ProcessEnv = process.env): string[] {
  const jobs = listJobs(env).filter((j) => j.updatedAt >= now - days * DAY_MS);
  if (jobs.length === 0) return [];
  const log = readJsonLines<PassLogLine>(
    passLog(env),
    (text) => {
      try {
        const o = JSON.parse(text) as Record<string, unknown>;
        if (typeof o.ts !== 'number' || typeof o.url !== 'string' || typeof o.to !== 'string') return { skip: 'fields' };
        return { ts: o.ts, url: o.url, to: o.to, ...(typeof o.from === 'string' ? { from: o.from } : {}) };
      } catch {
        return { skip: 'not JSON' };
      }
    },
    { names: { line: 'pass.log', file: 'pass.log' }, capBytes: PASS_LOG_CAP },
  );
  if (log.warning !== undefined) console.error(`maitre: warning: ${log.warning}`);
  if (passLogCut(env)) console.error(`maitre: warning: pass.log is over ${PASS_LOG_CAP / 1024 / 1024} MB; only its newest part was read`);
  const reverts = new Map<string, ProjectReverts>();
  const index = readIndex(env);
  for (const project of new Set(jobs.map((j) => j.project))) {
    const p = index.find((x) => x.name === project);
    const repo = p?.remote !== undefined ? repoOf(p.remote) : undefined;
    if (p === undefined || repo === undefined) continue;
    try {
      const squash = parseSquash(execFileSync('gh', ['api', `repos/${repo}`], { cwd: p.path, env: toolEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 }));
      if (squash === undefined) throw new Error('no squash settings');
      const out = execFileSync('git', revertLogArgs(p.base, now - (days + 14) * DAY_MS), { cwd: p.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
      reverts.set(project, { reverts: parseReverts(out), squash });
    } catch {
      console.error(`maitre: warning: could not read the reverts of ${safeLine(project)}`);
    }
  }
  return formatPass(summarizePass(jobs, log.parsed, reverts, { now, days }));
}

export const HELP = `maitre ${VERSION}

Start here:
  maitre                 Open maître (reception and lounge)
  ./setup                Install maître (run it in the maître folder)
  maitre lounge --demo   Try the lounge with simulated agents
  maitre doctor          Check what is missing and how to fix it
  maitre history import  Import your own Claude Code sessions as context for stats

More:

Usage:
  maitre
  maitre lounge [--demo] [--port <n>] [--no-open] [--lang en|pt-BR]
  maitre serve [--port <n>]
  maitre open
  maitre prompt
  maitre setup [--roots <a,b>] [--shortcut <accel>] [--no-shortcut] [--no-service] [--plugin | --no-plugin] [--yes] [--dry-run] [--uninstall]
  maitre room open <name> [--project <p>] --model <m> --task <type> (--brief "<text>" | --brief-file <path>)
  maitre room send <room> "<text>"
  maitre room list
  maitre room close <room>
  maitre room wake <room>
  maitre room wake --all-dead
  maitre crew [--watch]
  maitre crew spawn <name> --model <m> (--brief "<text>" | --brief-file <path>) [--task <type>] [--chef <room>]
  maitre crew report "<text>"
  maitre crew doctor
  maitre crew relink <room>
  maitre crew adopt <room> --into <chef>
  maitre room run <name> [--run <id>] [--brief-file <path>] [-- <claude args>]
  maitre status <working|waiting|blocked> "<text>" [--option <o>]...
  maitre status holding "<reason>" --until <HH:MM|date-time> | --for <N>m|h|d
  maitre index [--root <dir>]...
  maitre projects
  maitre doctor
  maitre route <id> [<id>...] [--json]
  maitre dispatch <id>
  maitre janitor [--dry-run]
  maitre stats [--days <n>]
  maitre correct <project> [--days <n>] [--max <n>] [--dry-run]
  maitre history import [--days <n>] [--dry-run] [--yes]
  maitre pass verify <pr-url>
  maitre pass status
  maitre pass hold|release <pr-url>
  maitre reception
  maitre --version

Commands:
  (none)        Open the reception and the lounge in the room backend (herdr, tmux or a terminal)
  lounge        Watch your rooms live in the lounge (--demo: simulated agents)
  serve         Run the live lounge without opening a window (for the login service)
  open          Open the lounge window, starting the lounge first if needed
  prompt        Open the small prompt window, starting the lounge first if needed
  setup         Install the command, the login service, the app icon and the GNOME shortcut, choose the room backend and offer the Claude Code plugin (--uninstall undoes it)
  room open     Open a room in its own tab or window (a git worktree with --project, else a scratch dir)
  room send     Send a message to a running room without waiting for its turn (exit 3 not confirmed, may sit typed in its input; 4 busy room took it, not confirmed)
  room list     List rooms with their backend status and lounge state
  room close    Write a room's minutes, exit it and close its tab (its directory is kept)
  room wake     Bring back a parked room (or one whose Claude died) by resuming its session in a new tab (--all-dead: every room that died without being closed, one at a time while memory allows)
  room run      Start Claude Code in a named room the lounge can see
  crew          Your rooms as a brigade: a chef room opens commis (spawn), each reports when done (report), cools and is archived by the janitor; doctor finds ghosts and orphans, --watch is a live tree
  index         Scan roots for git repos and write the project index
  projects      List indexed projects
  doctor        Check the room backend, tools, service, project index, plugin and lounge (exit 1 if any fails)
  route         Classify captured reception requests and store the route
  dispatch      Open or feed the room a stored route points to
  janitor       Close rooms idle with nothing pending, with minutes (--dry-run: only print the decisions)
  stats         Print how closed rooms turned out, per task type and model (numbers only)
  correct       Group a project's recent ISSUES and BLOCKED verdicts, reverts and review comments into mistake classes with one Opus call, and open a room per class to encode it (--dry-run: only print the classes)
  history import Import your own Claude Code sessions as context for stats (one Haiku call per new session)
  pass verify   Verify one PR on the running product with a headless Opus verifier and print its verdict (merges nothing; exit 0 PASS, 1 ISSUES, 2 BLOCKED, 3 error)
  pass status   List the open pass jobs (project, PR number, state, round, short SHA and why a job is held), then each project with a pass config: enabled, autoMerge and the verifiers cap
  pass hold     Hold a PR's pass job: nothing verifies or merges it until it is released
  pass release  Release a held pass job: back to the gate after a PASS at its head, else back to the queue
  reception     Run the reception in this terminal (the maître session starts it for you)
  status        Inside a room, declare what it is doing (blocked: offer --option choices; holding: a named pending item, with --until or --for)

Options:
  --demo        Run the lounge with simulated agents
  --port <n>    Preferred port (default 8737; falls back to the next free one)
  --no-open     Do not open a browser window
  --lang <l>    Interface language: en or pt-BR (default: config lang, else your locale)
`;

// The verifier's text is agent text: one safe line each.
export function formatVerify(r: VerifyResult): string[] {
  const v = r.verdict;
  return [
    `verdict: ${v.verdict}`,
    ...(v.reason !== undefined ? [`reason: ${safeLine(v.reason)}`] : []),
    `sha: ${v.sha}`,
    `done check: ${v.doneCheck === '' ? '-' : safeLine(v.doneCheck)}`,
    ...(v.checks.length === 0 ? [] : ['checks:', ...v.checks.map((c) => `  ${safeLine(c.name)}: ${safeLine(c.command)} (exit ${c.exit}) ${safeLine(c.summary)}`)]),
    ...(v.issues.length === 0 ? [] : ['issues:', ...v.issues.map((i) => `  ${safeLine(i.what)} at ${safeLine(i.where)}; repro: ${safeLine(i.repro)}`)]),
    `permission denials: ${v.denials.length}`,
    ...v.denials.map((d) => `  ${safeLine(d)}`),
    `evidence: ${r.evidenceDir}`,
    ...(r.worktree !== undefined ? [`worktree kept: ${r.worktree}`] : []),
  ];
}

function formatRows(rows: RoomRow[]): string[] {
  const cells = rows.map((r) => [r.room, r.project ?? 'scratch', r.model, r.herdr, r.lounge]);
  const widths = cells[0].map((_, i) => Math.max(...cells.map((c) => c[i].length)));
  return cells.map((c) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(widths[i]))).join('  '));
}

// Usually run from an app icon or a shortcut, with no terminal to read stderr: failures also notify.
async function openDoor(cmd: 'open' | 'prompt', env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const ms = Number(env.MAITRE_LOUNGE_WAIT_MS);
    const info = await ensureLounge(env, Number.isFinite(ms) && ms > 0 ? { timeoutMs: ms } : {});
    const url = await ticketUrl(info, cmd === 'open' ? '/' : '/prompt.html', uiLang(env));
    if (await openWindow(cmd === 'open' ? 'lounge' : 'prompt', url, env)) return 0;
    const why = noWindowReason(env);
    console.error(`maitre: ${why}; open ${shellQuote(url)} within a minute`);
    notifyDesktop(why, env);
  } catch (err) {
    const message = (err as Error).message;
    console.error(`maitre: ${message}`);
    notifyDesktop(message, env);
  }
  return 1;
}

async function roomCommand(args: Extract<CliArgs, { cmd: 'room-open' | 'room-send' | 'room-list' | 'room-close' | 'room-wake' | 'room-wake-dead' }>): Promise<void> {
  if (args.cmd === 'room-open') {
    let brief = args.brief;
    if (brief === undefined) {
      try {
        brief = readFileSync(args.briefFile!, 'utf8');
      } catch (err) {
        throw new Error(`could not read the brief file: ${(err as Error).message}`);
      }
    }
    const release = await reserve(args.name);
    let tableModel: string | null = null;
    try {
      const loaded = loadTable();
      for (const w of loaded.warnings) console.error(`maitre: warning: ${w}`);
      if (isTaskType(args.taskType)) tableModel = loaded.table[args.taskType];
    } catch {
      tableModel = null;
    }
    let rec;
    try {
      rec = await openRoom({ name: args.name, project: args.project, model: args.model, taskType: args.taskType, brief, via: 'hand', tableModel });
    } finally {
      release();
    }
    for (const w of rec.warnings) console.error(`maitre: warning: ${w}`);
    console.log(describeOpen(rec));
  } else if (args.cmd === 'room-send') {
    const room = roomSlug(args.room);
    const sent = await deliverToRoom(room, args.text, process.env, confirmOpts(process.env));
    console.log(describeDelivery(room, sent));
    // A script (or a room sending to another) must not take a request that may sit unsent for delivered.
    if (sent.result === 'unsent') process.exitCode = 3;
    if (sent.result === 'unconfirmed') process.exitCode = 4;
  } else if (args.cmd === 'room-wake-dead') {
    if (!(await wakeAllDead(process.env))) process.exitCode = 1;
  } else if (args.cmd === 'room-wake') {
    for (const line of (await wakeRoom(args.room)).lines) console.log(line);
  } else if (args.cmd === 'room-list') {
    const rows = await listRoomRows(process.env, { warn: (w) => console.error(`maitre: warning: ${w}`) });
    console.log(rows.length === 0 ? 'no rooms' : formatRows(rows).join('\n'));
  } else {
    const rec = await closeRoom(args.room, process.env, { writing: () => console.log('writing the minutes…') });
    if (rec.dequeued !== undefined) console.log(rec.dequeued === 'queue' ? `removed ${rec.room} from the queue` : `removed ${rec.room} from the failed queue`);
    if ('open' in rec && rec.open === true) console.log(`room ${rec.room} is still open; close it with: maitre room close ${rec.room}`);
    if ('kind' in rec) {
      console.log(`closed ${rec.room}`);
      if (rec.minutes !== undefined) console.log(`minutes: ${rec.minutes}`);
    }
  }
}

const STOP_WAIT_MS = 60_000;
// The registry is read every 5 s; session folders older than 24 h are pruned every hour.
const SESSION_SCAN_MS = 5_000;
const SESSION_PRUNE_MS = 3_600_000;

export async function runHistoryImport(run: () => Promise<unknown>, err: (line: string) => void = (l) => console.error(l)): Promise<number> {
  try {
    await run();
    return 0;
  } catch (e) {
    err(`maitre: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

// Cooked mode: Ctrl-C still kills the process. Paused after, so herdr alone reads the terminal.
function pressEnter(): Promise<void> {
  process.stdout.write('press Enter to continue');
  return new Promise((done) => {
    const go = () => {
      process.stdin.pause();
      done();
    };
    process.stdin.once('data', go).once('end', go);
  });
}

// herdr takes the whole terminal, which hides what was printed just before. Inside herdr nothing attaches.
export async function pauseForWarnings(warnings: string[], tty: { stdin?: boolean; stdout?: boolean }, env: NodeJS.ProcessEnv, wait: () => Promise<void> = pressEnter): Promise<void> {
  if (warnings.length > 0 && tty.stdin && tty.stdout && !env.HERDR_ENV) await wait();
}

export async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.cmd === 'version') {
    console.log(VERSION);
    return;
  }
  if (args.cmd === 'help') {
    console.log(HELP);
    return;
  }
  if (args.cmd === 'usage-help') {
    console.log(args.text);
    return;
  }
  if (args.cmd === 'usage') {
    console.error(`maitre: ${args.error}`);
    process.exitCode = 2;
    return;
  }
  if (args.cmd === 'start') {
    try {
      const ms = Number(process.env.MAITRE_TRUST_TIMEOUT_MS);
      const r = await startMaitre(process.env, Number.isFinite(ms) && ms > 0 ? { trustTimeoutMs: ms } : {});
      for (const n of r.notes) console.log(n);
      for (const w of r.warnings) console.error(`maitre: warning: ${w}`);
      await pauseForWarnings(r.warnings, { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }, process.env);
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }
    process.exit(await attach(process.env));
  }
  if (args.cmd === 'open' || args.cmd === 'prompt') {
    process.exitCode = await openDoor(args.cmd);
    return;
  }
  if (args.cmd === 'setup') {
    // A pass verifier runs maitre's own code; installing it would change the owner's machine.
    if (process.env.MAITRE_VERIFY_RUN !== undefined && !args.opts.dryRun) {
      console.error('maitre: setup does not run inside a verifier run (MAITRE_VERIFY_RUN is set); use --dry-run');
      process.exitCode = 1;
      return;
    }
    process.exitCode = await runSetup(args.opts);
    return;
  }
  if (args.cmd === 'reception') {
    let code: number;
    try {
      code = await runReception(process.env);
    } catch (err) {
      console.error(`maitre: could not start the reception: ${(err as Error).message}`);
      code = 1;
    }
    process.exit(code);
  }
  if (args.cmd === 'index') {
    try {
      const missing = args.roots.find((r) => !isDir(r));
      if (missing !== undefined) {
        console.error(`maitre: root not found: ${missing}`);
        process.exitCode = 1;
        return;
      }
      const cfg = loadConfig();
      for (const r of args.roots) if (!cfg.roots.includes(r)) cfg.roots.push(r);
      if (cfg.roots.length === 0) {
        console.error('maitre: no roots configured; add a root: maitre index --root <dir>');
        process.exitCode = 1;
        return;
      }
      if (args.roots.length > 0) saveConfig(cfg);
      for (const w of excludedFolders(cfg).warnings) console.error(`maitre: warning: ${w}`);
      const projects = scanProjects(cfg.roots, cfg);
      writeIndex(projects);
      console.log(`maitre: indexed ${projects.length} project(s) under ${cfg.roots.length} root(s)`);
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'projects') {
    try {
      const projects = readIndex();
      if (projects.length === 0) console.log(NO_PROJECTS);
      for (const p of projects) console.log(`${p.name}  ${p.base}  ${p.path}`);
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'doctor') {
    const checks = await runChecks(systemDoctorProbes());
    for (const c of checks) console.log(formatCheck(c));
    if (checks.some((c) => !c.ok)) process.exitCode = 1;
    return;
  }
  if (args.cmd === 'route' || args.cmd === 'dispatch') {
    try {
      if (args.cmd === 'route') {
        const { id, route, warning } = await routeRequests(args.ids);
        if (warning !== undefined) console.error(`maitre: warning: ${warning}`);
        console.log(args.json ? JSON.stringify(warning !== undefined ? { ...route, warning } : route) : describeRoute(id, route));
      } else {
        for (const line of await dispatchRoute(args.id, process.env, confirmOpts(process.env))) {
          if (line.startsWith('warning: ')) console.error(`maitre: ${line}`);
          else console.log(line);
        }
      }
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'crew') {
    try {
      process.exitCode = await runCrew(args.args);
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'janitor') {
    try {
      const ds = await janitorTick(process.env, { dryRun: args.dryRun });
      for (const line of formatDecisions(ds)) console.log(line);
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'stats') {
    const t = loadTableSafe(() => loadTable(process.env));
    for (const line of formatTable(t)) console.log(line);
    const r = readOutcomes(process.env);
    if (r.warning !== undefined) console.error(`maitre: warning: ${r.warning}`);
    for (const line of formatStats(summarize(r.outcomes, { now: Date.now(), days: args.days }), r, args.days)) console.log(line);
    if (!('error' in t) && t.learn) {
      const ctx = { configPath: safeLine(configPath(process.env)), unreadable: r.warning !== undefined };
      for (const line of formatSuggestions(suggest(r.outcomes, t, { now: Date.now() }), t, ctx)) console.log(line);
    }
    const h = readHistory(process.env);
    if (h.warning !== undefined) console.error(`maitre: warning: ${h.warning}`);
    for (const line of formatHistory(summarizeHistory(h.sessions, { now: Date.now(), days: args.days }), h, args.days)) console.log(line);
    for (const line of passStatsLines(args.days, Date.now())) console.log(line);
    return;
  }
  if (args.cmd === 'correct') {
    try {
      const r = await runCorrect(args.project, { days: args.days, max: args.max, dryRun: args.dryRun }, process.env);
      for (const line of r.lines) console.log(line);
      if (r.failed) process.exitCode = 1;
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'pass-status') {
    for (const line of formatStatus(listJobs(process.env), process.env)) console.log(line);
    try {
      const cfg = loadConfig(process.env);
      const { verifiers } = settings(process.env);
      const onOff = (b: boolean) => (b ? 'on' : 'off');
      for (const name of Object.keys(cfg.projects).sort()) {
        if (!Object.hasOwn(cfg.projects[name] ?? {}, 'pass')) continue;
        const { pass } = passSettings(cfg, name);
        console.log(`${safeLine(name)}: enabled ${onOff(pass.enabled)}, autoMerge ${onOff(pass.autoMerge)}, verifiers ${verifiers}`);
      }
    } catch (err) {
      console.error(`maitre: cannot read ${safeLine(configPath(process.env))}: ${safeLine((err as Error).message)}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'pass-hold' || args.cmd === 'pass-release') {
    try {
      const j = args.cmd === 'pass-hold' ? holdJob(args.url, process.env) : releaseJob(args.url, process.env);
      for (const line of formatStatus([j], process.env)) console.log(line);
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'pass-verify') {
    try {
      const r = await runVerify(args.url, process.env);
      for (const w of r.warnings) console.error(`maitre: warning: ${w}`);
      for (const line of formatVerify(r)) console.log(line);
      process.exitCode = r.verdict.verdict === 'PASS' ? 0 : r.verdict.verdict === 'ISSUES' ? 1 : 2;
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 3;
    }
    return;
  }
  if (args.cmd === 'history-import') {
    process.exitCode = await runHistoryImport(() => importHistory({ days: args.days, dryRun: args.dryRun, yes: args.yes }, process.env));
    return;
  }
  if (args.cmd === 'status') {
    process.exitCode = runStatus(args.status, args.text, args.options, process.env, args.limit);
    return;
  }
  if (args.cmd === 'room-open' || args.cmd === 'room-send' || args.cmd === 'room-list' || args.cmd === 'room-close' || args.cmd === 'room-wake' || args.cmd === 'room-wake-dead') {
    try {
      await roomCommand(args);
    } catch (err) {
      console.error(`maitre: ${(err as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.cmd === 'room-run') {
    try {
      roomSlug(args.room);
    } catch {
      console.error(`maitre: invalid room name ${JSON.stringify(args.room)}; use letters or digits`);
      process.exitCode = 2;
      return;
    }
    if (args.home !== undefined) process.env.MAITRE_HOME = args.home;
    let brief: string | undefined;
    if (args.briefFile !== undefined) {
      try {
        brief = readFileSync(args.briefFile, 'utf8');
      } catch (err) {
        console.error(`maitre: could not read the brief file: ${(err as Error).message}`);
        recordRoomExit(args.room, process.env, args.run);
        process.exitCode = 1;
        return;
      }
    }
    let code: number;
    try {
      code = await runRoom(args.room, args.extra, process.env, brief, args.run, args.home !== undefined);
    } catch (err) {
      console.error(`maitre: could not prepare the room: ${(err as Error).message}`);
      code = 1;
    }
    process.exit(code);
  }
  const root = join(REPO_ROOT, 'lounge');
  const startFailed = (why: string): void => {
    console.error(`maitre: could not start the lounge: ${why}`);
    process.exitCode = 1;
  };
  if (!isDir(root)) return startFailed(`${root} is missing`);
  const live = !args.demo;
  const alreadyRunning = (port: number): void => {
    console.error(`maitre: a lounge is already running on port ${port}`);
    // serve exits 0 so the unit's Restart=on-failure does not loop while a terminal lounge runs.
    process.exitCode = args.cmd === 'serve' ? 0 : 1;
  };
  // Read before the probe: an owner recorded after this is a lounge that started alongside this one.
  const seen = live ? readLoungeInfo()?.pid : undefined;
  if (live) {
    const running = await liveLounge();
    if (running) return alreadyRunning(running.port);
  }
  const token = live ? (port: number) => claimLounge(port, process.env, seen) : randomBytes(32).toString('hex');
  const rooms = live ? new LiveRooms() : undefined;
  const tickets = new TicketStore();
  const reception = rooms && receptionRoutes({ queue: new ReceptionQueue(), env: process.env, floorsChanged: () => rooms.refresh() });
  const scanDeps = defaultScanDeps(process.env);
  const board = new DecisionBoard();
  const sessions =
    rooms &&
    new LiveSessions(process.env, {
      isRoomSession: (s) => rooms.knowsSession(s),
      interactive: (s) => interactive(s, scanDeps),
      actions: (f) => actionsFor(f),
      openPrompt: (s, p) => board.isOpen(s, p),
      promptGone: (s, p) => board.close(s, p),
      sessionGone: (s) => board.closeSession(s),
    });
  board.onDelivered((s, p, d) => sessions?.answered(s, p, d.behavior === 'deny'));
  const hookRoutes = rooms && sessions && sessionRoutes({ sessions, env: process.env, scan: scanDeps, board });
  const loungeRoutes = rooms && liveRoutes(rooms, { tickets, reception });
  let server;
  try {
    server = await startLoungeServer({
      root,
      port: args.port,
      token,
      tickets,
      routes: loungeRoutes && ((req, res, url, auth) => hookRoutes?.(req, res, url, auth) === true || loungeRoutes(req, res, url, auth)),
    });
  } catch (err) {
    if (err instanceof LoungeTaken) return alreadyRunning(err.port);
    return startFailed((err as Error).message);
  }
  const tail = rooms && new EventTail(join(maitreHome(), 'state'), (line) => rooms.apply(line));
  // The first scan is synchronous: existing rooms are replayed before the URL is printed.
  tail?.start();
  // Nothing awaits from here to the first scan: no request is served between the replay and the routes being live.
  // Rooms come first, so knowsSession already holds their sessions when the replay judges each session's lines.
  let scanTimer: NodeJS.Timeout | undefined;
  let pruneTimer: NodeJS.Timeout | undefined;
  if (rooms && sessions) {
    replaySessions(process.env, (line) => sessions.apply(line, { replay: true }));
    rooms.attach(sessions);
    const scan = (): void => {
      try {
        sessions.scanned(scanOutside(process.env, scanDeps));
      } catch (err) {
        warnOnce(`session scan: ${(err as Error).message.split('\n')[0]}`);
      }
    };
    const prune = (): void => {
      try {
        pruneSessions(process.env, (s) => sessions.live(s), Date.now());
      } catch (err) {
        warnOnce(`session prune: ${(err as Error).message.split('\n')[0]}`);
      }
    };
    scan();
    prune();
    scanTimer = setInterval(scan, SESSION_SCAN_MS);
    scanTimer.unref();
    pruneTimer = setInterval(prune, SESSION_PRUNE_MS);
    pruneTimer.unref();
  }
  const unwatch = rooms?.watch();
  let ticks: Ticks | undefined;
  let notes: BlockNotifier | undefined;
  let stopping = false;
  // A tick in flight finishes first: a close cut by the exit would be resumed later from its marker.
  const stop = () => {
    // A second signal: the user does not want to wait for the tick.
    if (stopping) process.exit(0);
    stopping = true;
    notes?.stop();
    void (async () => {
      // Not forever: a tick stuck on a call that never returns must not keep the service from stopping.
      await Promise.race([Promise.all([ticks?.stop(), notes?.idle()]), new Promise((r) => setTimeout(r, STOP_WAIT_MS).unref())]);
      unwatch?.();
      clearInterval(scanTimer);
      clearInterval(pruneTimer);
      tail?.stop();
      try {
        if (live) releaseLounge();
      } catch (err) {
        console.error(`maitre: could not release lounge.json: ${(err as Error).message}`);
      }
      await server.close();
      process.exit(0);
    })();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // A closed terminal sends SIGHUP: without a handler the lounge dies holding lounge.json's pid.
  process.on('SIGHUP', stop);
  if (args.cmd === 'serve') {
    console.log(`maitre serve: http://127.0.0.1:${server.port}/`);
  } else {
    let query = '';
    if (args.demo) query += '&demo=1';
    const lang = args.lang ?? uiLang(process.env);
    if (lang !== 'en') query += `&lang=${lang}`;
    console.log(`maitre lounge: ${server.url}${query}`);
    // The window gets a one-time ticket: the key URL above is for this terminal only.
    if (args.open && !(await openWindow('lounge', `http://127.0.0.1:${server.port}/?ticket=${tickets.issue()}${query}`))) {
      console.error(`maitre: ${noWindowReason(process.env)}; open ${shellQuote(server.url + query)} by hand`);
    }
    console.log('Press Ctrl+C to stop.');
  }
  if (rooms) {
    const t = startTicks(process.env, { after: () => rooms.refresh() });
    ticks = t;
    // After the replay above, so only changes from here on wake the doorman.
    rooms.on((room) => {
      if (forTicks(room)) t.roomUpdate(room);
    });
    // The lounge has no page for one room: its button opens the lounge.
    notes = blockNotifier(process.env, {
      ...(sessions !== undefined ? { answerSession: (session: string, body: Record<string, unknown>) => answerSession(sessions, board, session, body) } : {}),
      open: (denv) => {
        const lang = args.lang ?? uiLang(process.env);
        openWindow('lounge', `http://127.0.0.1:${server.port}/?ticket=${tickets.issue()}${lang === 'en' ? '' : `&lang=${lang}`}`, denv).catch((err: Error) => warnOnce(`lounge window: ${err.message}`));
      },
    });
    notes.watch(rooms);
  }
}
