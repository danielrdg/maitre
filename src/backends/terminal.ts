import { findBinary } from '../open-app.js';
import type { RoomBackend, TerminalHandle } from '../room-backend.js';
import { BackendError, HERDR_INSTALL } from './error.js';

// Until this backend is built, rooms need herdr: say what stands between the user and it.
const notBuilt = (): never => {
  const next = findBinary('herdr', process.env) === undefined ? HERDR_INSTALL : 'set rooms.backend to "herdr" in config.json';
  throw new BackendError('not_built', `the terminal room backend is not built yet; ${next}`);
};

export const terminalBackend: RoomBackend<TerminalHandle> = {
  kind: 'terminal',
  canRead: false,
  canType: false,
  canFocus: false,
  canStop: true,
  instance: notBuilt,
  instanceOf: notBuilt,
  sessionVar: notBuilt,
  windowOf: notBuilt,
  ready: notBuilt,
  open: notBuilt,
  list: notBuilt,
  alive: notBuilt,
  holdsAgent: notBuilt,
  panes: notBuilt,
  cwd: notBuilt,
  foreground: notBuilt,
  read: notBuilt,
  keys: notBuilt,
  text: notBuilt,
  prompt: notBuilt,
  focus: notBuilt,
  close: notBuilt,
  attach: notBuilt,
};
