import { cleanEnv } from '../env.js';
import {
  HERDR_INSTALL,
  agentInfo,
  closeWorkspace,
  createLabeledWorkspace,
  ensureServer,
  focusWorkspace,
  herdrSession,
  holdsAgent,
  listPanes,
  listWorkspaces,
  paneCwd,
  paneProcess,
  prompt,
  readPane,
  runInPane,
  sendKeys,
  sendText,
  shellQuote,
} from '../herdr.js';
import type { HerdrHandle, RoomBackend } from '../room-backend.js';
import { runForeground } from '../room-run.js';

// herdr types the command into a shell.
export const commandLine = (argv: string[]): string => argv.map(shellQuote).join(' ');

export const attachArgv = (session: string): string[] => ['herdr', '--session', session];

export const herdrBackend: RoomBackend<HerdrHandle> = {
  kind: 'herdr',
  canRead: true,
  canType: true,
  canFocus: true,
  canStop: true,
  instance: (env) => herdrSession(env),
  instanceOf: (h) => h.session,
  sessionVar: (env) => ({ MAITRE_HERDR_SESSION: herdrSession(env) }),
  windowOf: (h) => h.workspaceId,
  ready: (env) => ensureServer(env),
  async open({ label, cwd, argv, env }, drop) {
    const ws = await createLabeledWorkspace({ cwd, label, env });
    const handle = { session: herdrSession(env), ...ws };
    try {
      await runInPane(ws.paneId, commandLine(argv));
    } catch (err) {
      if (drop !== undefined) await drop(handle, err);
      else await closeWorkspace(ws.workspaceId).catch(() => {});
      throw err;
    }
    return handle;
  },
  list: (env) => listWorkspaces(env),
  // A bare shell has no detected agent; a detected agent counts even when its status is unknown.
  async alive(h, at) {
    if (at !== undefined && !at.windows.some((w) => w.id === h.workspaceId && w.label === at.label)) return 'not running';
    const { status, agent } = await agentInfo(h.paneId);
    if (status !== 'unknown') return status;
    return agent !== undefined ? 'unknown' : 'not running';
  },
  holdsAgent: (id) => holdsAgent(id),
  panes: async (id) => (await listPanes(id)).map((paneId) => ({ session: herdrSession(), workspaceId: id, paneId })),
  cwd: (h) => paneCwd(h.paneId),
  foreground: async (h, env) => (await paneProcess(h.paneId, env)).foreground,
  read: (h, opts) => readPane(h.paneId, undefined, opts),
  keys: (h, ...keys) => sendKeys(h.paneId, ...keys),
  text: (h, text, opts) => sendText(h.paneId, text, opts),
  prompt: async (h, text) => void (await prompt(h.paneId, text, { wait: false })),
  async focus(h, env = process.env) {
    await focusWorkspace(h.workspaceId, env);
    return { attach: attachArgv(herdrSession(env)) };
  },
  close: (id) => closeWorkspace(id),
  attach(env) {
    if (env.HERDR_ENV) {
      console.log(`already inside herdr, not attaching; from outside it run: herdr --session ${herdrSession(env)}`);
      return Promise.resolve(0);
    }
    return runForeground('herdr', attachArgv(herdrSession(env)).slice(1), { env: cleanEnv(env), notFound: HERDR_INSTALL });
  },
};
