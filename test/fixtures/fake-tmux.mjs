#!/usr/bin/env node
// Test double for tmux, run as `fake-tmux.mjs <dir> [args...]`. Appends {argv, stdin} to <dir>/tmux.log (stdin is read
// for load-buffer only), then answers by subcommand: display-message prints "<in-mode> <tty> <pid>" from <dir>/in-mode
// ("0"), <dir>/tty ("/dev/pts/7") and <dir>/pane-pid ("4242"); capture-pane prints <dir>/screen; paste-buffer shows the
// loaded text in Claude Code's input box (or <dir>/after-paste when there is one); a subcommand named in <dir>/fail
// exits 1, and one named in <dir>/hang is killed at the caller's timeout.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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
const listed = (name) => existsSync(join(dir, name)) && readFileSync(join(dir, name), 'utf8').split('\n').includes(sub);
if (listed('hang')) await new Promise(() => setInterval(() => {}, 1 << 30));
if (listed('fail')) process.exit(1);
const read = (name, fallback) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : fallback);
const flag = (name) => argv[argv.indexOf(name) + 1];
const RULE = '─'.repeat(40);
if (sub === 'display-message') process.stdout.write(`${read('in-mode', '0').trim()} ${read('tty', '/dev/pts/7').trim()} ${read('pane-pid', '4242').trim()}\n`);
if (sub === 'capture-pane') process.stdout.write(read('screen', ''));
if (sub === 'load-buffer') writeFileSync(join(dir, `buffer-${flag('-b')}`), stdin);
if (sub === 'paste-buffer') {
  const text = read(`buffer-${flag('-b')}`, '');
  const shown = existsSync(join(dir, 'after-paste')) ? read('after-paste', '') : `${RULE}\n❯ ${text.split('\n').join('\n  ')}\n${RULE}\n`;
  writeFileSync(join(dir, 'screen'), shown);
}
