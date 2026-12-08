#!/usr/bin/env node
// Test double for the `claude` CLI as the router calls it.
// Appends {argv, env} (env: only CLAUDE*/ANTHROPIC* keys, MAITRE_ROUTER and MAITRE_RECEPTION) as one JSON line to $FAKE_CLAUDE_LOG.
// FAKE_CLAUDE_REPLIES: a JSON file of [substring, stdout] pairs; the first pair whose substring occurs in any argv
// element answers, else FAKE_CLAUDE_STDOUT.
// FAKE_CLAUDE_STDOUT: what to print. FAKE_CLAUDE_SLEEP_MS: sleep before answering. FAKE_CLAUDE_EXIT: exit code.
// FAKE_CLAUDE_HOLD: after logging, wait until this file exists (at most 60 s).
// FAKE_CLAUDE_SIGNAL: kill itself with this signal instead of answering.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const log = process.env.FAKE_CLAUDE_LOG;
if (log) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^CLAUDE|^ANTHROPIC|^MAITRE_ROUTER$|^MAITRE_RECEPTION$/.test(k)));
  appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), env }) + '\n');
}
const sleep = Number(process.env.FAKE_CLAUDE_SLEEP_MS ?? 0);
if (sleep > 0) await new Promise((r) => setTimeout(r, sleep));
const hold = process.env.FAKE_CLAUDE_HOLD;
for (let i = 0; hold && !existsSync(hold) && i < 6000; i++) await new Promise((r) => setTimeout(r, 10));
let reply = process.env.FAKE_CLAUDE_STDOUT ?? '';
const replies = process.env.FAKE_CLAUDE_REPLIES;
if (replies && !existsSync(replies)) {
  process.stderr.write(`fake claude: FAKE_CLAUDE_REPLIES not found: ${replies}\n`);
  process.exit(2);
}
if (replies) {
  const argv = process.argv.slice(2);
  const hit = JSON.parse(readFileSync(replies, 'utf8')).find(([needle]) => argv.some((a) => a.includes(needle)));
  if (hit) reply = hit[1];
}
if (process.env.FAKE_CLAUDE_SIGNAL) {
  process.kill(process.pid, process.env.FAKE_CLAUDE_SIGNAL);
  await new Promise((r) => setTimeout(r, 10_000));
}
process.stdout.write(reply);
process.exit(Number(process.env.FAKE_CLAUDE_EXIT ?? 0));
