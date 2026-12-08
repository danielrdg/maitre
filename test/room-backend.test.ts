import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backendFor, BackendError, defaultBackend } from '../src/room-backend.js';
import { HerdrError } from '../src/herdr.js';
import { testOn } from './win32.js';

const test = testOn(import.meta.url);

test('backendFor: the record names the backend; none reads as herdr; two are rejected', () => {
  const herdr = { session: 's', workspaceId: 'w1', paneId: 'w1:p1' };
  const tmux = { socket: 'maitre', windowId: '@1', paneId: '%1' };
  assert.equal(backendFor({ herdr }).kind, 'herdr');
  assert.equal(backendFor({}).kind, 'herdr');
  assert.equal(backendFor({ tmux }).kind, 'tmux');
  assert.equal(backendFor({ terminal: { platform: 'linux', run: 'r' } }).kind, 'terminal');
  assert.throws(() => backendFor({ room: 'x', herdr, tmux }), (e: unknown) => e instanceof BackendError && e.code === 'bad_record');
  assert.ok(new HerdrError('c', 'm', []) instanceof BackendError);
});

test('the stubs throw not_built', () => {
  for (const rec of [{ tmux: { socket: 's', windowId: '@1', paneId: '%1' } }, { terminal: { platform: 'linux', run: 'r' } }]) {
    assert.throws(() => backendFor(rec).list(), (e: unknown) => e instanceof BackendError && e.code === 'not_built');
  }
});

test('defaultBackend: config wins, else herdr, then tmux (not on win32), then terminal; an unknown value warns', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-backend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = (name: string, ...tools: string[]) => {
    const d = join(dir, name);
    mkdirSync(d);
    // Only looked up, never run: a plain executable file is found for any platform asked about.
    for (const tool of tools) writeFileSync(join(d, tool), '', { mode: 0o755 });
    return d;
  };
  const both = bin('both', 'herdr', 'tmux');
  const tmuxOnly = bin('tmux', 'tmux');
  const none = bin('none');
  const env = (path: string): NodeJS.ProcessEnv => ({ MAITRE_HOME: dir, PATH: path, PATHEXT: process.env.PATHEXT });
  const kind = (path: string, platform?: NodeJS.Platform) => defaultBackend(env(path), platform).kind;

  assert.equal(kind(both), 'herdr');
  assert.equal(kind(tmuxOnly, 'linux'), 'tmux');
  assert.equal(kind(tmuxOnly, 'win32'), 'terminal');
  assert.equal(kind(none), 'terminal');

  writeFileSync(join(dir, 'config.json'), JSON.stringify({ rooms: { backend: 'terminal' } }));
  assert.equal(kind(both), 'terminal');

  writeFileSync(join(dir, 'config.json'), JSON.stringify({ rooms: { backend: 'screen' } }));
  const write = t.mock.method(process.stderr, 'write', () => true);
  assert.equal(kind(both), 'herdr');
  const said = String(write.mock.calls[0]?.arguments[0]);
  write.mock.restore();
  assert.match(said, /rooms\.backend must be herdr, tmux, terminal/);
});
