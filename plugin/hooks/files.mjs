// The hook reads only files no other user could have written. Plain ESM; no imports from dist/.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

// A regular file owned by `uid` that neither group nor others may write.
export function privateFile(st, uid) {
  return st.isFile() && st.uid === uid && (st.mode & 0o022) === 0;
}

// O_NONBLOCK: a FIFO left at the path must not hang the session before fstat refuses it.
export function readPrivateJson(file, uid = process.getuid()) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!privateFile(fstatSync(fd), uid)) return undefined;
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}
