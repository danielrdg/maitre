// Claude Code hook for the maître plugin: hands one hook payload of any Claude Code session to the running lounge,
// and on a PermissionRequest waits for the answer the user gives there. It must never break or slow the session:
// every failure is a silent exit 0, and nothing leaves the machine except to a lounge that proved itself.
// Plain ESM; imports only files inside plugin/.
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { readPrivateJson } from './files.mjs';
import { POST_MS, awaitDecision, call, loungeInfo, provenLounge, say } from './lounge.mjs';
import { CAP, isObject, str, trimEvent } from './trim.mjs';

const PROTOCOL = 1;
const POINTER_V = 1;

// Same rule as run.sh and the lounge's runtimeFile: a relative or empty XDG_CONFIG_HOME is ignored.
export function pointerPath(env) {
  const xdg = env.XDG_CONFIG_HOME;
  const cfg = typeof xdg === 'string' && isAbsolute(xdg) ? xdg : `${env.HOME ?? ''}/.config`;
  return join(cfg, 'maitre', 'runtime.json');
}

async function main() {
  const raw = readFileSync(0, 'utf8');
  const p = JSON.parse(raw);
  if (!isObject(p) || typeof p.hook_event_name !== 'string' || typeof p.session_id !== 'string' || p.session_id === '' || str(p.session_id, CAP.id) !== p.session_id) return undefined;

  const pointer = readPrivateJson(pointerPath(process.env));
  if (!isObject(pointer) || pointer.v !== POINTER_V || typeof pointer.maitreHome !== 'string' || !isAbsolute(pointer.maitreHome)) return undefined;
  const info = loungeInfo(pointer.maitreHome);
  if (!info) return undefined;

  const budget = Date.now() + POST_MS;
  if (!(await provenLounge(info, budget - Date.now()))) return undefined;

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
  return awaitDecision(p, info, `session=${encodeURIComponent(p.session_id)}&prompt=${encodeURIComponent(prompt)}`, headers);
}

process.on('SIGTERM', () => process.exit(0));
main().then(
  (out) => (out ? say(out) : process.exit(0)),
  () => process.exit(0),
);
