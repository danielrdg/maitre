#!/usr/bin/env node
// Test double for tmux, run as `fake-tmux.mjs <dir> [args...]`. Appends {argv, stdin} to <dir>/tmux.log (stdin is read
// for load-buffer only), then answers by subcommand: display-message prints <dir>/in-mode ("0" by default),
// capture-pane prints <dir>/screen, and a subcommand named in <dir>/fail exits 1.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, ...argv] = process.argv.slice(2);
const sub = argv[0] === '-S' ? argv[2] : argv[0];
let stdin = null;
if (sub === 'load-buffer') {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  stdin = Buffer.concat(chunks).toString('utf8');
}
appendFileSync(join(dir, 'tmux.log'), JSON.stringify({ argv, stdin }) + '\n');
const file = join(dir, 'fail');
if (existsSync(file) && readFileSync(file, 'utf8').split('\n').includes(sub)) process.exit(1);
const answer = (name, fallback) => process.stdout.write(existsSync(join(dir, name)) ? readFileSync(join(dir, name)) : fallback);
if (sub === 'display-message') answer('in-mode', '0\n');
if (sub === 'capture-pane') answer('screen', '');
