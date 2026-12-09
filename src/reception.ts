import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { readJson, writeJsonAtomic } from './config.js';
import { cleanEnv } from './env.js';
import { writeReceptionSettings } from './hook-settings.js';
import { liveLounge, type LoungeInfo } from './lounge-file.js';
import { ensureLounge, openWindow, ticketUrl, uiLang } from './open-app.js';
import { maitreHome, sleep, MAITRE_BIN, REPO_ROOT } from './paths.js';
import { closeLabeledTabs, closeRoomTabs, isRecord, lostClaude, markNotRunning, probeRoom, roomLabel, MODEL } from './room-open.js';
import { BackendError, defaultBackend, windowOf, windowsFor, type HerdrHandle, type RoomBackend, type RoomSpec, type Windows } from './room-backend.js';
import { runForeground } from './room-run.js';
import { stillStarting } from './wake.js';
import { isOpening } from './queue.js';
import { listRooms, readRoom } from './rooms.js';
import { handleTrust, type TrustResult } from './trust.js';

export const RECEPTION_LABEL = 'reception';
export const LOUNGE_LABEL = 'lounge';

const BIN_DIR = dirname(MAITRE_BIN);
const PROMPT_FILE = join(REPO_ROOT, 'reception', 'PROMPT.md');
const DEFAULT_MODEL = 'sonnet';
const LOUNGE_URL = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}\/\?key=[0-9a-f]{64}(?:&lang=pt-BR)?$/;
const LOUNGE_WAIT_MS = 10_000;
const POLL_MS = 100;
export const SERVICE_NOTE = 'lounge: run maitre open or use the maître icon';

interface Tab {
  workspaceId: string;
  paneId: string;
}
interface Tabs {
  session: string;
  reception?: Tab;
  lounge?: Tab & { url?: string; loungePid?: number };
}

export function receptionDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = join(maitreHome(env), 'reception');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

// Production always runs Sonnet; MAITRE_RECEPTION_MODEL exists for cheap smoke runs.
function receptionModel(env: NodeJS.ProcessEnv): string {
  const model = env.MAITRE_RECEPTION_MODEL || DEFAULT_MODEL;
  if (!MODEL.test(model)) throw new Error(`invalid model ${JSON.stringify(model)} in MAITRE_RECEPTION_MODEL`);
  return model;
}

export interface ReceptionCommand {
  cmd: 'claude';
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function buildReceptionCommand(env: NodeJS.ProcessEnv = process.env, userHome?: string): ReceptionCommand {
  const home = maitreHome(env);
  const model = receptionModel(env);
  const settings = writeReceptionSettings({ ...env, MAITRE_HOME: home }, userHome);
  receptionDir({ ...env, MAITRE_HOME: home });
  const out: NodeJS.ProcessEnv = { ...cleanEnv(env), MAITRE_HOME: home, MAITRE_RECEPTION: '1' };
  out.PATH = env.PATH ? `${BIN_DIR}${delimiter}${env.PATH}` : BIN_DIR;
  const args = [
    '--model', model,
    '--setting-sources', '',
    '--tools', 'Bash',
    '--permission-mode', 'auto',
    '--settings', settings,
    '--append-system-prompt', readFileSync(PROMPT_FILE, 'utf8'),
  ];
  return { cmd: 'claude', args, env: out };
}

export function runReception(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { cmd, args, env: childEnv } = buildReceptionCommand(env);
  return runForeground(cmd, args, { env: childEnv, cwd: receptionDir(childEnv) });
}

export function attach(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return defaultBackend(env).attach(env);
}

const tabsFile = (env: NodeJS.ProcessEnv) => join(maitreHome(env), 'reception', 'tabs.json');
// Written by the reception's SessionStart hook (hooks/reception-request.mjs).
const startedMarker = (env: NodeJS.ProcessEnv) => join(maitreHome(env), 'reception', 'session-started');

const isTab = (t: unknown): t is Tab =>
  typeof t === 'object' && t !== null && typeof (t as Tab).workspaceId === 'string' && typeof (t as Tab).paneId === 'string';

// tabs.json keeps a tab without its instance, which is the file's `session`.
const handleOfTab = (session: string, tab: Tab): HerdrHandle => ({ session, workspaceId: tab.workspaceId, paneId: tab.paneId });
const tabOf = (backend: RoomBackend, handle: HerdrHandle): Tab => ({ workspaceId: backend.windowOf(handle), paneId: handle.paneId });

function readTabs(session: string, env: NodeJS.ProcessEnv): Tabs {
  let raw: unknown;
  try {
    raw = readJson(tabsFile(env));
  } catch {
    return { session };
  }
  const t = raw as Partial<Tabs> | undefined;
  if (t?.session !== session) return { session };
  const out: Tabs = { session };
  if (isTab(t.reception)) out.reception = { workspaceId: t.reception.workspaceId, paneId: t.reception.paneId };
  if (isTab(t.lounge)) {
    out.lounge = { workspaceId: t.lounge.workspaceId, paneId: t.lounge.paneId };
    if (typeof t.lounge.url === 'string') out.lounge.url = t.lounge.url;
    if (Number.isInteger(t.lounge.loungePid) && t.lounge.loungePid! > 0) out.lounge.loungePid = t.lounge.loungePid;
  }
  return out;
}

// Any tab labelled `reception` with a live Claude counts; tabs.json only says which one to try first.
async function liveReception(backend: RoomBackend, tabs: Tabs, windows: Windows): Promise<Tab | undefined> {
  const recorded = tabs.reception?.workspaceId;
  const labelled = windows.filter((w) => w.label === RECEPTION_LABEL).sort((a, b) => Number(b.id === recorded) - Number(a.id === recorded));
  for (const w of labelled) {
    let panes: HerdrHandle[];
    try {
      panes = (await backend.panes(w.id)) as HerdrHandle[];
    } catch (e) {
      if (e instanceof BackendError && e.code === 'workspace_not_found') continue;
      throw e;
    }
    for (const pane of panes) {
      const live = await backend.alive(pane);
      if (live !== 'not running' && live !== 'gone') return tabOf(backend, pane);
    }
  }
  return undefined;
}

// The URL line can wrap in a narrow pane, and the URL itself never holds whitespace.
export function parseLoungeUrl(screen: string): string | undefined {
  const m = /maitre lounge: ([\s\S]*?)Press Ctrl\+C/.exec(screen);
  const url = m?.[1]?.replace(/\s+/g, '');
  return url !== undefined && LOUNGE_URL.test(url) ? url : undefined;
}

async function openTab(backend: RoomBackend, spec: RoomSpec): Promise<Tab> {
  return tabOf(backend, (await backend.open(spec)) as HerdrHandle);
}

async function waitForUrl(backend: RoomBackend, pane: HerdrHandle, ms: number, pollMs: number): Promise<string | undefined> {
  const deadline = Date.now() + ms;
  for (;;) {
    const url = parseLoungeUrl(await backend.read(pane));
    if (url !== undefined || Date.now() >= deadline) return url;
    await sleep(pollMs);
  }
}

// Every room in the registry is probed, closed or not: herdr may have restored its tab as a bare shell.
// A room being opened or woken is left alone: its new tab is not on its record yet.
async function sweepRooms(env: NodeJS.ProcessEnv, warnings: string[]): Promise<string[]> {
  // The records before the tabs: a record that changed since (a wake that ended meanwhile) may name a tab
  // newer than the list, which is then taken again.
  const listedRooms = listRooms(env).filter(isRecord);
  const list = () => windowsFor(listedRooms, (backend) => backend.list());
  let windows = await list();
  const closed: string[] = [];
  for (const listed of listedRooms) {
    try {
      // The reservation first, then the record: an opener writes the new ids before it lets go.
      if (isOpening(listed.room, env)) continue;
      const rec = readRoom(listed.room, env);
      if (rec === undefined || !isRecord(rec)) continue;
      if (windowOf(rec) !== windowOf(listed)) windows = await list();
      if ((await probeRoom(rec, windows, env)) !== 'not running' || stillStarting(rec, windows, env)) continue;
      if ((await lostClaude(rec, env, windows)) !== undefined) continue;
      const hadTab = windows.some((w) => w.label === roomLabel(rec));
      await closeRoomTabs(rec, windows, env);
      if (hadTab || rec.closedAt === undefined) closed.push(rec.room);
      markNotRunning(rec, env);
    } catch (err) {
      warnings.push(`could not check room ${listed.room}: ${(err as Error).message}`);
    }
  }
  return closed;
}

// `maitre lounge` is its tab's foreground job, so its pid is that pane's foreground group.
async function paneRunning(backend: RoomBackend, pid: number, windows: Windows, env: NodeJS.ProcessEnv): Promise<Tab | undefined> {
  for (const w of windows.filter((x) => x.label === LOUNGE_LABEL)) {
    try {
      for (const pane of (await backend.panes(w.id)) as HerdrHandle[]) if ((await backend.foreground(pane, env)) === pid) return tabOf(backend, pane);
    } catch (e) {
      // Unknown is not the owner: the lounge is asked again after the close.
      if (!(e instanceof BackendError)) throw e;
    }
  }
  return undefined;
}

// Only the tab whose own lounge claimed lounge.json is kept; ports cannot tell it apart, since every lounge starts at 8737.
// False: no tab was known as the owner, and the lounge stopped answering after the close.
async function keepLiveLounge(backend: RoomBackend, running: LoungeInfo, tabs: Tabs, windows: Windows, env: NodeJS.ProcessEnv, result: StartResult): Promise<boolean> {
  const rec = tabs.lounge;
  let owner = rec?.loungePid === running.pid && windows.some((w) => w.id === rec.workspaceId && w.label === LOUNGE_LABEL) ? rec.workspaceId : undefined;
  if (owner === undefined) {
    const found = await paneRunning(backend, running.pid, windows, env);
    if (found !== undefined) {
      tabs.lounge = { ...found, loungePid: running.pid };
      owner = found.workspaceId;
    }
  }
  await closeLabeledTabs(backend, LOUNGE_LABEL, windows, owner);
  if (owner !== undefined) return true;
  delete tabs.lounge;
  // shortcut: a lounge still exiting may answer once more; the next `maitre` starts a new one then.
  if (windows.some((w) => w.label === LOUNGE_LABEL) && (await askLounge(env)) === undefined) return false;
  result.notes.push(SERVICE_NOTE);
  return true;
}

// Asked twice: one slow answer must not replace a lounge that runs.
async function askLounge(env: NodeJS.ProcessEnv): Promise<LoungeInfo | undefined> {
  return (await liveLounge(env)) ?? (await liveLounge(env));
}

async function showLounge(info: LoungeInfo, env: NodeJS.ProcessEnv, result: StartResult, open?: (url: string) => void): Promise<void> {
  try {
    const ticketed = await ticketUrl(info, '/', uiLang(env));
    if (open) open(ticketed);
    else await openWindow('lounge', ticketed, env);
  } catch (err) {
    result.warnings.push(`could not open the lounge window (${(err as Error).message}); open it with: maitre open`);
  }
}

async function openStartedLounge(tabs: Tabs, env: NodeJS.ProcessEnv, result: StartResult, open?: (url: string) => void): Promise<void> {
  const tab = tabs.lounge!;
  const info = await liveLounge(env);
  if (info === undefined || info.port !== Number(new URL(tab.url!).port)) {
    result.warnings.push('the lounge is not answering yet; open it later with: maitre open');
    return;
  }
  tab.loungePid = info.pid;
  await showLounge(info, env, result, open);
}

export interface StartResult {
  created: ('reception' | 'lounge')[];
  url?: string;
  trust?: TrustResult;
  closedRooms: string[];
  notes: string[];
  warnings: string[];
}

interface StartOptions {
  open?: (url: string) => void;
  trustTimeoutMs?: number;
  pollMs?: number;
  loungeWaitMs?: number;
  backend?: RoomBackend;
  ensureLounge?: typeof ensureLounge;
}

// A backend that cannot read opens no tabs for maître itself: the lounge is `maitre serve` (the login service or
// a detached one), its URL from lounge.json, and the reception then takes this terminal (`attach`).
async function startWithoutTabs(env: NodeJS.ProcessEnv, opts: StartOptions, result: StartResult): Promise<void> {
  if ((await askLounge(env)) !== undefined) {
    result.notes.push(SERVICE_NOTE);
    return;
  }
  let info: LoungeInfo;
  try {
    info = await (opts.ensureLounge ?? ensureLounge)(env, { timeoutMs: opts.loungeWaitMs ?? LOUNGE_WAIT_MS, pollMs: opts.pollMs });
  } catch (err) {
    result.warnings.push(`${(err as Error).message}; open it later with: maitre open`);
    return;
  }
  result.created.push('lounge');
  const lang = uiLang(env);
  result.url = `http://127.0.0.1:${info.port}/?key=${info.token}${lang === 'en' ? '' : `&lang=${lang}`}`;
  await showLounge(info, env, result, opts.open);
}

export async function startMaitre(env: NodeJS.ProcessEnv = process.env, opts: StartOptions = {}): Promise<StartResult> {
  const home = maitreHome(env);
  const backend = opts.backend ?? defaultBackend(env);
  const session = backend.instance(env);
  const model = env.MAITRE_RECEPTION_MODEL ? receptionModel(env) : undefined;
  const dir = receptionDir(env);
  const result: StartResult = { created: [], closedRooms: [], notes: [], warnings: [] };
  const tabEnv = { MAITRE_HOME: home, ...backend.sessionVar(env) };

  await backend.ready(env);
  if (!backend.canRead) {
    await startWithoutTabs(env, opts, result);
    result.closedRooms = await sweepRooms(env, result.warnings);
    return result;
  }
  const tabs = readTabs(session, env);
  const windows = await backend.list();
  const save = () => writeJsonAtomic(tabsFile(env), tabs);

  let reception = await liveReception(backend, tabs, windows);
  await closeLabeledTabs(backend, RECEPTION_LABEL, windows, reception?.workspaceId);
  if (reception !== undefined && (tabs.reception?.workspaceId !== reception.workspaceId || tabs.reception.paneId !== reception.paneId)) {
    tabs.reception = reception;
    save();
  }
  if (reception === undefined) {
    rmSync(startedMarker(env), { force: true });
    reception = await openTab(backend, {
      cwd: dir,
      label: RECEPTION_LABEL,
      env: { ...tabEnv, ...(model !== undefined ? { MAITRE_RECEPTION_MODEL: model } : {}) },
      argv: [MAITRE_BIN, 'reception'],
    });
    tabs.reception = reception;
    save();
    result.created.push('reception');
  }

  const running = await askLounge(env);
  const kept = running !== undefined && (await keepLiveLounge(backend, running, tabs, windows, env, result));
  if (kept) {
    save();
  } else {
    await closeLabeledTabs(backend, LOUNGE_LABEL, windows);
    const tab = await openTab(backend, { cwd: home, label: LOUNGE_LABEL, env: tabEnv, argv: [MAITRE_BIN, 'lounge', '--no-open', '--lang', uiLang(env)] });
    tabs.lounge = tab;
    save();
    result.created.push('lounge');
    const url = await waitForUrl(backend, handleOfTab(session, tab), opts.loungeWaitMs ?? LOUNGE_WAIT_MS, opts.pollMs ?? POLL_MS);
    if (url === undefined) {
      result.warnings.push('the lounge did not show its URL yet; see its tab');
    } else {
      tabs.lounge = { ...tab, url };
      result.url = url;
      await openStartedLounge(tabs, env, result, opts.open);
      save();
    }
  }

  if (result.created.includes('reception')) {
    result.trust = await handleTrust(handleOfTab(session, reception), dir, {
      backend,
      timeoutMs: opts.trustTimeoutMs,
      pollMs: opts.pollMs,
      env,
      started: () => existsSync(startedMarker(env)),
    });
    if (result.trust === 'no-agent') {
      // The backend's own command to show its tabs.
      const { attach: show } = await backend.focus(handleOfTab(session, reception), env).catch(() => ({ attach: undefined }));
      const see = show !== undefined ? `; see it with: ${show.join(' ')}` : '';
      throw new Error(`the reception did not start: no Claude appeared in its tab (is \`claude\` on PATH?)${see}`);
    }
    if (result.trust === 'unresolved') result.warnings.push('the reception is still starting — check its tab');
  }
  try {
    await backend.focus(handleOfTab(session, reception));
  } catch {
    // Only cosmetic: herdr opens on another tab.
  }
  result.closedRooms = await sweepRooms(env, result.warnings);
  return result;
}
