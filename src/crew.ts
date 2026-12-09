// The brigade: a room of yours (the chef) opens commis, each its own room in its own worktree, and maître keeps
// the link in code. The room record is the ledger: `parent` is written by a spawn or an adopt and by nothing
// else, so no session has to remember who its chef is. A commis reports with `maitre crew report`; it cools for
// crew.coolMinutes and the janitor archives it (never with work pending). Depth is one: a commis cannot spawn.
import { loadConfig } from './config.js';
import { roomActivity, type RoomActivity } from './activity.js';
import { confirmOpts, deliverToRoom, listRoomRows, openRoom, type OpenedRoom } from './room-open.js';
import { roomSlug } from './paths.js';
import { listRooms, patchRoom, readRoom, type RoomRecord } from './rooms.js';
import { wakeRoom } from './wake.js';
import { box, clip, glyphs, painter, padEnd, visibleLength, type Paint, type Tone } from './theme.js';

const MINUTE = 60_000;
export const DEFAULT_COOL_MIN = 10;
export const DEFAULT_GHOST_MIN = 10;
const MAX_REPORT = 2_000;

export interface CrewCfg {
  coolMs: number;
  ghostMs: number;
}

// config.json: { "crew": { "coolMinutes": 10, "ghostMinutes": 10 } }. A bad value falls back, as settings() does.
export function crewConfig(env: NodeJS.ProcessEnv = process.env): CrewCfg {
  const raw = loadConfig(env).crew;
  const section = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const minutes = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
  return { coolMs: minutes(section.coolMinutes, DEFAULT_COOL_MIN) * MINUTE, ghostMs: minutes(section.ghostMinutes, DEFAULT_GHOST_MIN) * MINUTE };
}

export type CrewState = 'cooking' | 'blocked' | 'cooling' | 'plated' | 'idle' | 'starting' | 'ghost' | 'orphan' | 'archived';

export interface CrewNode {
  room: string;
  role: 'chef' | 'commis';
  state: CrewState;
  detail: string;
  model: string;
  ageMs: number;
  // Commis only: when the janitor may archive it (its report plus the cooling time).
  archiveAt?: number;
  heartbeatAgoMs?: number;
}

export interface CrewChef extends CrewNode {
  children: CrewNode[];
}

export interface CrewTree {
  chefs: CrewChef[];
  orphans: CrewNode[];
}

const isOpen = (r: RoomRecord): boolean => r.closedBy === undefined;

// A commis that is open and has not reported keeps its chef from closing; so does one still cooling.
export function openChildren(chef: string, env: NodeJS.ProcessEnv = process.env): RoomRecord[] {
  return listRooms(env).filter((r) => r.parent === chef && isOpen(r));
}

interface Seen {
  rec: RoomRecord;
  act: RoomActivity;
  running: boolean;
}

// What a room looks like to the brigade, from its record, its activity and whether its tab runs.
export function classify(s: Seen, o: { now: number; cfg: CrewCfg; parentOpen: boolean }): Pick<CrewNode, 'state' | 'detail' | 'archiveAt'> {
  const { rec, act, running } = s;
  const { now, cfg } = o;
  if (!isOpen(rec)) return { state: 'archived', detail: 'archived' };
  if (rec.parent !== undefined && !o.parentOpen) return { state: 'orphan', detail: `its chef ${rec.parent} is gone` };
  if (rec.report !== undefined) {
    const archiveAt = rec.report.at + cfg.coolMs;
    return now < archiveAt ? { state: 'cooling', detail: 'cooling', archiveAt } : { state: 'plated', detail: 'reported, kept open (work pending)', archiveAt };
  }
  if (!running) return { state: 'ghost', detail: 'its Claude is not running' };
  if (act.state === 'blocked') return { state: 'blocked', detail: 'needs you' };
  if (act.state === 'work' || act.state === 'smoke') {
    if (act.lastEventAt !== undefined && now - act.lastEventAt > cfg.ghostMs) return { state: 'ghost', detail: `no sign of life for ${minutes(now - act.lastEventAt)}` };
    return { state: 'cooking', detail: act.state === 'smoke' ? 'waiting on something outside' : 'working' };
  }
  if (act.state === 'none' || act.state === 'coffee') return { state: 'starting', detail: 'starting' };
  return { state: 'idle', detail: 'idle' };
}

export function minutes(ms: number): string {
  const m = Math.max(0, Math.round(ms / MINUTE));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

export async function crewTree(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): Promise<CrewTree> {
  const cfg = crewConfig(env);
  const rows = await listRoomRows(env, { queue: false });
  const runs = new Map(rows.map((r) => [r.room, r.herdr !== 'not running' && r.herdr !== 'queued' && r.herdr !== 'failed'] as const));
  const recs = listRooms(env).filter((r) => typeof r.room === 'string');
  const open = new Map(recs.filter(isOpen).map((r) => [r.room, r] as const));
  const node = (rec: RoomRecord, role: CrewNode['role'], parentOpen: boolean): CrewNode => {
    const act = roomActivity(rec.room, env);
    const c = classify({ rec, act, running: runs.get(rec.room) ?? false }, { now, cfg, parentOpen });
    return {
      room: rec.room,
      role,
      model: typeof rec.model === 'string' ? rec.model : '-',
      ageMs: Math.max(0, now - (typeof rec.createdAt === 'number' ? rec.createdAt : now)),
      ...c,
      ...(act.lastEventAt !== undefined ? { heartbeatAgoMs: Math.max(0, now - act.lastEventAt) } : {}),
    };
  };
  const chefs: CrewChef[] = [];
  const orphans: CrewNode[] = [];
  for (const rec of open.values()) {
    if (rec.parent !== undefined) {
      if (!open.has(rec.parent)) orphans.push(node(rec, 'commis', false));
      continue;
    }
    const kids = [...open.values()].filter((r) => r.parent === rec.room).map((r) => node(r, 'commis', true));
    chefs.push({ ...node(rec, 'chef', true), children: kids });
  }
  return { chefs, orphans };
}

export const needsYou = (n: CrewNode): boolean => n.state === 'blocked';

// ---- commands -------------------------------------------------------------------------------------------

export function crewBrief(chef: string, room: string, task: string): string {
  return [
    `# Brief from your chef, room ${chef}`,
    '',
    `You are ${room}, a commis of room ${chef}. Do only the task below, in this worktree.`,
    '- When you need a decision from the user, run `maitre status blocked "<question>" --option "<a>" --option "<b>"`.',
    `- When you are done, run \`maitre crew report "<what you did, what is left>"\` once. That is how ${chef} hears from you; do not open other rooms.`,
    '',
    '## Task',
    task,
  ].join('\n');
}

export async function crewSpawn(
  opts: { chef: string; name: string; model: string; brief: string; taskType?: string },
  env: NodeJS.ProcessEnv = process.env,
  timing: { trustTimeoutMs?: number; pollMs?: number } = {},
): Promise<OpenedRoom> {
  const chefSlug = roomSlug(opts.chef);
  const chef = readRoom(chefSlug, env);
  if (chef === undefined || !isOpen(chef)) throw new Error(`no open room named ${chefSlug} to be the chef`);
  if (chef.parent !== undefined) throw new Error(`${chefSlug} is itself a commis of ${chef.parent}; only a room you opened can have a crew`);
  const room = roomSlug(`${chefSlug}-${opts.name}`);
  return openRoom(
    { name: room, ...(chef.project !== undefined ? { project: chef.project } : {}), model: opts.model, taskType: opts.taskType ?? chef.taskType ?? 'change', brief: crewBrief(chefSlug, room, opts.brief), via: 'hand', parent: chefSlug },
    env,
    timing,
  );
}

export type ReportResult = { room: string; parent: string; told: 'delivered' | 'unsent' | 'unconfirmed' | 'failed'; note?: string };

export async function crewReport(room: string, text: string, env: NodeJS.ProcessEnv = process.env): Promise<ReportResult> {
  const slug = roomSlug(room);
  const rec = readRoom(slug, env);
  if (rec === undefined || !isOpen(rec)) throw new Error(`no open room named ${slug}`);
  if (rec.parent === undefined) throw new Error(`${slug} has no chef: only a room opened with maitre crew spawn can report`);
  const body = [...text].slice(0, MAX_REPORT).join('');
  const parent = rec.parent;
  patchRoom(rec, (r) => ({ ...r, report: { at: Date.now(), text: body } }), env);
  try {
    const sent = await deliverToRoom(parent, `[crew] ${slug} reported: ${body}`, env, confirmOpts(env));
    return { room: slug, parent, told: sent.result === 'delivered' ? 'delivered' : sent.result === 'unsent' ? 'unsent' : 'unconfirmed' };
  } catch (err) {
    // The report is on the ledger either way: the chef sees it in `maitre crew` even if its input box was busy.
    return { room: slug, parent, told: 'failed', note: (err as Error).message };
  }
}

export interface Finding {
  room: string;
  kind: 'ok' | 'ghost' | 'orphan';
  detail: string;
  fix?: string;
}

export function diagnose(tree: CrewTree): { chef: string; findings: Finding[] }[] {
  const of = (n: CrewNode): Finding => {
    if (n.state === 'ghost') return { room: n.room, kind: 'ghost', detail: `ghost: ${n.detail}`, fix: `maitre crew relink ${n.room}` };
    if (n.state === 'orphan') return { room: n.room, kind: 'orphan', detail: `orphan: ${n.detail}`, fix: `maitre crew adopt ${n.room} --into <chef>` };
    return { room: n.room, kind: 'ok', detail: n.heartbeatAgoMs !== undefined ? `linked, heartbeat ${minutes(n.heartbeatAgoMs)} ago` : 'linked' };
  };
  const groups = tree.chefs.filter((c) => c.children.length > 0).map((c) => ({ chef: c.room, findings: c.children.map(of) }));
  if (tree.orphans.length > 0) groups.push({ chef: '(no chef)', findings: tree.orphans.map(of) });
  return groups;
}

// A ghost is brought back by waking its session; one whose Claude still runs is already linked.
export async function crewRelink(room: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const slug = roomSlug(room);
  const rec = readRoom(slug, env);
  if (rec === undefined || !isOpen(rec)) throw new Error(`no open room named ${slug}`);
  if (rec.parent === undefined) throw new Error(`${slug} is not a commis`);
  return (await wakeRoom(slug, env)).lines;
}

export function crewAdopt(room: string, chef: string, env: NodeJS.ProcessEnv = process.env): string {
  const slug = roomSlug(room);
  const chefSlug = roomSlug(chef);
  const rec = readRoom(slug, env);
  if (rec === undefined || !isOpen(rec)) throw new Error(`no open room named ${slug}`);
  const to = readRoom(chefSlug, env);
  if (to === undefined || !isOpen(to)) throw new Error(`no open room named ${chefSlug}`);
  if (to.parent !== undefined) throw new Error(`${chefSlug} is itself a commis`);
  if (slug === chefSlug) throw new Error('a room cannot be its own chef');
  if (listRooms(env).some((r) => r.parent === slug && isOpen(r))) throw new Error(`${slug} has a crew of its own; it cannot become a commis`);
  patchRoom(rec, (r) => ({ ...r, parent: chefSlug }), env);
  return `${slug} now belongs to ${chefSlug}`;
}

// ---- rendering ------------------------------------------------------------------------------------------

const TONE: Record<CrewState, Tone> = { cooking: 'green', blocked: 'red', cooling: 'grey', plated: 'neon', idle: 'blue', starting: 'gold', ghost: 'gold', orphan: 'red', archived: 'grey' };

function mark(state: CrewState, p: Paint): string {
  const g = glyphs(p.look);
  const ch = { cooking: g.work, blocked: g.blocked, cooling: g.nap, plated: g.plated, idle: g.taste, starting: g.taste, ghost: g.ghost, orphan: g.fail, archived: g.nap }[state];
  return p.tone(TONE[state], ch);
}

export interface RenderOpts {
  width?: number;
  now?: number;
  selected?: string;
  folded?: ReadonlySet<string>;
  paint?: Paint;
}

// The visible rows in order, so a watcher can move a selection over them.
export function crewRows(tree: CrewTree, folded: ReadonlySet<string> = new Set()): { room: string; node: CrewNode; depth: 0 | 1; last: boolean }[] {
  const rows: { room: string; node: CrewNode; depth: 0 | 1; last: boolean }[] = [];
  for (const c of tree.chefs) {
    rows.push({ room: c.room, node: c, depth: 0, last: false });
    if (!folded.has(c.room)) c.children.forEach((k, i) => rows.push({ room: k.room, node: k, depth: 1, last: i === c.children.length - 1 }));
  }
  for (const o of tree.orphans) rows.push({ room: o.room, node: o, depth: 1, last: false });
  return rows;
}

export function renderCrew(tree: CrewTree, o: RenderOpts = {}): string[] {
  const p = o.paint ?? painter();
  const g = glyphs(p.look);
  const width = Math.max(60, Math.min(o.width ?? 80, 120));
  const folded = o.folded ?? new Set<string>();
  const all = [...tree.chefs, ...tree.orphans];
  const commis = tree.chefs.reduce((n, c) => n + c.children.length, 0) + tree.orphans.length;
  const need = all.reduce((n, c) => n + (needsYou(c) ? 1 : 0) + ('children' in c ? (c as CrewChef).children.filter(needsYou).length : 0), 0);
  const dot = p.look.unicode ? '·' : '-';
  const rowsNow = crewRows(tree, folded);
  const prefixOf = (r: (typeof rowsNow)[number]): string => (r.depth === 0 ? `${folded.has(r.room) ? g.closed : g.open} ` : `  ${p.tone('gold', r.last ? g.last : g.branch)}`);
  const leftOf = (r: (typeof rowsNow)[number]): string => `${prefixOf(r)}${mark(r.node.role === 'chef' && (r.node as CrewChef).children.some(needsYou) ? 'blocked' : r.node.state, p)} ${r.depth === 0 ? p.bold(r.room) : r.room}`;
  const leftW = Math.min(36, Math.max(visibleLength('  room / commis'), ...rowsNow.map((r) => visibleLength(leftOf(r)))) + 2);
  const lines: string[] = [p.dim(`${padEnd('  room / commis', leftW)}${padEnd('state', 28)}${padEnd('model', 8)}age`)];
  const line = (r: (typeof rowsNow)[number]): string => {
    const n = r.node;
    let state = n.detail;
    if (n.role === 'chef') {
      const kids = (n as CrewChef).children;
      const hot = kids.filter(needsYou).length;
      state = `${kids.length} crew${hot > 0 ? ` ${dot} ${hot} needs you` : ''}`;
      if (hot > 0 || needsYou(n)) state = p.tone('red', state);
    } else if (n.state === 'cooling' && n.archiveAt !== undefined) state = `cooling, archives in ${minutes(Math.max(0, n.archiveAt - (o.now ?? Date.now())))}`;
    else if (n.state === 'blocked' || n.state === 'ghost' || n.state === 'orphan') state = p.tone(TONE[n.state], state);
    const full = `${padEnd(clip(leftOf(r), leftW - 2, p.look), leftW)}${padEnd(clip(state, 26, p.look), 28)}${padEnd(p.dim(n.model), 8)}${minutes(n.ageMs)}`;
    return r.room === o.selected ? p.select(padEnd(clip(full, width - 4, p.look), width - 4)) : full;
  };
  for (const r of rowsNow) lines.push(line(r));
  if (tree.chefs.length === 0 && tree.orphans.length === 0) lines.push(p.dim('  no rooms yet: open one with maitre room open …'));
  lines.push('---');
  lines.push(p.dim(p.look.unicode ? '↑↓ move  ←→ fold  ' : 'up/down move  left/right fold  ') + p.bold('a') + p.dim(' archive  ') + p.bold('r') + p.dim(' relink  ') + p.bold('q') + p.dim(' quit'));
  const title = `maitre crew  ${dot}  ${tree.chefs.length} chef${tree.chefs.length === 1 ? '' : 's'}  ${dot}  ${commis} commis${need > 0 ? `  ${dot}  ${need} needs you` : ''}`;
  return box(title, lines, width, p);
}

export function renderDoctor(tree: CrewTree, paint: Paint = painter()): { lines: string[]; healthy: boolean } {
  const g = glyphs(paint.look);
  const groups = diagnose(tree);
  const lines: string[] = [];
  let ok = 0;
  let ghosts = 0;
  let orphans = 0;
  for (const grp of groups) {
    lines.push(paint.bold(grp.chef) + (grp.chef === '(no chef)' ? '' : paint.dim('  (chef)')));
    grp.findings.forEach((f, i) => {
      const last = i === grp.findings.length - 1;
      const tone: Tone = f.kind === 'ok' ? 'green' : f.kind === 'ghost' ? 'gold' : 'red';
      const sym = f.kind === 'ok' ? g.ok : f.kind === 'ghost' ? g.ghost : g.fail;
      lines.push(`${paint.tone('gold', last ? g.last : g.branch)} ${paint.tone(tone, sym)} ${f.room}  ${paint.dim(f.detail)}`);
      if (f.fix !== undefined) lines.push(`     ${paint.dim('fix: ')}${paint.tone('neon', f.fix)}`);
      if (f.kind === 'ok') ok++;
      else if (f.kind === 'ghost') ghosts++;
      else orphans++;
    });
  }
  if (groups.length === 0) lines.push(paint.dim('no crew: nothing to check'));
  lines.push('');
  const dot = paint.look.unicode ? '·' : '-';
  lines.push(`${ok} healthy ${dot} ${ghosts} ghost ${dot} ${orphans} orphan`);
  return { lines, healthy: ghosts === 0 && orphans === 0 };
}

// One line for Claude Code's status line, from disk only (it runs on every redraw): the room, its crew and who needs you.
export function crewStatusLine(room: string, env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), paint: Paint = painter()): string {
  const g = glyphs(paint.look);
  const slug = roomSlug(room);
  const cfg = crewConfig(env);
  const kids = listRooms(env).filter((r) => r.parent === slug && isOpen(r));
  const states = kids.map((rec) => classify({ rec, act: roomActivity(rec.room, env), running: true }, { now, cfg, parentOpen: true }).state);
  const blocked = states.filter((s) => s === 'blocked').length;
  const marks = states.map((s) => mark(s, paint)).join('');
  const parts = [paint.tone('neon', paint.bold('maître')), paint.tone('gold', `${g.closed} ${slug}`)];
  if (kids.length > 0) parts.push(marks, paint.tone('cream', `${kids.length} crew`));
  if (blocked > 0) parts.push(paint.tone('red', paint.bold(`${g.blocked} ${blocked} needs you`)));
  return parts.join(' ');
}
