// Claude Code hook for the maître plugin: hands one hook payload of any Claude Code session to the running lounge,
// and on a PermissionRequest waits for the answer the user gives there. It must never break or slow the session:
// every failure is a silent exit 0, and nothing leaves the machine except to a lounge that proved itself.
// Plain ESM; imports only files inside plugin/.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { readPrivateJson } from './files.mjs';
import { CAP, isObject, str, trimEvent } from './trim.mjs';

const PROTOCOL = 1;
const POINTER_V = 1;
// The env override is for tests on a loaded machine.
const POST_MS = Math.min(10_000, Number(process.env.MAITRE_SESSION_HOOK_POST_MS) || 300);
const HOLD_MS = 25_000;
const POLL_MS = HOLD_MS + 5_000;
const WAIT_MS = 590_000;
// A lounge answering `wait` at once must not spin the loop.
const MIN_POLL_GAP_MS = 250;
const MAX_REPLY_CHARS = 65_536;

const start = Date.now();

// Same rule as run.sh and the lounge's runtimeFile: a relative or empty XDG_CONFIG_HOME is ignored.
export function pointerPath(env) {
  const xdg = env.XDG_CONFIG_HOME;
  const cfg = typeof xdg === 'string' && isAbsolute(xdg) ? xdg : `${env.HOME ?? ''}/.config`;
  return join(cfg, 'maitre', 'runtime.json');
}

// The same checks as readLoungeInfo in src/lounge-file.ts (a test pins them), and a port, pid and process that can answer.
function loungeInfo(maitreHome) {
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
function call(port, path, ms, headers, body) {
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

function say(out) {
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}

async function awaitDecision(p, info, prompt, headers) {
  const waitMs = Math.min(WAIT_MS, Number(process.env.MAITRE_SESSION_HOOK_WAIT_MS) || WAIT_MS);
  const path = `/api/hook/decision?session=${encodeURIComponent(p.session_id)}&prompt=${encodeURIComponent(prompt)}`;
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

async function main() {
  const raw = readFileSync(0, 'utf8');
  const p = JSON.parse(raw);
  if (!isObject(p) || typeof p.hook_event_name !== 'string' || typeof p.session_id !== 'string' || p.session_id === '' || str(p.session_id, CAP.id) !== p.session_id) return undefined;

  const pointer = readPrivateJson(pointerPath(process.env));
  if (!isObject(pointer) || pointer.v !== POINTER_V || typeof pointer.maitreHome !== 'string' || !isAbsolute(pointer.maitreHome)) return undefined;
  const info = loungeInfo(pointer.maitreHome);
  if (!info) return undefined;

  // Whoever holds the port proves it knows the token before anything carrying the token or the payload is sent.
  const budget = Date.now() + POST_MS;
  const nonce = randomBytes(16).toString('hex');
  const ping = await call(info.port, `/api/ping?nonce=${nonce}`, budget - Date.now());
  if (ping.status !== 200 || !isObject(ping.json) || ping.json.app !== 'maitre' || ping.json.pid !== info.pid || !proves(ping.json.proof, info, nonce)) return undefined;

  const { prompt: _prompt, ...line } = trimEvent(p);
  line.cwd = str(p.cwd, CAP.path);
  line.permission_mode = str(p.permission_mode, CAP.id);
  line.entrypoint = str(process.env.CLAUDE_CODE_ENTRYPOINT, CAP.id);
  const body = JSON.stringify({ v: PROTOCOL, line });
  const headers = { 'x-maitre-token': info.token };
  const res = await call(info.port, '/api/hook', budget - Date.now(), { ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }, body);
  if (res.status !== 200 || !isObject(res.json) || res.json.kind !== 'ok') return undefined;

  const prompt = res.json.prompt;
  if (p.hook_event_name !== 'PermissionRequest' || typeof prompt !== 'string' || prompt === '') return undefined;
  return awaitDecision(p, info, prompt, headers);
}

process.on('SIGTERM', () => process.exit(0));
main().then(
  (out) => (out ? say(out) : process.exit(0)),
  () => process.exit(0),
);
