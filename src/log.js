const colorEnabled =
  'FORCE_COLOR' in process.env || (process.stdout.isTTY && !('NO_COLOR' in process.env));

const wrap = (open, close) => (s) =>
  colorEnabled ? `\x1b[${open}m${s}\x1b[${close}m` : String(s);

export const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
};

export function fmtSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

export function fmtDuration(ms) {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function timestamp() {
  return c.gray(new Date().toTimeString().slice(0, 8));
}

/** Symbols used for operations, so push/pull/watch output looks the same. */
export const sym = {
  upload: c.green('↑'),
  download: c.cyan('↓'),
  delete: c.red('✗'),
  mkdir: c.green('+'),
  rmdir: c.red('✗'),
  conflict: c.yellow('!'),
  pending: c.yellow('~'),
  ok: c.green('✔'),
  fail: c.red('✘'),
};

export const log = {
  /** Set by watch mode so every line gets a time prefix. */
  withTime: false,
  line(...args) {
    if (this.withTime) console.log(timestamp(), ...args);
    else console.log(...args);
  },
  warn(msg) {
    this.line(`${c.yellow('warn')} ${msg}`);
  },
  error(msg) {
    if (this.withTime) console.error(timestamp(), `${c.red('error')} ${msg}`);
    else console.error(`${c.red('error')} ${msg}`);
  },
};
