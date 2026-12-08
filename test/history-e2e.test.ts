import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mode } from './win32.js';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { historyFile, readHistory, saltFile, sessionHash } from '../src/history.js';
import { writeIndex } from '../src/projects.js';
import { herdrSandbox, type HerdrSandbox } from './herdr-sandbox.js';
import { assistant, at, user, writeTranscript } from './transcript-fixtures.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAITRE = join(ROOT, 'bin', 'maitre');
const FAKE_CLAUDE = join(ROOT, 'test', 'fixtures', 'fake-claude-router.mjs');
const FAKE_GH = join(ROOT, 'test', 'fixtures', 'fake-gh.mjs');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const suffix = randomBytes(3).toString('hex');
const ID = { A: `sess-a-${suffix}`, A2: `sess-a2-${suffix}`, A3: `sess-a3-${suffix}`, B: `sess-b-${suffix}`, C: `sess-c-${suffix}`, D: `sess-d-${suffix}`, E: `sess-e-${suffix}`, F: `sess-f-${suffix}` };
const ROOM = `e-${suffix}`;
const UUID_A = `5e55a0a0-${suffix}-4a00-8000-00000000000a`;
const SHOP = 'https://github.com/o/shop/pull';
const VANISHED = 'https://github.com/o/vanished/pull/98';
const OPUS = 'claude-opus-4-5';
const SONNET = 'claude-sonnet-4-5';
const HAIKU = 'claude-haiku-4-5';

// Taken before the sandbox: homedir() follows HOME, which the sandbox repoints.
const REALHOME = userInfo().homedir;

let sb: HerdrSandbox;
let ghData: string;
let claudeLog: string;
let ghLog: string;
let projects: string;
let configBefore: string[];
let hashesBefore: Record<string, string | null>;
let now: number;

const envelope = (taskType: string): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ taskType }) });
const pr = (number: number, state: string, headRefName: string) => ({ state, headRefName, number });
const gh = (data: object): void => writeFileSync(ghData, JSON.stringify(data));
const logged = (p: string): string[][] => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as { argv: string[] }).argv) : []);
const maitre = (args: string[], input = '') => spawnSync(process.execPath, [MAITRE, ...args], { env: sb.env, input, encoding: 'utf8' });
const claudeEnvs = (): Record<string, string>[] => readFileSync(claudeLog, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { env: Record<string, string> }).env);
const historyText = (): string => readFileSync(historyFile(sb.env), 'utf8');

function setEnv(vars: Record<string, string>): void {
  Object.assign(process.env, vars);
  Object.assign(sb.env, vars);
}

interface Sess {
  id: string;
  mark: string;
  entrypoint: string;
  cwd: string;
  branch?: string;
  models: string[];
  last: number;
  prUrl?: string;
  textUrls?: string[];
  uuid?: string;
}

function transcript(s: Sess): void {
  const lines: object[] = [{ type: 'attachment', isSidechain: false, entrypoint: s.entrypoint, cwd: s.cwd, ...(s.branch !== undefined ? { gitBranch: s.branch } : {}), ...at(s.last - 2 * HOUR) }];
  lines.push(user(`${s.mark} an invented request about widgets`, { ...at(s.last - 2 * HOUR), ...(s.uuid !== undefined ? { uuid: s.uuid } : {}) }));
  for (const m of s.models) lines.push(assistant(m, at(s.last - HOUR)));
  if (s.prUrl !== undefined) lines.push({ type: 'system', prUrl: s.prUrl, ...at(s.last - HOUR) });
  for (const url of s.textUrls ?? []) lines.push(assistant(s.models[0] ?? SONNET, { message: { role: 'assistant', model: s.models[0] ?? SONNET, content: [{ type: 'text', text: `see ${url}` }] } }));
  lines.push(user(`${s.mark} a second invented thought`, at(s.last)));
  writeTranscript(projects, '-invented', s.id, lines, s.last);
}

const sessA = (): Sess => ({ id: ID.A, mark: 'MARK-A', entrypoint: 'claude-desktop', cwd: '/code/shop/.claude/worktrees/a', branch: 'feat/a', models: [OPUS, OPUS, OPUS], last: now - 2 * DAY, prUrl: `${SHOP}/11`, uuid: UUID_A });

// A2 and A3 are resumed copies of A: a new file holding A's lines, first prompt uuid included.
function sessions(): Sess[] {
  return [
    sessA(),
    { ...sessA(), id: ID.A2, last: now - 1.5 * DAY },
    { id: ID.B, mark: 'MARK-B', entrypoint: 'cli', cwd: '/code/shop--worktrees/b', branch: 'fix/b', models: [SONNET, SONNET], last: now - 3 * DAY, textUrls: [`${SHOP}/12`, `${SHOP}/13`, `${SHOP}/99`, VANISHED] },
    { id: ID.C, mark: 'MARK-C', entrypoint: 'cli', cwd: '/notes', models: [SONNET], last: now - 4 * DAY },
    { id: ID.D, mark: 'MARK-D', entrypoint: 'sdk-cli', cwd: '/code/shop', branch: 'feat/d', models: [HAIKU], last: now - 2 * DAY },
    { id: ID.E, mark: 'MARK-E', entrypoint: 'cli', cwd: join(sb.home, 'worktrees', 'shop', ROOM), branch: `maitre/${ROOM}`, models: [SONNET], last: now - 2 * DAY },
    { id: ID.F, mark: 'MARK-F', entrypoint: 'cli', cwd: '/code/shop', branch: 'feat/f', models: [SONNET], last: now - HOUR },
  ];
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    const st = statSync(p);
    return [`${p} ${st.size} ${st.mtimeMs}`, ...(e.isDirectory() ? walk(p) : [])];
  });
}

const sha = (p: string): string | null => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : null);
const hashes = (): Record<string, string | null> => ({ routing: sha(join(ROOT, 'config', 'routing.json')), config: sha(join(sb.home, 'config.json')) });
const leaks = (): string[] =>
  [join('worktrees', 'shop', ROOM), join('state', 'rooms', ROOM), join('scratch', ROOM)].map((p) => join(REALHOME, '.maitre', p)).filter((p) => existsSync(p));

before(() => {
  now = Date.now();
  sb = herdrSandbox();
  for (const [name, script] of [['claude', FAKE_CLAUDE], ['gh', FAKE_GH]]) {
    writeFileSync(join(sb.bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(join(sb.bin, name), 0o755);
  }
  const userHome = join(sb.dir, 'user');
  mkdirSync(userHome);
  ghData = join(sb.dir, 'gh.json');
  claudeLog = join(sb.dir, 'claude.log');
  ghLog = join(sb.dir, 'gh.log');
  const replies = join(sb.dir, 'replies.json');
  writeFileSync(replies, JSON.stringify([['MARK-A', envelope('build')], ['MARK-B', envelope('change')], ['MARK-C', envelope('explore')], ['MARK-F', envelope('decide')]]));
  setEnv({
    HOME: userHome,
    CLAUDE_CONFIG_DIR: join(sb.dir, 'claude'),
    XDG_CONFIG_HOME: join(userHome, '.config'),
    XDG_DATA_HOME: join(userHome, '.local', 'share'),
    XDG_STATE_HOME: join(userHome, '.local', 'state'),
    DISABLE_AUTOUPDATER: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    FAKE_CLAUDE_LOG: claudeLog,
    FAKE_CLAUDE_REPLIES: replies,
    FAKE_GH_LOG: ghLog,
    FAKE_GH_DATA: ghData,
  });
  gh({
    view: { [`${SHOP}/11`]: pr(11, 'OPEN', 'feat/a'), [`${SHOP}/12`]: pr(12, 'MERGED', 'fix/b'), [`${SHOP}/13`]: pr(13, 'OPEN', 'other') },
    gone: [`${SHOP}/99`],
    goneRepo: [VANISHED],
  });
  writeIndex([{ name: 'shop', path: '/code/shop', base: 'main', branchPrefix: 'maitre/' }], sb.env);
  projects = join(sb.env.CLAUDE_CONFIG_DIR!, 'projects');
  for (const s of sessions()) transcript(s);
  configBefore = walk(sb.env.CLAUDE_CONFIG_DIR!);
  hashesBefore = hashes();
  assert.deepEqual(leaks(), []);
});

after(() => sb.restore());

test('1. the sandbox: fakes first on PATH, every home under the sandbox', () => {
  for (const n of ['claude', 'gh']) {
    const p = spawnSync('sh', ['-c', `command -v ${n}`], { env: sb.env, encoding: 'utf8' }).stdout.trim();
    assert.ok(p.startsWith(sb.bin), p);
  }
  for (const e of [sb.env, process.env]) {
    for (const k of ['HOME', 'CLAUDE_CONFIG_DIR', 'MAITRE_HOME']) assert.ok(e[k]!.startsWith(sb.dir), `${k}=${e[k]}`);
    assert.equal(e.DISABLE_AUTOUPDATER, '1');
  }
  assert.notEqual(REALHOME, process.env.HOME);
});

test('2. --dry-run counts and writes nothing', () => {
  const r = maitre(['history', 'import', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('found 7 transcripts changed in the last 90 days; 4 skipped (1 not interactive, 1 maitre room, 1 in progress, 1 resumed)'), r.stdout);
  assert.ok(r.stdout.includes('3 sessions to classify (one Haiku call each), 0 already imported'), r.stdout);
  assert.equal(existsSync(historyFile(sb.env)), false);
  assert.equal(existsSync(saltFile(sb.env)), false);
  assert.deepEqual([logged(claudeLog), logged(ghLog)], [[], []]);
});

test('3. no answer imports nothing', () => {
  const r = maitre(['history', 'import'], '');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('nothing imported'), r.stdout);
  assert.equal(existsSync(historyFile(sb.env)), false);
  assert.equal(existsSync(saltFile(sb.env)), false);
  assert.deepEqual([logged(claudeLog), logged(ghLog)], [[], []]);
});

test('4. yes imports A (once, from its newest copy), B and C', () => {
  const r = maitre(['history', 'import'], 'y\n');
  assert.equal(r.status, 0, `${r.stderr}${r.stdout}`);
  const calls = logged(claudeLog);
  assert.equal(calls.length, 3);
  for (const argv of calls) assert.ok(argv.includes('--no-session-persistence'), argv.join(' '));
  for (const env of claudeEnvs()) assert.ok(env.CLAUDE_CONFIG_DIR!.startsWith(sb.dir), env.CLAUDE_CONFIG_DIR);
  const ghCalls = logged(ghLog);
  assert.equal(ghCalls.length, 5);
  assert.ok(ghCalls.length <= 10 * 3);
  for (const argv of ghCalls) assert.match(argv[2]!, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/);

  assert.equal(statSync(historyFile(sb.env)).mode & 0o777, mode(0o600));
  assert.equal(historyText().trim().split('\n').length, 3);
  const salt = readFileSync(saltFile(sb.env), 'utf8');
  const by = new Map(readHistory(sb.env).sessions.map((h) => [h.session, h]));
  const pick = (id: string) => by.get(sessionHash(salt, id))!;
  const shape = (h: ReturnType<typeof pick>) => [h.kind, h.project, h.taskType, h.model, h.pr];
  assert.deepEqual(shape(pick(UUID_A)), ['code', 'shop', 'build', 'opus', 'OPEN']);
  assert.equal(pick(UUID_A).lastEventAt, now - 1.5 * DAY);
  for (const id of [ID.A, ID.A2]) assert.equal(by.get(sessionHash(salt, id)), undefined, id);
  assert.deepEqual(shape(pick(ID.B)), ['code', 'shop', 'change', 'sonnet', 'MERGED']);
  assert.deepEqual(shape(pick(ID.C)), ['scratch', null, 'explore', 'sonnet', null]);
});

test('5. history.jsonl holds no text, branch, URL, cwd or raw id', () => {
  const raw = historyText();
  for (const needle of ['MARK-', 'feat/', 'fix/', 'github.com', '/code/', '/notes', UUID_A, ...Object.values(ID)]) assert.ok(!raw.includes(needle), needle);
});

test('6. a re-run imports F once it is quiet, adds nothing for a third copy of A, and records A\'s merge once', () => {
  assert.deepEqual(walk(sb.env.CLAUDE_CONFIG_DIR!), configBefore, 'the earlier runs wrote nothing under the Claude config dir');
  transcript({ ...sessions().find((x) => x.id === ID.F)!, last: now - 7 * HOUR });
  transcript({ ...sessA(), id: ID.A3, last: now - DAY });
  configBefore = walk(sb.env.CLAUDE_CONFIG_DIR!);
  gh({
    view: { [`${SHOP}/11`]: pr(11, 'MERGED', 'feat/a'), [`${SHOP}/12`]: pr(12, 'MERGED', 'fix/b'), [`${SHOP}/13`]: pr(13, 'OPEN', 'other') },
    gone: [`${SHOP}/99`],
    goneRepo: [VANISHED],
  });
  const before = logged(claudeLog).length;
  const r = maitre(['history', 'import', '--yes']);
  assert.equal(r.status, 0, `${r.stderr}${r.stdout}`);
  assert.equal(logged(claudeLog).length - before, 1);
  assert.ok(r.stdout.includes('imported 1 sessions; 0 left for the next run; 1 PR updates'), r.stdout);
  const updates = historyText().trim().split('\n').filter((l) => JSON.parse(l).update === 'pr');
  assert.equal(updates.length, 1);
  const salt = readFileSync(saltFile(sb.env), 'utf8');
  const by = new Map(readHistory(sb.env).sessions.map((h) => [h.session, h]));
  assert.equal(by.get(sessionHash(salt, UUID_A))!.pr, 'MERGED');
  assert.equal(by.get(sessionHash(salt, ID.A3)), undefined);
  assert.equal(by.get(sessionHash(salt, ID.F))!.taskType, 'decide');
});

test('7. maitre stats shows the history apart', () => {
  const r = maitre(['stats']);
  assert.equal(r.status, 0, r.stderr);
  const all = r.stdout.split('\n');
  const outside = all.indexOf('Outside maître (your picks)');
  assert.ok(outside > all.indexOf('Origin unknown') && all.indexOf('Origin unknown') > 0, r.stdout);
  const rows = all.slice(outside + 1);
  for (const [type, model] of [['build', 'opus'], ['change', 'sonnet'], ['explore', 'sonnet'], ['decide', 'sonnet']]) {
    assert.ok(rows.some((l) => new RegExp(`^\\s+${type}\\s+${model}\\s.*too few to read$`).test(l)), `${type} ${model} in\n${r.stdout}`);
  }
  assert.equal(rows.filter((l) => /too few to read$/.test(l)).length, 4, r.stdout);
  assert.equal(readHistory(sb.env).sessions.length, 4);
  assert.deepEqual(all.slice(all.indexOf('Routed'), all.indexOf('Routed') + 2), ['Routed', '  none']);
});

test('8. nothing written under the Claude config dir, config files byte-identical, none of its room paths under the real home', () => {
  assert.deepEqual(walk(sb.env.CLAUDE_CONFIG_DIR!), configBefore);
  assert.deepEqual(hashes(), hashesBefore);
  assert.deepEqual(leaks(), []);
});
