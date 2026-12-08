import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { answerThrough, blockNow } from './answer.js';
import { conversationTurns } from './conversation.js';
import { HOOK_EVENTS, type HookLine } from './events.js';
import { warnOnce } from './floors.js';
import { checkMessage, type SpawnTerminal } from './lounge-reception.js';
import type { LoungeAuth } from './lounge-server.js';
import { defaultScanDeps, findTranscript, hostOf, liveFor, type ScanDeps } from './outside.js';
import { message } from './pending.js';
import { CANNOT_MESSAGE, CANNOT_OPEN, NOT_RUNNING, TWO_AT_ONCE, actionsFor, fileTranscript, followUpKey, openOutside, typeFollowUp, type FollowUpDeps } from './session-actions.js';
import { PROMPT_ID, answerSession, roomKey, type DecisionBoard } from './session-decisions.js';
import { HOOK_PROTOCOL } from './session-protocol.js';
import { appendSessionLine } from './session-files.js';
import { sessionKey, type LiveSessions } from './sessions.js';
import { isSessionId } from './text.js';
import { backendFor } from './room-backend.js';
import { readRoom } from './rooms.js';
import { transcriptStamp } from './minutes.js';
import { claudeProjectsDir } from './transcripts.js';
import { REPO_ROOT, roomSlug } from './paths.js';
import { notAllowed } from './lounge-server.js';

// The plugin's own helpers, loaded from where it lives: it is plain ESM that tsc never copies to dist/.
const { str, isObject } = (await import(pathToFileURL(join(REPO_ROOT, 'plugin', 'hooks', 'trim.mjs')).href)) as {
  str: (v: unknown, cap: Cap) => string | undefined;
  isObject: (v: unknown) => v is Record<string, unknown>;
};

export { HOOK_PROTOCOL };
export const HOOK_BODY_MAX = 32 * 1024;

// The lounge's copy of CAP in plugin/hooks/trim.mjs (a test pins them): the plugin trims every line, and the
// lounge trims again what it keeps, whatever sent it.
export const HOOK_CAPS = {
  input: { chars: 2000, bytes: 2000 },
  askedInput: { chars: 4096, bytes: 4096 },
  prompt: { chars: 300, bytes: 400 },
  last_message: { chars: 500, bytes: 600 },
  answers: { bytes: 300 },
  tool: { chars: 96, bytes: 96 },
  id: { chars: 48, bytes: 48 },
  path: { chars: 1024, bytes: 4096 },
};

type Cap = { chars: number; bytes: number };
type Routes = (req: IncomingMessage, res: ServerResponse, url: URL, auth?: LoungeAuth) => boolean;

export interface SessionRouteDeps {
  sessions: LiveSessions;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  scan?: Pick<ScanDeps, 'sessionsDir' | 'proc' | 'uid' | 'onlyFiles'>;
  board?: DecisionBoard;
  spawnTerminal?: SpawnTerminal;
  // Where a session's transcript is: the registry's session id is all it is given (a test sees what is asked for).
  transcript?: (session: string) => string | undefined;
  // The follow-up's confirmation window and clock, for a test.
  followUp?: Pick<FollowUpDeps, 'now' | 'sleep' | 'confirmMs' | 'pollMs'>;
}

const PR_URL = /https:\/\/github\.com\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}\/pull\/\d{1,10}(?!\d)/;
const MAX_COUNT = 100_000;
const ASKED = new Set(['PreToolUse', 'PermissionRequest']);
const MAX_TRANSCRIPTS = 256;
const SESSION_PATH = /^\/api\/sessions\/([^/]+)\/(answer|open|message|conversation)$/;

const size = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

// The plugin shrinks an input to fit before it sends it; one still over its cap is a client that did not, and its
// shape cannot be trusted: it is dropped and marked truncated.
function inputOf(v: unknown, cap: Cap): { input?: unknown; truncated?: true } {
  if (v === undefined) return {};
  try {
    return size(v) <= cap.bytes ? { input: v } : { truncated: true };
  } catch {
    return { truncated: true };
  }
}

function answersOf(v: unknown): Record<string, string> | undefined {
  if (!isObject(v)) return undefined;
  const out: Record<string, string> = {};
  for (const k of Object.keys(v)) if (typeof v[k] === 'string') out[k] = v[k] as string;
  return size(out) <= HOOK_CAPS.answers.bytes ? out : undefined;
}

function responseOf(v: unknown): HookLine['response'] | undefined {
  if (!isObject(v)) return undefined;
  const r: NonNullable<HookLine['response']> = {};
  const agentId = str(v.agentId, HOOK_CAPS.id);
  const resolvedModel = str(v.resolvedModel, HOOK_CAPS.id);
  // As in the plugin: only a PR URL leaves the session.
  const stdout = typeof v.stdout === 'string' ? PR_URL.exec(v.stdout)?.[0] : undefined;
  const answers = answersOf(v.answers);
  if (agentId !== undefined) r.agentId = agentId;
  if (resolvedModel !== undefined) r.resolvedModel = resolvedModel;
  if (stdout !== undefined) r.stdout = stdout;
  if (answers !== undefined) r.answers = answers;
  if (typeof v.is_error === 'boolean') r.is_error = v.is_error;
  return Object.keys(r).length > 0 ? r : undefined;
}

// What the plugin's body becomes: only these fields, each typed and capped. The clock, the room key and the
// version are the lounge's; `outside`, `prompt_id` and every maître-only field can never come from a client.
// A string is the reason it is refused.
export function hookLine(body: unknown, now: number): HookLine | 'outdated' | string {
  if (!isObject(body)) return 'the body must be a JSON object';
  const raw = isObject(body.line) ? body.line : undefined;
  if (body.v !== HOOK_PROTOCOL) return 'outdated';
  if (raw === undefined) return 'the body needs a line';
  const session = raw.session;
  if (!isSessionId(session)) return 'the line needs a valid session id';
  const event = raw.event;
  if (typeof event !== 'string' || !(HOOK_EVENTS as readonly string[]).includes(event)) return 'the line needs one of the Claude Code hook events';

  const line: HookLine = { v: 1, ts: now, room: sessionKey(session), session, event };
  const put = <K extends keyof HookLine>(k: K, v: HookLine[K] | undefined): void => {
    if (v !== undefined) line[k] = v;
  };
  const { input, truncated } = inputOf(raw.input, ASKED.has(event) ? HOOK_CAPS.askedInput : HOOK_CAPS.input);
  put('agent_id', str(raw.agent_id, HOOK_CAPS.id));
  put('agent_type', str(raw.agent_type, HOOK_CAPS.id));
  put('tool', str(raw.tool, HOOK_CAPS.tool));
  put('tool_use_id', str(raw.tool_use_id, HOOK_CAPS.id));
  put('input', input);
  put('input_truncated', truncated ?? (raw.input_truncated === true ? true : undefined));
  put('response', responseOf(raw.response));
  put('last_message', str(raw.last_message, HOOK_CAPS.last_message));
  if (typeof raw.background_running === 'number' && Number.isInteger(raw.background_running) && raw.background_running >= 0) put('background_running', Math.min(raw.background_running, MAX_COUNT));
  put('model', str(raw.model, HOOK_CAPS.id));
  if (event === 'SessionStart') put('source', str(raw.source, HOOK_CAPS.id));
  put('transcript', str(raw.transcript, HOOK_CAPS.path));
  put('prompt', str(raw.prompt, HOOK_CAPS.prompt));
  if (typeof raw.synthetic === 'boolean') line.synthetic = raw.synthetic;
  put('cwd', str(raw.cwd, HOOK_CAPS.path));
  put('permission_mode', str(raw.permission_mode, HOOK_CAPS.id));
  put('entrypoint', str(raw.entrypoint, HOOK_CAPS.id));
  return line;
}

const isRoomName = (v: unknown): v is string => {
  try {
    return typeof v === 'string' && roomSlug(v) === v;
  } catch {
    return false;
  }
};

// Only a room maître opened in a backend that cannot type is answered through its hook.
function answeredByHook(room: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const rec = readRoom(room, env);
    return rec !== undefined && !backendFor(rec).canType;
  } catch {
    return false;
  }
}

// A session is interactive when the registry lists a live process for it and none of them is host `other`.
export function interactive(session: string, scan: Pick<ScanDeps, 'sessionsDir' | 'proc' | 'uid' | 'onlyFiles'>): boolean {
  const live = liveFor(session, scan);
  return live.length > 0 && live.every(({ e, p }) => hostOf(e, p) !== 'other');
}

function send(res: ServerResponse, status: number, json: unknown, extra: Record<string, string> = {}): true {
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
    res.end(JSON.stringify(json));
  }
  return true;
}

const fail = (res: ServerResponse, status: number, msg: string, extra: Record<string, string> = {}): true => send(res, status, { kind: 'error', message: msg }, extra);

// undefined: the body passed HOOK_BODY_MAX; reading stops there.
function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (c: Buffer): void => {
      total += c.length;
      if (total > HOOK_BODY_MAX) {
        req.off('data', onData);
        req.off('end', onEnd);
        resolve(undefined);
        return;
      }
      chunks.push(c);
    };
    const onEnd = (): void => resolve(Buffer.concat(chunks));
    req.on('data', onData);
    req.on('end', onEnd);
    req.once('error', reject);
  });
}

const tooLarge = (res: ServerResponse): true => fail(res, 413, 'the request is too long (at most 32 KiB)', { connection: 'close' });

export function sessionRoutes(deps: SessionRouteDeps): Routes {
  const now = deps.now ?? Date.now;
  const scan = deps.scan ?? defaultScanDeps(deps.env);
  // The board these routes poll is the one a room's answer is decided on.
  if (deps.board !== undefined) answerThrough(deps.board);

  async function hook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') {
      req.resume();
      fail(res, 400, 'the body must be JSON (content-type: application/json)');
      return;
    }
    if (Number(req.headers['content-length'] ?? 0) > HOOK_BODY_MAX) {
      req.resume();
      tooLarge(res);
      return;
    }
    const raw = await readBody(req);
    if (raw === undefined) {
      tooLarge(res);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      fail(res, 400, 'the body is not valid JSON');
      return;
    }
    // A room's prompt: its line is in the room's own events file, so only the id its hook waits on comes here.
    if (isObject(body) && body.room !== undefined) {
      const { room, prompt } = body;
      if (!isRoomName(room) || typeof prompt !== 'string' || !PROMPT_ID.test(prompt)) return void fail(res, 400, 'the body needs a room and a prompt id');
      if (deps.board === undefined || !answeredByHook(room, deps.env)) return void send(res, 200, { kind: 'ignored' });
      deps.board.open(roomKey(room), prompt);
      return void send(res, 200, { kind: 'ok', prompt });
    }
    const at = now();
    const built = hookLine(body, at);
    if (built === 'outdated') {
      const session = isObject(body) && isObject(body.line) ? body.line.session : undefined;
      if (isSessionId(session)) deps.sessions.outdated(session);
      send(res, 409, { kind: 'outdated', want: HOOK_PROTOCOL });
      return;
    }
    if (typeof built === 'string') {
      fail(res, 400, built);
      return;
    }
    // The store's own gate (entrypoint, a room's session, an ended or over-cap session): nothing is issued, written or opened for a line it refuses.
    if (!deps.sessions.takes(built)) {
      send(res, 200, { kind: 'ignored' });
      return;
    }
    let prompt: string | undefined;
    if (built.event === 'PermissionRequest' && interactive(built.session, scan)) {
      prompt = randomBytes(12).toString('base64url');
      built.prompt_id = prompt;
      deps.board?.open(built.session, prompt);
    }
    try {
      appendSessionLine(built, deps.env);
    } catch (err) {
      warnOnce(`could not write a session line: ${message(err)}`);
    }
    deps.sessions.apply(built);
    send(res, 200, { kind: 'ok', ...(prompt !== undefined ? { prompt } : {}) });
  }

  // The hook's long-poll: held until the lounge has a decision for the prompt, it closes, or the hold ends.
  async function decision(req: IncomingMessage, res: ServerResponse, board: DecisionBoard, url: URL): Promise<void> {
    const room = url.searchParams.get('room');
    const session = room === null ? url.searchParams.get('session') : isRoomName(room) ? roomKey(room) : null;
    const prompt = url.searchParams.get('prompt');
    if (session === null || (room === null && !isSessionId(session)) || prompt === null || !PROMPT_ID.test(prompt)) {
      fail(res, 400, 'the query needs a valid session or room, and a prompt');
      return;
    }
    // The response's close, not the request's: since Node 16 the request closes once it has been read.
    const closed = new Promise<void>((ok) => res.once('close', ok));
    let reply = await board.poll(session, prompt, closed);
    if (res.destroyed) return;
    // A session's board entry is closed by the store when its prompt moves on; a room's is checked here, before anything is handed out.
    if (room !== null && blockNow(room, deps.env)?.promptId !== prompt) {
      board.close(session, prompt);
      reply = { kind: 'gone' };
    }
    if (reply.kind === 'decision') res.once('finish', () => board.delivered(session, prompt));
    send(res, 200, reply);
  }

  // The browser routes' body: JSON, within the cap. undefined: the reply was sent.
  async function jsonBody(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | undefined> {
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') {
      req.resume();
      fail(res, 400, 'the body must be JSON (content-type: application/json)');
      return undefined;
    }
    if (Number(req.headers['content-length'] ?? 0) > HOOK_BODY_MAX) {
      req.resume();
      tooLarge(res);
      return undefined;
    }
    const raw = await readBody(req);
    if (raw === undefined) {
      tooLarge(res);
      return undefined;
    }
    try {
      return { body: JSON.parse(raw.toString('utf8')) };
    } catch {
      fail(res, 400, 'the body is not valid JSON');
      return undefined;
    }
  }

  async function answer(req: IncomingMessage, res: ServerResponse, board: DecisionBoard, session: string): Promise<void> {
    const parsed = await jsonBody(req, res);
    if (parsed === undefined) return;
    const out = await answerSession(deps.sessions, board, session, parsed.body);
    if ('error' in out) fail(res, out.status, out.error);
    else send(res, 200, { kind: 'ok', lines: out.lines, ...(out.needsYou === true ? { needsYou: true } : {}) });
  }

  // The session's own pane, from the registry's facts: the id is all the page sends.
  async function open(req: IncomingMessage, res: ServerResponse, session: string): Promise<void> {
    const parsed = await jsonBody(req, res);
    if (parsed === undefined) return;
    if (!isObject(parsed.body) || Object.keys(parsed.body).length > 0) return void fail(res, 400, 'the request must be an empty JSON object');
    if (!deps.sessions.live(session)) return void fail(res, 409, NOT_RUNNING);
    const f = deps.sessions.facts(session);
    if (f === undefined || actionsFor(f).open === undefined) return void fail(res, 409, CANNOT_OPEN);
    const opened = await openOutside(f, deps.env, deps.spawnTerminal !== undefined ? { spawnTerminal: deps.spawnTerminal } : {});
    if (opened.ok) send(res, 200, { kind: 'ok' });
    else fail(res, opened.status, opened.message);
  }

  const typingNow = new Set<string>();
  // Found once per session from its cwd and the projects folder, and looked for again only once that file is gone.
  const transcripts = new Map<string, string>();
  const transcriptOf =
    deps.transcript ??
    ((session: string): string | undefined => {
      const known = transcripts.get(session);
      if (known !== undefined && transcriptStamp(known, session, deps.env) !== undefined) return known;
      transcripts.delete(session);
      const found = findTranscript(claudeProjectsDir(deps.env), session, deps.sessions.facts(session)?.cwd);
      if (found === undefined) return undefined;
      if (transcripts.size >= MAX_TRANSCRIPTS) transcripts.delete(transcripts.keys().next().value!);
      transcripts.set(session, found);
      return found;
    });

  // The panel's follow-up: typed into the session's own pane, so it arrives as the user's words. The pane is the
  // registry's, never one a client names; the text is all the page sends.
  async function messageTo(req: IncomingMessage, res: ServerResponse, session: string): Promise<void> {
    const parsed = await jsonBody(req, res);
    if (parsed === undefined) return;
    const m = checkMessage(parsed.body);
    if (typeof m === 'string') return void fail(res, 400, m);
    if (!deps.sessions.live(session)) return void fail(res, 409, NOT_RUNNING);
    const f = deps.sessions.facts(session);
    const pane = f === undefined ? undefined : followUpKey(f);
    if (f === undefined || pane === undefined || actionsFor(f).message !== true) return void fail(res, 409, CANNOT_MESSAGE);
    // The page may send again while the first is still being confirmed: it is refused, never typed behind the first.
    // Keyed by the pane: two session ids that name one pane never type into it at once.
    if (typingNow.has(pane)) return void fail(res, 409, TWO_AT_ONCE);
    typingNow.add(pane);
    try {
      const out = await typeFollowUp(f, m.text, {
        env: deps.env,
        ...deps.followUp,
        registry: () => {
          const live = liveFor(session, scan);
          const x = live[0];
          if (x === undefined) return undefined;
          const { e, p } = x;
          return { status: e.status ?? 'unknown', ...(e.waitingFor !== undefined ? { waitingFor: e.waitingFor } : {}), pids: live.length, pid: e.pid, procStart: e.procStart, env: p.env };
        },
        proc: scan.proc,
        blocked: () => deps.sessions.view(session)?.block !== undefined,
        transcript: fileTranscript(() => transcriptOf(session), session, deps.env),
      });
      if (out.kind === 'refused') fail(res, out.status, out.message);
      else send(res, 200, { kind: out.kind, lines: out.lines });
    } finally {
      typingNow.delete(pane);
    }
  }

  // The session's last turns, from its own transcript: known to the store and listed live by the registry, and found
  // from the id alone, never from a path a client sends.
  function conversation(res: ServerResponse, session: string): void {
    if (!deps.sessions.live(session)) return void fail(res, 404, `no session ${session}`);
    if (liveFor(session, scan).length === 0) return void fail(res, 409, NOT_RUNNING);
    send(res, 200, { turns: conversationTurns(sessionKey(session), transcriptOf(session), session, deps.env) });
  }

  const guard = (res: ServerResponse, work: Promise<void>, what: string): void => {
    work.catch((err: unknown) => {
      warnOnce(`${what}: ${message(err)}`);
      if (res.headersSent) res.destroy();
      else fail(res, 500, 'the request could not be handled');
    });
  };

  const forbidden = (req: IncomingMessage, res: ServerResponse): true => {
    req.resume();
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return true;
  };

  return (req, res, url, auth) => {
    const board = deps.board;
    if (board !== undefined && url.pathname === '/api/hook/decision') {
      if (req.method !== 'GET') return notAllowed(req, res, 'GET');
      if (auth !== 'header') return forbidden(req, res);
      guard(res, decision(req, res, board, url), '/api/hook/decision');
      return true;
    }
    const sessionFor = SESSION_PATH.exec(url.pathname);
    if (sessionFor !== null && (sessionFor[2] !== 'answer' || board !== undefined)) {
      const what = sessionFor[2]!;
      const read = what === 'conversation';
      if (req.method !== (read ? 'GET' : 'POST')) return notAllowed(req, res, read ? 'GET' : 'POST');
      // A session's own words: a page of the lounge asks for them, never a link or an image tag.
      if (read && auth !== 'header' && req.headers['x-maitre-request'] !== '1') return forbidden(req, res);
      // Typing as the user is the browser's (its cookie, or a window's ticket): the token, in the header or in
      // ?key=, is what any process of the user's (a session's own hook, a script) can present.
      if (what === 'message' && auth !== 'cookie' && auth !== 'ticket') return forbidden(req, res);
      let session: string;
      try {
        session = decodeURIComponent(sessionFor[1]!);
      } catch {
        req.resume();
        return fail(res, 400, 'invalid session id');
      }
      if (!isSessionId(session)) {
        req.resume();
        return fail(res, 400, 'invalid session id');
      }
      if (read) {
        req.resume();
        guard(res, Promise.resolve().then(() => conversation(res, session)), `/api/sessions/${what}`);
        return true;
      }
      guard(res, what === 'answer' ? answer(req, res, board!, session) : what === 'open' ? open(req, res, session) : messageTo(req, res, session), `/api/sessions/${what}`);
      return true;
    }
    if (url.pathname !== '/api/hook') return false;
    if (req.method !== 'POST') return notAllowed(req, res, 'POST');
    if (auth !== 'header') return forbidden(req, res);
    hook(req, res).catch((err: unknown) => {
      warnOnce(`/api/hook: ${message(err)}`);
      if (res.headersSent) res.destroy();
      else fail(res, 500, 'the line could not be handled');
    });
    return true;
  };
}
