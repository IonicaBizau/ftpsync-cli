import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { askHidden } from './prompt.js';
import { BUILTIN_IGNORE, DEFAULT_IGNORE, createFilter } from './ignore.js';
import { loadKeys, unlockKeys } from './sftp.js';
import { readSshConfig } from './sshconfig.js';

export const CONFIG_NAME = '.ftpsync.json';
export const STATE_NAME = '.ftpsync-state.json';
export const PASSWORD_ENV = 'FTPSYNC_PASSWORD';
export const PASSPHRASE_ENV = 'FTPSYNC_PASSPHRASE';
export const PROTOCOLS = ['ftp', 'ftps', 'sftp'];

export const DEFAULTS = {
  protocol: 'ftp',
  host: '',
  port: undefined, // 21 for FTP, 22 for SFTP, 990 for implicit FTPS
  user: undefined, // "anonymous" for FTP, your login name for SFTP
  password: undefined,
  // FTP only
  secure: false,
  allowSelfSigned: false,
  // SFTP only
  privateKey: undefined,
  passphrase: undefined,
  agent: true,
  hostFingerprint: undefined,
  strictHostKey: false,
  sshConfig: true, // read ~/.ssh/config for the host

  localDir: '.',
  remoteDir: undefined, // "/" for FTP, the login folder for SFTP
  ignore: [],
  include: [], // when not empty, only these are synced
  defaultIgnore: true,
  mode: 'instant',
  debounce: 300,
  concurrency: 2,
  deleteRemote: true,
  timeout: 30000,
};

/** Look for .ftpsync.json in `dir` and its parents. */
export function findConfig(dir) {
  let current = path.resolve(dir);
  for (;;) {
    const file = path.join(current, CONFIG_NAME);
    if (fs.existsSync(file)) return file;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function normalizeRemoteDir(dir) {
  let d = path.posix.normalize(String(dir || '/').replace(/\\/g, '/'));
  if (d === '.' || d === './') d = '';
  if (d.length > 1 && d.endsWith('/')) d = d.slice(0, -1);
  return d || '.';
}

function toInt(value, name, min) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`"${name}" must be an integer >= ${min} (got ${value})`);
  return n;
}

/**
 * Merge defaults, the config file and command-line options.
 * `opts` holds the global CLI options (config, host, port, user, secure, local, remote, concurrency).
 */
export function loadConfig(opts = {}) {
  let file = null;
  if (opts.config) {
    file = path.resolve(opts.config);
    if (!fs.existsSync(file)) throw new Error(`Config file not found: ${file}`);
  } else {
    file = findConfig(process.cwd());
  }

  let fromFile = {};
  if (file) {
    try {
      fromFile = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Could not read ${file}: ${err.message}`);
    }
  }

  return finalizeConfig(fromFile, opts, file);
}

/** Apply defaults, CLI options and validation to raw config values. */
export function finalizeConfig(fromFile, opts = {}, file = null) {
  const baseDir = file ? path.dirname(file) : process.cwd();
  const cfg = { ...DEFAULTS, ...fromFile };

  if (opts.host) cfg.host = opts.host;
  if (opts.port) cfg.port = opts.port;
  if (opts.user) cfg.user = opts.user;
  if (opts.sftp) cfg.protocol = 'sftp';
  if (opts.implicitTls) cfg.secure = 'implicit';
  else if (opts.secure) cfg.secure = true;
  if (opts.key) cfg.privateKey = path.resolve(opts.key);
  if (opts.remote) cfg.remoteDir = opts.remote;
  if (opts.concurrency) cfg.concurrency = opts.concurrency;

  // "host" may be a URL: sftp://user@example.com:2222/path
  if (/^[a-z]+:\/\//i.test(cfg.host)) {
    const url = new URL(cfg.host);
    cfg.protocol = url.protocol.slice(0, -1).toLowerCase();
    cfg.host = url.hostname;
    if (url.port && !opts.port && fromFile.port === undefined) cfg.port = url.port;
    if (url.username && !opts.user && fromFile.user === undefined) cfg.user = decodeURIComponent(url.username);
    if (url.pathname && url.pathname !== '/' && !opts.remote && fromFile.remoteDir === undefined) {
      cfg.remoteDir = decodeURIComponent(url.pathname);
    }
  }
  cfg.protocol = String(cfg.protocol).toLowerCase();
  if (!PROTOCOLS.includes(cfg.protocol)) {
    throw new Error(`"protocol" must be one of ${PROTOCOLS.join(', ')} (got ${cfg.protocol})`);
  }
  if (cfg.protocol === 'ftps') {
    cfg.protocol = 'ftp';
    cfg.secure ||= true;
  }
  const sftp = cfg.protocol === 'sftp';
  if (sftp && cfg.host && cfg.sshConfig !== false) {
    // Like ssh: ~/.ssh/config can give the real host name, port, user and keys for a host.
    const ssh = readSshConfig(cfg.host);
    cfg.port ??= ssh.port;
    cfg.user ??= ssh.user;
    if (ssh.hostName && ssh.hostName !== cfg.host) cfg.connectHost = ssh.hostName;
    cfg.identityFiles = ssh.identityFiles;
    cfg.identitiesOnly = ssh.identitiesOnly;
  }
  cfg.remoteDir ??= sftp ? '.' : '/';
  cfg.port ??= sftp ? 22 : cfg.secure === 'implicit' ? 990 : 21;
  cfg.user ??= sftp ? os.userInfo().username : 'anonymous';

  cfg.port = toInt(cfg.port, 'port', 1);
  cfg.concurrency = toInt(cfg.concurrency, 'concurrency', 1);
  cfg.debounce = toInt(cfg.debounce, 'debounce', 0);
  cfg.timeout = toInt(cfg.timeout, 'timeout', 0);
  if (!['instant', 'manual'].includes(cfg.mode)) {
    throw new Error(`"mode" must be "instant" or "manual" (got ${cfg.mode})`);
  }
  if (!Array.isArray(cfg.ignore)) throw new Error('"ignore" must be an array of patterns');
  if (!Array.isArray(cfg.include)) throw new Error('"include" must be an array of patterns');

  cfg.file = file;
  cfg.baseDir = baseDir;
  // --local is relative to where you run the command, "localDir" to the config file.
  cfg.localRoot = opts.local ? path.resolve(opts.local) : path.resolve(baseDir, cfg.localDir);
  cfg.remoteDir = normalizeRemoteDir(cfg.remoteDir);
  cfg.stateFile = path.join(file ? baseDir : cfg.localRoot, STATE_NAME);

  const extra = [];
  // A config file with a custom name that lives inside the synced folder must never be uploaded.
  if (file) {
    const rel = path.relative(cfg.localRoot, file);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) extra.push('/' + rel.split(path.sep).join('/'));
  }
  cfg.isIgnored = createFilter({
    ignore: [...BUILTIN_IGNORE, ...(cfg.defaultIgnore === false ? [] : DEFAULT_IGNORE), ...cfg.ignore, ...extra],
    include: cfg.include,
  });

  const scheme = sftp ? 'sftp' : cfg.secure ? 'ftps' : 'ftp';
  const defaultPort = sftp ? 22 : cfg.secure === 'implicit' ? 990 : 21;
  const port = cfg.port === defaultPort ? '' : `:${cfg.port}`;
  // A relative remoteDir is resolved against the login directory once connected.
  const remote = cfg.remoteDir.startsWith('/')
    ? cfg.remoteDir
    : cfg.remoteDir === '.' ? '/~' : `/~/${cfg.remoteDir}`;
  cfg.target = `${scheme}://${cfg.user}@${cfg.host}${port}${remote}`;
  return cfg;
}

export function requireHost(cfg) {
  if (!cfg.host) {
    throw new Error(
      `No server configured. Run "ftpsync init" to create ${CONFIG_NAME}, or pass --host.`,
    );
  }
  if (!fs.existsSync(cfg.localRoot) || !fs.statSync(cfg.localRoot).isDirectory()) {
    throw new Error(`Local directory does not exist: ${cfg.localRoot}`);
  }
}

/**
 * Credentials: the password from the config, FTPSYNC_PASSWORD or a prompt.
 * For SFTP, ssh-agent and SSH keys come first, and the password is only
 * asked for when there is nothing else to log in with.
 */
export async function resolvePassword(cfg) {
  if (cfg.password == null && process.env[PASSWORD_ENV] != null) cfg.password = process.env[PASSWORD_ENV];
  if (cfg.protocol === 'sftp') return resolveSshCredentials(cfg);
  if (cfg.password != null) return;
  if (cfg.user === 'anonymous') {
    cfg.password = 'anonymous@';
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error(`No password for ${cfg.user}@${cfg.host}. Set ${PASSWORD_ENV} or "password" in ${CONFIG_NAME}.`);
  }
  cfg.password = await askHidden(`Password for ${cfg.user}@${cfg.host}:`);
}

async function resolveSshCredentials(cfg) {
  if (cfg.passphrase == null && process.env[PASSPHRASE_ENV] != null) cfg.passphrase = process.env[PASSPHRASE_ENV];
  const { keys, locked } = loadKeys(cfg);
  // Keys with a passphrase: use them through ssh-agent (loading them from the
  // macOS Keychain if that is where the passphrase is), or ask for it, like ssh.
  cfg.sshKeys = [...keys, ...(await unlockKeys(cfg, locked, { ask: process.stdin.isTTY ? askHidden : null }))];
  const agent = cfg.agent !== false && Boolean(process.env.SSH_AUTH_SOCK);
  if (cfg.sshKeys.length || agent || cfg.password != null) return;
  if (!process.stdin.isTTY) {
    throw new Error(
      `No way to log in to ${cfg.user}@${cfg.host}: no ssh-agent, no usable key in ~/.ssh, no password. ` +
        `Set "privateKey", ${PASSPHRASE_ENV}, ${PASSWORD_ENV} or "password".`,
    );
  }
  cfg.password = await askHidden(`Password for ${cfg.user}@${cfg.host}:`);
}
