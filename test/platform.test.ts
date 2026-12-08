import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { processStart } from '../src/closing.js';
import { bootId } from '../src/events.js';
import { descendants, parseTable, procInfo, type Sys } from '../src/platform.js';
import { cleanupCall, stopMarked } from '../src/verify.js';

// A fake machine: what each command prints, and the commands that were run.
function fake(platform: NodeJS.Platform, answer: (args: string[]) => string): Sys & { calls: string[] } {
  const calls: string[] = [];
  return { platform, calls, output: (cmd, args) => (calls.push([cmd, ...args].join(' ')), answer(args)) };
}

test('darwin: ps gives the parent, the zombie state and the start time', () => {
  const sys = fake('darwin', () => '  501 Ss   Tue Dec  8 10:00:00 2026    \n');
  assert.deepEqual(procInfo(42, sys), { pid: 42, ppid: 501, zombie: false, start: 'Tue Dec  8 10:00:00 2026' });
  assert.deepEqual(sys.calls, ['/bin/ps -o ppid=,stat=,lstart= -p 42']);
  assert.equal(processStart(42, sys), 'Tue Dec  8 10:00:00 2026');
  assert.equal(procInfo(42, fake('darwin', () => '1 Z+ Tue Dec  8 10:00:00 2026\n'))?.zombie, true);
  assert.equal(processStart(42, fake('darwin', () => '')), undefined);
});

test('win32: CIM gives the parent and the creation time', () => {
  const sys = fake('win32', () => '42 7 134000000000000000\r\n');
  assert.deepEqual(procInfo(42, sys), { pid: 42, ppid: 7, zombie: false, start: '134000000000000000' });
  assert.match(sys.calls[0]!, /powershell.*Get-CimInstance Win32_Process -Filter 'ProcessId=42'/i);
  assert.equal(processStart(42, sys), '134000000000000000');
  assert.equal(processStart(42, fake('win32', () => '')), undefined);
});

test('the boot id: kern.boottime on darwin, none on win32', () => {
  const sys = fake('darwin', () => '{ sec = 1796724000, usec = 123456 } Tue Dec  8 10:00:00 2026\n');
  assert.equal(bootId(sys), '1796724000');
  assert.deepEqual(sys.calls, ['/usr/sbin/sysctl -n kern.boottime']);
  assert.equal(bootId(fake('darwin', () => '')), '');
  assert.equal(bootId(fake('win32', () => 'nothing is asked')), '');
});

test('win32: descendants follow the recorded parent ids, not to an older process', () => {
  const table = parseTable('win32', ['20 10 500', '30 20 600', '40 10 50', '50 99 700'].join('\r\n'));
  // 10 (the verifier, exited) started no earlier than 100: 40 is older, so another 10 started it.
  assert.deepEqual(descendants(table, new Map([[10, '100']])), [20, 30]);
});

const sleeper = (): ChildProcess => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });

test('darwin: stopMarked stops the processes ps -E shows with this exact run marker', async () => {
  const [mine, other] = [sleeper(), sleeper()];
  try {
    const sys = fake('darwin', (args) =>
      args.includes('-E') ? `${mine.pid} node x.js A=1 MAITRE_VERIFY_RUN=/r/1 B=2\n${other.pid} node x.js MAITRE_VERIFY_RUN=/r/1-not\n` : '',
    );
    const gone = once(mine, 'exit');
    assert.deepEqual(await stopMarked('/r/1', { sys }), [mine.pid]);
    await gone;
    assert.equal(other.exitCode ?? other.signalCode, null);
  } finally {
    mine.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('win32: stopMarked stops the descendants of the processes the run was seen to start', async () => {
  const [mine, other] = [sleeper(), sleeper()];
  try {
    const sys = fake('win32', (args) => (args.join(' ').includes('-Filter') ? '' : `${mine.pid} 999999 500\n${other.pid} 888888 500\n`));
    const gone = once(mine, 'exit');
    assert.deepEqual(await stopMarked('/r/1', { sys, tree: new Map([[999999, '100']]) }), [mine.pid]);
    await gone;
    assert.equal(other.exitCode ?? other.signalCode, null);
  } finally {
    mine.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('the cleanup command runs in sh, and in cmd.exe on win32, with the run folder last', () => {
  assert.deepEqual(cleanupCall('make down', '/r/1', 'linux'), { file: '/bin/sh', args: ['-c', 'make down "$1"', 'sh', '/r/1'], shell: false });
  assert.deepEqual(cleanupCall('make down', 'C:\\r 1', 'win32'), { file: 'make down "C:\\r 1"', args: [], shell: true });
});
