#!/usr/bin/env node
// Test double for a live Claude Code session as its registry shows it.
// Usage: fake-claude-session.mjs <sessionsDir> <sessionId> <cwd> <entrypoint>
// Writes <sessionsDir>/<pid>.json with its own procStart, kind 'interactive' and status 'idle', then waits;
// on SIGTERM it removes the file and exits 143.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [sessionsDir, sessionId, cwd, entrypoint] = process.argv.slice(2);
const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
const file = join(sessionsDir, `${process.pid}.json`);
const now = Date.now();
writeFileSync(file, JSON.stringify({ pid: process.pid, procStart, sessionId, cwd, entrypoint, kind: 'interactive', status: 'idle', statusUpdatedAt: now, startedAt: now }));

setInterval(() => {}, 1 << 30);
process.on('SIGTERM', () => {
  rmSync(file, { force: true });
  process.exit(143);
});
