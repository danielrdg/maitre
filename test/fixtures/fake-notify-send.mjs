#!/usr/bin/env node
// Test double for notify-send. `--help` lists --action unless FAKE_NOTIFY_HELP=plain, never answers with
// FAKE_NOTIFY_HELP=hang (one line per call to FAKE_NOTIFY_HELP_LOG). Any other call appends
// its argv as one JSON line to FAKE_NOTIFY_LOG, waits FAKE_NOTIFY_DELAY_MS, prints FAKE_NOTIFY_ACTION (when
// the call offered actions) and exits with FAKE_NOTIFY_EXIT (default 0). FAKE_NOTIFY_HANG=1 never exits;
// FAKE_NOTIFY_PIDS gets the pid of each such call; FAKE_NOTIFY_IGNORE_TERM=1 ignores SIGTERM.
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const env = process.env;
const forever = () => setInterval(() => {}, 1_000);

function help() {
  if (env.FAKE_NOTIFY_HELP_LOG) appendFileSync(env.FAKE_NOTIFY_HELP_LOG, 'help\n');
  if (env.FAKE_NOTIFY_HELP === 'hang') return forever();
  process.stdout.write('Usage:\n  notify-send [OPTION…] <SUMMARY> [BODY]\n\n  -w, --wait   Wait for the notification to be closed before exiting.\n');
  if (env.FAKE_NOTIFY_HELP !== 'plain') process.stdout.write('  -A, --action=[NAME=]Text...   Specifies the actions to display to the user.\n');
  process.exit(0);
}

function notify() {
  if (env.FAKE_NOTIFY_IGNORE_TERM === '1') process.on('SIGTERM', () => {});
  if (env.FAKE_NOTIFY_LOG) appendFileSync(env.FAKE_NOTIFY_LOG, JSON.stringify(args) + '\n');
  if (env.FAKE_NOTIFY_PIDS) appendFileSync(env.FAKE_NOTIFY_PIDS, `${process.pid}\n`);
  if (env.FAKE_NOTIFY_HANG === '1') return forever();
  setTimeout(() => {
    if (env.FAKE_NOTIFY_ACTION && args.some((a) => a.startsWith('--action='))) process.stdout.write(`${env.FAKE_NOTIFY_ACTION}\n`);
    process.exit(Number(env.FAKE_NOTIFY_EXIT ?? 0));
  }, Number(env.FAKE_NOTIFY_DELAY_MS ?? 0));
}

if (args.includes('--help')) help();
else notify();
