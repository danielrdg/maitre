import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { herdrBackend } from '../src/backends/herdr.js';
import { findBinary } from '../src/open-app.js';
import { writeExe } from './fake-exe.js';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FAKE = fileURLToPath(new URL('../../test/fixtures/fake-herdr.mjs', import.meta.url));
const FAKE_KEYS = /^FAKE_HERDR_|^MAITRE_/;

// What one `agent send-keys` (keyed by its keys, space-joined) or any `pane send-text` (key 'text') does to a pane.
export interface FakeReact {
  agent?: string;
  screen?: string;
  hook?: Record<string, unknown>;
}

export interface FakeState {
  next: number;
  workspaces: Record<string, { label: string; cwd?: string; env?: Record<string, string> }>;
  panes: Record<string, { ws: string; agent: string; trust?: boolean; screen?: string; ran?: string[]; react?: Record<string, FakeReact>; fg?: number }>;
}

export interface HerdrSandbox {
  dir: string;
  home: string;
  bin: string;
  log: string;
  stateFile: string;
  env: NodeJS.ProcessEnv;
  calls(): string[][];
  state(): FakeState;
  setState(s: FakeState): void;
  restore(): void;
}

// Behind a sandbox's own stand-ins: node and the system's tools (on Windows only git is in its own folder).
export function basePath(): string[] {
  const git = process.platform === 'win32' ? findBinary('git', process.env) : undefined;
  return [dirname(process.execPath), ...(git === undefined ? ['/usr/bin', '/bin'] : [dirname(git)])];
}

// A stateful fake herdr first on PATH, a temp MAITRE_HOME and a non-default session, on process.env
// (most herdr calls read it). `env` is the same setup for spawned CLIs, with a minimal PATH.
export function herdrSandbox(): HerdrSandbox {
  const saved = { ...process.env };
  // A test may turn a capability off on the backend itself: restore() puts it back.
  const backend = { ...herdrBackend };
  const dir = mkdtempSync(join(tmpdir(), 'maitre-rooms-'));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  mkdirSync(bin);
  mkdirSync(home);
  writeExe(join(bin, 'herdr'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  const log = join(dir, 'argv.log');
  const stateFile = join(dir, 'herdr-state.json');
  for (const k of Object.keys(process.env)) if (FAKE_KEYS.test(k)) delete process.env[k];
  // Window URLs carry the locale's language: tests must not depend on the machine's.
  for (const k of ['LC_ALL', 'LC_MESSAGES', 'LANG']) delete process.env[k];
  // Plenty of memory and no systemd scopes: tests must not depend on the machine's load.
  const proc = join(dir, 'proc');
  mkdirSync(proc);
  writeFileSync(join(proc, 'meminfo'), 'MemTotal: 33554432 kB\nMemAvailable: 16777216 kB\n');
  const vars = { MAITRE_PROC: proc, MAITRE_SCOPES: '0', FAKE_HERDR_LOG: log, FAKE_HERDR_STATE: stateFile, MAITRE_HOME: home, MAITRE_HERDR_SESSION: 'maitre-test' };
  // An open records the Claude session above it: never the one running these tests.
  Object.assign(process.env, vars, { MAITRE_CLAUDE_SESSIONS_DIR: join(dir, 'claude-sessions'), PATH: `${bin}${delimiter}${saved.PATH}` });
  // A spawned lounge scans Claude Code's session registry: never the machine's own.
  const env: NodeJS.ProcessEnv = { ...vars, CLAUDE_CONFIG_DIR: join(dir, 'claude-config'), PATH: [bin, ...basePath()].join(delimiter) };
  return {
    dir,
    home,
    bin,
    log,
    stateFile,
    env,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as string[]).slice(2))
        : [],
    state: () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { next: 1, workspaces: {}, panes: {} }),
    setState: (s) => {
      writeFileSync(`${stateFile}.tmp`, JSON.stringify(s));
      renameSync(`${stateFile}.tmp`, stateFile);
    },
    restore: () => {
      Object.assign(herdrBackend, backend);
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
