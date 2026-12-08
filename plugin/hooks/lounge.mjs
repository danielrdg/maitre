// What a hook does to ask the running lounge for a decision: the session hook (this plugin) and the room hook
// (hooks/maitre-hook.mjs) share it. Plain ESM; imports only files inside plugin/.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import { readPrivateJson } from './files.mjs';
import { isObject } from './trim.mjs';

// The env override is for tests on a loaded machine.
export const POST_MS = Math.min(10_000, Number(process.env.MAITRE_SESSION_HOOK_POST_MS) || 300);
const HOLD_MS = 25_000;
const POLL_MS = HOLD_MS + 5_000;
const WAIT_MS = 590_000;
// A lounge answering `wait` at once must not spin the loop.
const MIN_POLL_GAP_MS = 250;
const MAX_REPLY_CHARS = 65_536;

const start = Date.now();

// The same checks as readLoungeInfo in src/lounge-file.ts (a test pins them), and a port, pid and process that can answer.
export function loungeInfo(maitreHome) {
  const raw = readPrivateJson(join(maitreHome, 'lounge.json'));
  if (!isObject(raw)) return undefined;
  const { port, token, pid } = raw;
  if (!Number.isInteger(port) || port < 0 || port > 65535) return undefined;
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return undefined;
  if (!Number.isInteger(pid) || pid < 0) return undefined;
  if (port <= 0 || pid <= 0) return undefined;
  process.kill(pid, 0);
  return { port, token, pid };
}

// One absolute deadline per call: a lounge that accepts and never answers cannot hold the session.
export function call(port, path, ms, headers, body) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      fn(value);
    };
    const req = request({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST', headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        if (text.length > MAX_REPLY_CHARS) finish(reject, new Error('reply too large'));
      });
      res.on('end', () => {
        try {
          finish(resolve, { status: res.statusCode, json: JSON.parse(text) });
        } catch (err) {
          finish(reject, err);
        }
      });
      res.on('error', (err) => finish(reject, err));
    });
    const timer = setTimeout(() => finish(reject, new Error('timeout')), ms);
    req.on('error', (err) => finish(reject, err));
    req.end(body);
  });
}

// The only three things this hook ever prints. Anything the lounge sends that does not fit prints nothing: the
// session then asks its own dialog.
function outputFor(p, decision) {
  if (!isObject(decision)) return undefined;
  const asks = p.tool_name === 'AskUserQuestion';
  let out;
  if (decision.behavior === 'allow' && !asks) out = { behavior: 'allow' };
  else if (decision.behavior === 'deny' && !asks && typeof decision.message === 'string') out = { behavior: 'deny', message: decision.message };
  else if (decision.behavior === 'answer' && asks && isObject(p.tool_input) && Array.isArray(p.tool_input.questions) && p.tool_input.questions.length === 1) {
    const q = p.tool_input.questions[0];
    if (isObject(q) && typeof q.question === 'string' && Array.isArray(q.options) && typeof decision.label === 'string' && q.options.some((o) => isObject(o) && o.label === decision.label)) {
      out = { behavior: 'allow', updatedInput: { ...p.tool_input, answers: { [q.question]: decision.label } } };
    }
  }
  return out && { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: out } };
}

// The same input as pingProof in src/lounge-server.ts: the port binds the proof to who answered.
function proves(proof, { token, port }, nonce) {
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return false;
  return timingSafeEqual(Buffer.from(proof, 'hex'), createHmac('sha256', token).update(`${port}:${nonce}`).digest());
}

// Whoever holds the port proves it knows the token before anything carrying the token or the payload is sent.
export async function provenLounge(info, ms) {
  const nonce = randomBytes(16).toString('hex');
  const ping = await call(info.port, `/api/ping?nonce=${nonce}`, ms);
  return ping.status === 200 && isObject(ping.json) && ping.json.app === 'maitre' && ping.json.pid === info.pid && proves(ping.json.proof, info, nonce);
}

export function say(out) {
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}

// Long-polls `/api/hook/decision?<query>` and resolves to what the hook prints, or to undefined.
export async function awaitDecision(p, info, query, headers) {
  const waitMs = Math.min(WAIT_MS, Number(process.env.MAITRE_SESSION_HOOK_WAIT_MS) || WAIT_MS);
  const path = `/api/hook/decision?${query}`;
  for (;;) {
    const left = waitMs - (Date.now() - start);
    if (left <= 0) return undefined;
    const t0 = Date.now();
    const res = await call(info.port, path, Math.min(POLL_MS, left), headers);
    if (res.status !== 200 || !isObject(res.json)) return undefined;
    if (res.json.kind === 'decision') return outputFor(p, res.json.decision);
    if (res.json.kind !== 'wait') return undefined;
    const gap = MIN_POLL_GAP_MS - (Date.now() - t0);
    if (gap > 0) await new Promise((ok) => setTimeout(ok, gap));
  }
}
