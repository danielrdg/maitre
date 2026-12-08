// A module that imports nothing at runtime: herdr.ts extends this class while it loads, so it cannot live in
// room-backend.ts, which loads herdr.ts through its backends.
export class BackendError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly argv: string[] = [],
    // Killed at maître's own timeout: the call may have done its work before it was killed.
    readonly timedOut = false,
  ) {
    super(message);
    this.name = 'BackendError';
  }
}

// Here so that the other backends can say it without loading herdr.ts, which re-exports it.
export const HERDR_INSTALL = 'herdr was not found on PATH; install it from https://herdr.dev (maître is tested with 0.8.2)';
