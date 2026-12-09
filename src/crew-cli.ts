import { readFileSync } from 'node:fs';
import { closeRoom } from './janitor.js';
import { crewAdopt, crewRelink, crewReport, crewSpawn, crewStatusLine, crewTree, crewRows, renderCrew, renderDoctor, type CrewTree } from './crew.js';
import { describeOpen } from './room-open.js';
import { reserve } from './queue.js';
import { lookOf, painter } from './theme.js';

export type CrewArgs =
  | { sub: 'tree' }
  | { sub: 'watch' }
  | { sub: 'doctor' }
  | { sub: 'statusline' }
  | { sub: 'spawn'; name: string; model: string; brief?: string; briefFile?: string; chef?: string; taskType?: string }
  | { sub: 'report'; text: string }
  | { sub: 'relink'; room: string }
  | { sub: 'adopt'; room: string; chef: string };

export const CREW_USAGE = [
  'usage: maitre crew [--watch]                       the brigade, as a tree',
  '       maitre crew spawn <name> --model <m> (--brief "<text>" | --brief-file <path>) [--task <type>] [--chef <room>]',
  '       maitre crew report "<text>"                 a commis tells its chef it is done',
  '       maitre crew doctor                          ghosts and orphans, with the fix',
  '       maitre crew relink <room> | adopt <room> --into <chef>',
].join('\n');

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SPAWN_FLAGS: Record<string, 'model' | 'brief' | 'briefFile' | 'taskType' | 'chef'> = { '--model': 'model', '--brief': 'brief', '--brief-file': 'briefFile', '--task': 'taskType', '--chef': 'chef' };

export function parseCrew(argv: string[]): CrewArgs | { error: string } {
  const [sub, ...rest] = argv;
  const bad = { error: CREW_USAGE };
  if (sub === undefined) return { sub: 'tree' };
  if (sub === '--watch' || sub === 'watch') return rest.length === 0 ? { sub: 'watch' } : bad;
  if (sub === 'doctor' || sub === 'statusline') return rest.length === 0 ? { sub } : bad;
  if (sub === 'report') return rest.length === 1 && rest[0]!.trim() !== '' ? { sub, text: rest[0]! } : bad;
  if (sub === 'relink') return rest.length === 1 && NAME.test(rest[0]!) ? { sub, room: rest[0]! } : bad;
  if (sub === 'adopt') return rest.length === 3 && NAME.test(rest[0]!) && rest[1] === '--into' && NAME.test(rest[2]!) ? { sub, room: rest[0]!, chef: rest[2]! } : bad;
  if (sub === 'spawn') {
    const [name, ...flags] = rest;
    if (name === undefined || !NAME.test(name) || flags.length % 2 !== 0) return bad;
    const got: Partial<Record<'model' | 'brief' | 'briefFile' | 'taskType' | 'chef', string>> = {};
    for (let i = 0; i < flags.length; i += 2) {
      const key = Object.hasOwn(SPAWN_FLAGS, flags[i]!) ? SPAWN_FLAGS[flags[i]!] : undefined;
      if (key === undefined || got[key] !== undefined) return bad;
      got[key] = flags[i + 1]!;
    }
    if (got.model === undefined || (got.brief === undefined) === (got.briefFile === undefined)) return bad;
    return { sub, name, model: got.model, ...(got.brief !== undefined ? { brief: got.brief } : { briefFile: got.briefFile! }), ...(got.chef !== undefined ? { chef: got.chef } : {}), ...(got.taskType !== undefined ? { taskType: got.taskType } : {}) };
  }
  return bad;
}

const out = (lines: string[]) => process.stdout.write(lines.join('\n') + '\n');

export async function runCrew(args: CrewArgs, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const paint = painter(lookOf(env));
  const width = process.stdout.columns ?? 80;
  switch (args.sub) {
    case 'tree':
      out(renderCrew(await crewTree(env), { width, paint }));
      return 0;
    case 'doctor': {
      const { lines, healthy } = renderDoctor(await crewTree(env), paint);
      out(lines);
      return healthy ? 0 : 1;
    }
    case 'statusline': {
      // Claude Code runs this through a pipe and shows its colours: force them.
      const room = env.MAITRE_ROOM;
      if (room === undefined || room === '') return 0;
      try {
        process.stdout.write(crewStatusLine(room, env, Date.now(), painter(lookOf({ ...env, FORCE_COLOR: '1' }, true))) + '\n');
      } catch {
        // A status line never fails a session.
      }
      return 0;
    }
    case 'spawn': {
      const chef = args.chef ?? env.MAITRE_ROOM;
      if (chef === undefined || chef === '') throw new Error('not inside a maître room: run it from your room, or pass --chef <room>');
      const brief = args.brief ?? readFileSync(args.briefFile!, 'utf8');
      const release = await reserve(`${chef}-${args.name}`);
      try {
        const rec = await crewSpawn({ chef, name: args.name, model: args.model, brief, ...(args.taskType !== undefined ? { taskType: args.taskType } : {}) }, env);
        for (const w of rec.warnings) console.error(`maitre: warning: ${w}`);
        console.log(`${describeOpen(rec)} (commis of ${rec.parent})`);
      } finally {
        release();
      }
      return 0;
    }
    case 'report': {
      const room = env.MAITRE_ROOM;
      if (room === undefined || room === '') throw new Error('not inside a maître room (MAITRE_ROOM is not set)');
      const r = await crewReport(room, args.text, env);
      console.log(r.told === 'delivered' ? `reported to ${r.parent}` : `reported on the ledger; ${r.parent} was not told (${r.told}${r.note !== undefined ? `: ${r.note}` : ''}) and will see it in maitre crew`);
      return 0;
    }
    case 'relink':
      for (const l of await crewRelink(args.room, env)) console.log(l);
      return 0;
    case 'adopt':
      console.log(crewAdopt(args.room, args.chef, env));
      return 0;
    case 'watch':
      return watch(env);
  }
}

// A live tree: refreshed every 2 s, with the selection moved by the keys the footer names.
async function watch(env: NodeJS.ProcessEnv): Promise<number> {
  const stdin = process.stdin;
  if (!stdin.isTTY || !process.stdout.isTTY) {
    out(renderCrew(await crewTree(env), { width: 80, paint: painter(lookOf(env)) }));
    return 0;
  }
  const paint = painter(lookOf(env));
  const folded = new Set<string>();
  let tree: CrewTree = { chefs: [], orphans: [] };
  let selected: string | undefined;
  let note = '';
  let busy = false;
  const rows = () => crewRows(tree, folded);
  const draw = () => {
    if (selected === undefined || !rows().some((r) => r.room === selected)) selected = rows()[0]?.room;
    const lines = renderCrew(tree, { width: process.stdout.columns ?? 80, paint, folded, ...(selected !== undefined ? { selected } : {}) });
    process.stdout.write(`\x1b[H\x1b[2J${lines.join('\n')}\n${note === '' ? '' : `\n${note}\n`}`);
  };
  const refresh = async () => {
    if (busy) return;
    busy = true;
    try {
      tree = await crewTree(env);
    } catch (err) {
      note = `could not read the rooms: ${(err as Error).message}`;
    } finally {
      busy = false;
    }
    draw();
  };
  process.stdout.write('\x1b[?1049h\x1b[?25l');
  stdin.setRawMode(true);
  stdin.resume();
  await refresh();
  const timer = setInterval(() => void refresh(), 2000);
  process.stdout.on('resize', draw);
  return new Promise<number>((done) => {
    const leave = () => {
      clearInterval(timer);
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onKey);
      process.stdout.write('\x1b[?25h\x1b[?1049l');
      done(0);
    };
    const move = (d: number) => {
      const r = rows();
      const i = r.findIndex((x) => x.room === selected);
      selected = r[Math.min(r.length - 1, Math.max(0, i + d))]?.room;
    };
    const act = async (what: 'a' | 'r') => {
      const row = rows().find((r) => r.room === selected);
      if (row === undefined) return;
      try {
        if (what === 'a') {
          const rec = await closeRoom(row.room, env);
          note = `archived ${rec.room}`;
        } else {
          if (row.node.role !== 'commis') throw new Error(`${row.room} is a chef: only a commis can be relinked`);
          note = (await crewRelink(row.room, env)).join('\n');
        }
      } catch (err) {
        note = (err as Error).message;
      }
      await refresh();
    };
    const onKey = (buf: Buffer) => {
      const k = buf.toString();
      if (k === 'q' || k === '\x03') return leave();
      if (k === '\x1b[A' || k === 'k') move(-1);
      else if (k === '\x1b[B' || k === 'j') move(1);
      else if (k === '\x1b[D' && selected !== undefined) folded.add(rows().find((r) => r.room === selected && r.depth === 1) === undefined ? selected : (tree.chefs.find((c) => c.children.some((x) => x.room === selected))?.room ?? selected));
      else if (k === '\x1b[C' && selected !== undefined) folded.delete(selected);
      else if (k === 'a' || k === 'r') return void act(k);
      note = '';
      draw();
    };
    stdin.on('data', onKey);
  });
}
