import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FAKE = fileURLToPath(new URL('../../test/fixtures/fake-tmux.mjs', import.meta.url));
const RULE = '─'.repeat(40);

// Claude Code's input box as `capture-pane -p -e` shows it: ❯, a no-break space and what is typed, between two rules.
export const box = (typed = ''): string => `${RULE}\n❯ ${typed}\n${RULE}\n  ⏵⏵ auto mode on (shift+tab to cycle)\n`;
// The same box with a grey suggestion (SGR 2, dim) where a draft would be.
export const suggestionBox = (hint: string): string => `${RULE}\n❯ \x1b[2m${hint}\x1b[0m\n${RULE}\n`;

export interface FakeTmux {
  bin: string;
  calls(): { argv: string[]; stdin: string | null }[];
  // The subcommands (after -S <socket>) in the order they ran.
  subs(): string[];
  setScreen(screen: string): void;
  setInMode(v: string): void;
  // What display-message reports as the pane's terminal and process.
  setPane(tty: string, pid: number | string): void;
  // What the pane shows once the text is pasted, instead of the text in the input box.
  setAfterPaste(screen: string): void;
  failOn(...subs: string[]): void;
  hangOn(...subs: string[]): void;
  cleanup(): void;
}

export function fakeTmux(): FakeTmux {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-tmux-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "${dir}" "$@"\n`);
  chmodSync(join(bin, 'tmux'), 0o755);
  const log = join(dir, 'tmux.log');
  const calls = (): { argv: string[]; stdin: string | null }[] =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as { argv: string[]; stdin: string | null }) : [];
  return {
    bin,
    calls,
    subs: () => calls().map((c) => c.argv[2]!),
    setScreen: (s) => writeFileSync(join(dir, 'screen'), s),
    setInMode: (v) => writeFileSync(join(dir, 'in-mode'), `${v}\n`),
    setPane: (tty, pid) => {
      writeFileSync(join(dir, 'tty'), tty);
      writeFileSync(join(dir, 'pane-pid'), String(pid));
    },
    setAfterPaste: (s) => writeFileSync(join(dir, 'after-paste'), s),
    failOn: (...subs) => writeFileSync(join(dir, 'fail'), subs.join('\n')),
    hangOn: (...subs) => writeFileSync(join(dir, 'hang'), subs.join('\n')),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
