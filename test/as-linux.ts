// For the test files of Linux behaviour (systemd, GNOME, notify-send, a display variable) that is told apart
// by process.platform: on macOS this process, and every node it spawns, says it is Linux. Import it first.
// macOS's own branches are tested by passing the platform in. Windows paths and PATHEXT cannot be faked.
export const REAL_PLATFORM = process.platform;

if (process.platform === 'darwin') {
  const fake = "Object.defineProperty(process,'platform',{value:'linux'})";
  process.env.NODE_OPTIONS = `--import data:text/javascript,${encodeURIComponent(fake)}`;
  Object.defineProperty(process, 'platform', { value: 'linux' });
}

// For a sandbox that builds a child's environment from nothing.
export const CHILD_ENV: NodeJS.ProcessEnv = process.env.NODE_OPTIONS === undefined || REAL_PLATFORM !== 'darwin' ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS };
