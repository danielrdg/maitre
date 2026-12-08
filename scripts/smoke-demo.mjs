// Starts the demo lounge without a browser, waits for its URL to answer over HTTP, and stops it.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/maitre', import.meta.url));
const child = spawn(process.execPath, [bin, 'lounge', '--demo', '--no-open', '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
const done = (code, text) => {
  console.log(text);
  child.kill();
  process.exit(code);
};
setTimeout(() => done(1, 'smoke: no answer from the demo lounge in 30 s'), 30_000);
child.on('error', (err) => done(1, `smoke: ${err.message}`));
child.on('exit', (code) => done(1, `smoke: the lounge exited early (${code})`));

let out = '';
child.stdout.setEncoding('utf8').on('data', async (chunk) => {
  if (out === undefined) return;
  out += chunk;
  const url = /maitre lounge: (\S+)\n/.exec(out)?.[1];
  if (url === undefined) return;
  out = undefined;
  try {
    const res = await fetch(url);
    done(res.ok ? 0 : 1, `smoke: the demo lounge answered ${res.status}`);
  } catch (err) {
    done(1, `smoke: ${err.message}`);
  }
});
