#!/usr/bin/env node
// Test double for a live Claude Code session as its registry shows it.
// Usage: fake-claude-session.mjs <sessionsDir> <sessionId> <cwd> <entrypoint> <mode>
// Writes <sessionsDir>/<pid>.json with its own procStart, kind 'interactive' and status 'idle', then by <mode>:
//   term                  on SIGTERM, removes the file and exits 143
//   stubborn              ignores SIGTERM
//   exit-after:<ms>       removes the file and exits 0 after <ms>
//   delete-cwd-exit:<ms>  after <ms>, removes <cwd>, then the file, then exits 0
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [sessionsDir, sessionId, cwd, entrypoint, mode = 'term'] = process.argv.slice(2);
const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
const file = join(sessionsDir, `${process.pid}.json`);
const now = Date.now();
writeFileSync(file, JSON.stringify({ pid: process.pid, procStart, sessionId, cwd, entrypoint, kind: 'interactive', status: 'idle', statusUpdatedAt: now, startedAt: now }));

const drop = () => rmSync(file, { force: true });
const keepAlive = setInterval(() => {}, 1 << 30);

if (mode === 'term') {
  process.on('SIGTERM', () => {
    drop();
    process.exit(143);
  });
} else if (mode === 'stubborn') {
  process.on('SIGTERM', () => {});
} else if (mode.startsWith('exit-after:')) {
  setTimeout(() => {
    drop();
    process.exit(0);
  }, Number(mode.slice('exit-after:'.length)));
} else if (mode.startsWith('delete-cwd-exit:')) {
  setTimeout(() => {
    rmSync(cwd, { recursive: true, force: true });
    drop();
    process.exit(0);
  }, Number(mode.slice('delete-cwd-exit:'.length)));
} else {
  clearInterval(keepAlive);
  drop();
  process.stderr.write(`fake claude session: unknown mode ${mode}\n`);
  process.exit(2);
}
