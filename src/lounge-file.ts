import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './config.js';
import { withFileLock } from './file-lock.js';
import { pingProof } from './lounge-server.js';
import { maitreHome } from './paths.js';

export interface LoungeInfo {
  port: number;
  token: string;
  pid: number;
}

export class LoungeTaken extends Error {
  constructor(readonly port: number) {
    super(`a lounge is already running on port ${port}`);
  }
}

const PROBE_MS = 2000;
const MAX_PING_BYTES = 4096;

export function loungeFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(maitreHome(env), 'lounge.json');
}

export function readLoungeInfo(env: NodeJS.ProcessEnv = process.env): LoungeInfo | undefined {
  let raw: unknown;
  try {
    raw = readJson(loungeFile(env));
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const { port, token, pid } = raw as Record<string, unknown>;
  if (!Number.isInteger(port) || (port as number) < 0 || (port as number) > 65535) return undefined;
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return undefined;
  if (!Number.isInteger(pid) || (pid as number) < 0) return undefined;
  return { port: port as number, token, pid: pid as number };
}

// ESRCH: the owner is gone. EPERM: the pid now belongs to another user, so not to our lounge.
function ownProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function proves(proof: unknown, info: LoungeInfo, nonce: string): boolean {
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return false;
  return timingSafeEqual(Buffer.from(proof), Buffer.from(pingProof(info.token, info.port, nonce)));
}

// Sends no token: a port that fails this check may belong to any program. Callers send it only after this passes.
export function probeLounge(info: LoungeInfo, timeoutMs = PROBE_MS): Promise<boolean> {
  if (!Number.isInteger(info.port) || info.port <= 0 || info.port > 65535 || info.pid <= 0) return Promise.resolve(false);
  if (!ownProcessAlive(info.pid)) return Promise.resolve(false);
  const nonce = randomBytes(16).toString('hex');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolve(ok);
    };
    const req = request({ host: '127.0.0.1', port: info.port, path: `/api/ping?nonce=${nonce}`, agent: false }, (res) => {
      if (res.statusCode !== 200) return finish(false);
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        body += c;
        if (body.length > MAX_PING_BYTES) finish(false);
      });
      res.on('end', () => {
        try {
          const ping = JSON.parse(body) as { app?: unknown; pid?: unknown; proof?: unknown } | null;
          finish(ping?.app === 'maitre' && ping.pid === info.pid && proves(ping.proof, info, nonce));
        } catch {
          finish(false);
        }
      });
      res.on('error', () => finish(false));
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
    req.on('error', () => finish(false));
    req.end();
  });
}

export async function liveLounge(env: NodeJS.ProcessEnv = process.env): Promise<LoungeInfo | undefined> {
  const info = readLoungeInfo(env);
  if (!info || !(await probeLounge(info))) return undefined;
  return info;
}

// Cookies are not isolated by port: a window of the old port keeps sending its token to whoever holds that port now,
// so a new port gets a new token. Port 0 was never bound, so no window holds a cookie for it.
// `stale` is the owner the caller saw and found dead: its pid may since belong to an unrelated process. Any other
// live owner claimed while this one was starting.
export function claimLounge(port: number, env: NodeJS.ProcessEnv = process.env, stale?: number): string {
  // Without the directory the lock cannot be made, and withFileLock would go on unlocked.
  mkdirSync(maitreHome(env), { recursive: true, mode: 0o700 });
  return withFileLock(`${loungeFile(env)}.lock`, () => {
    const old = readLoungeInfo(env);
    if (old && old.pid > 0 && old.pid !== process.pid && old.pid !== stale && ownProcessAlive(old.pid)) throw new LoungeTaken(old.port);
    const token = old && (old.port === 0 || old.port === port) ? old.token : randomBytes(32).toString('hex');
    writeJsonAtomic(loungeFile(env), { port, token, pid: process.pid });
    return token;
  });
}

// Keeps the token so a restart on the same port leaves open windows' cookies valid; pid 0 never passes the probe.
export function releaseLounge(env: NodeJS.ProcessEnv = process.env): void {
  const info = readLoungeInfo(env);
  if (info?.pid === process.pid) writeJsonAtomic(loungeFile(env), { ...info, pid: 0 });
}
