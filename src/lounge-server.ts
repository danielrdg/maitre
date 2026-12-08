import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile, realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function notAllowed(req: IncomingMessage, res: ServerResponse, allow: string): true {
  req.resume();
  res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow });
  res.end('Method not allowed');
  return true;
}

export interface LoungeServer {
  url: string;
  port: number;
  address: AddressInfo;
  close(): Promise<void>;
}

// The nonce a client sends on its ping: 16 random bytes in hex.
const PING_NONCE = /^[0-9a-f]{32}$/;

// The port is part of the input: a program on another port cannot relay the lounge's own proof.
// The plugin's hook computes the same (plugin/hooks/session-hook.mjs).
export function pingProof(token: string, port: number, nonce: string): string {
  return createHmac('sha256', token).update(`${port}:${nonce}`).digest('hex');
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

export type LoungeAuth = 'header' | 'key' | 'cookie' | 'ticket';

export class TicketStore {
  private readonly expiries = new Map<string, number>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  issue(): string {
    const now = this.now();
    for (const [t, exp] of this.expiries) if (exp < now) this.expiries.delete(t);
    const ticket = randomBytes(32).toString('hex');
    this.expiries.set(ticket, now + this.ttlMs);
    return ticket;
  }

  consume(ticket: string): boolean {
    const exp = this.expiries.get(ticket);
    if (exp === undefined) return false;
    this.expiries.delete(ticket);
    return this.now() <= exp;
  }
}

const COOKIE_PREFIX = 'maitre_key_';
const MAX_PORT_TRIES = 21;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((res, rej) => {
    const onListening = () => {
      server.off('error', onError);
      res();
    };
    // Both come off together: a listener left by each busy port prints a MaxListeners warning after ten.
    const onError = (err: Error) => {
      server.off('listening', onListening);
      rej(err);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function startLoungeServer(opts: {
  root: string;
  port: number;
  // A function is asked once, right after the bind: the lounge's token depends on the port it got.
  token: string | ((port: number) => string);
  host?: '127.0.0.1';
  tickets?: TicketStore;
  routes?: (req: IncomingMessage, res: ServerResponse, url: URL, auth: LoungeAuth) => boolean | Promise<boolean>;
}): Promise<LoungeServer> {
  const root = resolve(opts.root);
  let realRoot: string | undefined;
  let boundPort = opts.port;
  let token = '';
  const host = opts.host ?? '127.0.0.1';

  const server = createServer(async (req, res) => {
    const deny = (status: number) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(status === 403 ? 'Forbidden' : status === 404 ? 'Not found' : 'Internal error');
    };
    try {
      const hostHeader = req.headers.host;
      if (hostHeader !== `127.0.0.1:${boundPort}` && hostHeader !== `localhost:${boundPort}`) return deny(403);
      const origin = req.headers.origin;
      const sameOrigin = origin === `http://127.0.0.1:${boundPort}` || origin === `http://localhost:${boundPort}`;
      if (origin !== undefined && !sameOrigin) {
        return deny(403);
      }
      const cookieName = COOKIE_PREFIX + boundPort;
      const raw = req.url ?? '/';
      if (!raw.startsWith('/')) return deny(403);
      const q = raw.indexOf('?');
      const rawPath = q === -1 ? raw : raw.slice(0, q);
      const params = new URLSearchParams(q === -1 ? '' : raw.slice(q + 1));
      let url: URL;
      try {
        // Concatenate, never resolve: new URL('//evil/x', base) would make "evil" the host.
        url = new URL(`http://127.0.0.1:${boundPort}${raw}`);
      } catch {
        return deny(403);
      }
      // Routes match the normalized path and the checks below read the raw one: only paths where both agree pass.
      if (url.pathname !== rawPath) return deny(404);

      if (rawPath === '/api/ping' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        // A client sends a nonce and checks the proof before it sends the token.
        const nonce = params.get('nonce');
        const proof = nonce !== null && PING_NONCE.test(nonce) ? { proof: pingProof(token, boundPort, nonce) } : {};
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ app: 'maitre', pid: process.pid, ...proof }));
        return;
      }

      const headerToken = req.headers['x-maitre-token'];
      let auth: LoungeAuth | undefined;
      if (headerToken !== undefined) {
        if (typeof headerToken !== 'string' || !safeEqual(headerToken, token)) return deny(403);
        auth = 'header';
      }
      if (auth === undefined && req.method !== 'GET' && req.method !== 'HEAD') {
        if (!sameOrigin || req.headers['x-maitre-request'] !== '1') return deny(403);
      }
      const queryKey = params.get('key');
      const ticket = params.get('ticket');
      const cookieKey = cookieValue(req.headers.cookie, cookieName);
      if (queryKey !== null && safeEqual(queryKey, token)) auth ??= 'key';
      if (cookieKey !== undefined && safeEqual(cookieKey, token)) auth ??= 'cookie';
      // Last, and only when nothing else did: a ticket works once and is not spent for nothing.
      if (auth === undefined && ticket !== null && opts.tickets?.consume(ticket)) auth = 'ticket';
      if (auth === undefined) return deny(403);
      if (auth === 'key' || auth === 'ticket') res.setHeader('set-cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`);

      if (opts.routes && (await opts.routes(req, res, url, auth))) return;
      if (req.method !== 'GET' && req.method !== 'HEAD') return deny(403);
      // An API no route answered (the demo lounge has none) is never a file.
      if (rawPath.startsWith('/api/')) return deny(403);

      let decoded: string;
      try {
        decoded = decodeURIComponent(rawPath);
      } catch {
        return deny(403);
      }
      if (decoded.includes('\0')) return deny(403);
      const rel = decoded === '/' ? '/index.html' : decoded;
      const file = resolve(root, '.' + rel);
      if (!file.startsWith(root + sep)) return deny(403);

      let body: Buffer;
      try {
        realRoot ??= await realpath(root);
        const real = await realpath(file);
        if (!real.startsWith(realRoot + sep)) return deny(403);
        body = await readFile(real);
      } catch {
        return deny(404);
      }
      const headers: Record<string, string> = {
        'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-length': String(body.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      };
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      if (res.headersSent) res.destroy();
      else deny(500);
    }
  });

  let port = opts.port;
  for (let i = 0; ; i++) {
    try {
      await listen(server, port, host);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || opts.port === 0 || i >= MAX_PORT_TRIES - 1) throw err;
      port++;
    }
  }

  const address = server.address() as AddressInfo;
  boundPort = address.port;
  // No request is served before this: nothing awaits since the bind.
  try {
    token = typeof opts.token === 'function' ? opts.token(boundPort) : opts.token;
  } catch (err) {
    server.close();
    throw err;
  }
  return {
    url: `http://${host}:${address.port}/?key=${token}`,
    port: address.port,
    address,
    close: () =>
      new Promise<void>((res) => {
        server.close(() => res());
        server.closeAllConnections();
      }),
  };
}
