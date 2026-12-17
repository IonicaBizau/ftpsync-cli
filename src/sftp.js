import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import ssh2 from 'ssh2';
import { c, log } from './log.js';
import { expandIdentityFile } from './sshconfig.js';

const { Client: SshClient, OpenSSHAgent, utils } = ssh2;
const posix = path.posix;

/* -------------------------------------------------------------- host keys */

export function fingerprint(keyBlob) {
  return `SHA256:${crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '')}`;
}

function hostPatternMatches(patterns, names) {
  if (patterns.startsWith('|1|')) {
    // Hashed entry: |1|base64(salt)|base64(HMAC-SHA1(salt, host))
    const [, , salt, hash] = patterns.split('|');
    return names.some(
      (name) => crypto.createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash,
    );
  }
  let matched = false;
  for (let pattern of patterns.split(',')) {
    const negated = pattern.startsWith('!');
    if (negated) pattern = pattern.slice(1);
    const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    if (names.some((name) => new RegExp(`^${source}$`, 'i').test(name))) {
      if (negated) return false;
      matched = true;
    }
  }
  return matched;
}

/** Entries for host:port in the user's and the system's known_hosts files. */
function knownHostEntries(host, port) {
  const names = port === 22 ? [host] : [`[${host}]:${port}`];
  const files = [path.join(os.homedir(), '.ssh', 'known_hosts'), '/etc/ssh/ssh_known_hosts'];
  const entries = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const parts = line.split(/\s+/);
      const marker = parts[0].startsWith('@') ? parts.shift() : null;
      const [patterns, type, key] = parts;
      if (key && hostPatternMatches(patterns, names)) entries.push({ marker, type, key });
    }
  }
  return entries;
}

const warnedHosts = new Set();

/**
 * Check the server's key like OpenSSH does: a key listed in known_hosts (or
 * the configured "hostFingerprint") is accepted; a different key of the same
 * type is refused, since someone may be intercepting the connection.
 */
export function verifyHostKey(cfg, keyBlob) {
  const parsed = utils.parseKey(keyBlob);
  const type = parsed instanceof Error ? null : parsed.type;
  const fp = fingerprint(keyBlob);
  cfg.seenHostKey = { fingerprint: fp, known: false };
  const host = cfg.connectHost ?? cfg.host;
  const where = cfg.port === 22 ? host : `[${host}]:${cfg.port}`;

  if (cfg.hostFingerprint) {
    const expected = cfg.hostFingerprint.startsWith('SHA256:') ? cfg.hostFingerprint : `SHA256:${cfg.hostFingerprint}`;
    if (expected.replace(/=+$/, '') === fp) {
      cfg.seenHostKey.known = true;
      return { ok: true };
    }
    return { ok: false, message: `Host key for ${where} is ${fp}, but "hostFingerprint" says ${expected}. Refusing to connect.` };
  }

  const b64 = keyBlob.toString('base64');
  const entries = knownHostEntries(host, cfg.port);
  if (entries.some((e) => e.marker === '@revoked' && e.key === b64)) {
    return { ok: false, message: `The host key of ${where} (${fp}) is marked as revoked in known_hosts.` };
  }
  const plain = entries.filter((e) => !e.marker);
  if (plain.some((e) => e.key === b64)) {
    cfg.seenHostKey.known = true;
    return { ok: true };
  }
  if (plain.some((e) => e.type === type)) {
    return {
      ok: false,
      message:
        `HOST KEY MISMATCH for ${where}: the server's ${type} key (${fp}) is not the one in known_hosts. ` +
        'Someone could be intercepting the connection, or the server was reinstalled. ' +
        `If you are sure the new key is right, run: ssh-keygen -R "${where}" and connect once with ssh.`,
    };
  }

  if (cfg.strictHostKey) {
    return {
      ok: false,
      message: `${where} is not in known_hosts (key ${fp}). Connect once with ssh, or set "hostFingerprint": "${fp}".`,
    };
  }
  if (!warnedHosts.has(where) && !cfg.quietHostKey) {
    warnedHosts.add(where);
    log.warn(`${where} is not in ~/.ssh/known_hosts; its key is ${fp}. Set "hostFingerprint" in the config to pin it.`);
  }
  return { ok: true };
}

/* ------------------------------------------------------------ credentials */

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa'];

function expandHome(file) {
  return file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : path.resolve(file);
}

const tilde = (file) => (file.startsWith(os.homedir()) ? `~${file.slice(os.homedir().length)}` : file);

/** The public key stored in the clear inside an OpenSSH private key file, even an encrypted one. */
function publicBlobOf(file, text) {
  try {
    return fs.readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/)[1] ?? null;
  } catch {
    // no .pub next to it
  }
  const m = text.match(/-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END/);
  if (!m) return null;
  try {
    const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    let pos = 'openssh-key-v1\0'.length;
    const str = () => {
      const len = buf.readUInt32BE(pos);
      const out = buf.subarray(pos + 4, pos + 4 + len);
      pos += 4 + len;
      return out;
    };
    str(); // cipher
    str(); // kdf
    str(); // kdf options
    pos += 4; // number of keys
    return str().toString('base64');
  } catch {
    return null;
  }
}

/** The key files to try: "privateKey", else IdentityFile from ~/.ssh/config, else the usual ones. */
function keyFiles(cfg) {
  if (cfg.privateKey) return [expandHome(cfg.privateKey)];
  const files = cfg.identityFiles?.length
    ? cfg.identityFiles.map((f) => expandIdentityFile(f, { host: cfg.connectHost ?? cfg.host, user: cfg.user }))
    : DEFAULT_KEYS.map((name) => path.join(os.homedir(), '.ssh', name));
  return [...new Set(files)].filter((f) => fs.existsSync(f));
}

/**
 * Load private keys. Returns { keys: [{ file, key, passphrase }], locked:
 * [{ file, key, pub }] } where `locked` are keys that need a passphrase.
 */
export function loadKeys(cfg) {
  const explicit = Boolean(cfg.privateKey);
  const keys = [];
  const locked = [];
  for (const file of keyFiles(cfg)) {
    let key;
    try {
      key = fs.readFileSync(file);
    } catch (err) {
      if (explicit) throw new Error(`Could not read private key ${file}: ${err.message}`);
      continue;
    }
    const parsed = utils.parseKey(key, cfg.passphrase);
    if (parsed instanceof Error) {
      if (/encrypted|passphrase|decrypt|bad/i.test(parsed.message) || !cfg.passphrase) {
        locked.push({ file, key, pub: publicBlobOf(file, key.toString('utf8')), explicit });
        continue;
      }
      if (explicit) throw new Error(`Could not use private key ${file}: ${parsed.message}`);
      continue;
    }
    keys.push({ file, key, passphrase: cfg.passphrase });
  }
  if (explicit && !keys.length && !locked.length) throw new Error(`Could not use private key ${cfg.privateKey}`);
  return { keys, locked };
}

function agentKeys(sock) {
  return new Promise((resolve) => {
    new OpenSSHAgent(sock).getIdentities((err, ids) => {
      if (err) return resolve(new Set());
      resolve(new Set(ids.map((k) => k.getPublicSSH().toString('base64'))));
    });
  });
}

/** macOS: put the keys whose passphrase is in the Keychain into ssh-agent (what "UseKeychain yes" gives ssh). */
function loadFromKeychain() {
  return new Promise((resolve) => {
    const child = execFile(
      '/usr/bin/ssh-add',
      ['--apple-load-keychain', '-q'],
      { timeout: 10000, env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never', DISPLAY: '' } },
      () => resolve(),
    );
    child.stdin?.end();
  });
}

/**
 * Make keys that have a passphrase usable, the way ssh does: a key already in
 * ssh-agent needs nothing; on macOS, keys whose passphrase is in the Keychain
 * are loaded into the agent; otherwise ask for the passphrase (when `ask` is
 * given). Returns the keys unlocked by passphrase; keys still locked are kept
 * in cfg.lockedKeys for the error message.
 */
export async function unlockKeys(cfg, locked, { ask } = {}) {
  cfg.lockedKeys = [];
  if (!locked.length) return [];
  const sock = cfg.agent === false ? null : process.env.SSH_AUTH_SOCK;
  let pending = locked;
  if (sock) {
    const inAgent = (ids) => (k) => !(k.pub && ids.has(k.pub));
    pending = pending.filter(inAgent(await agentKeys(sock)));
    if (pending.length && process.platform === 'darwin' && fs.existsSync('/usr/bin/ssh-add')) {
      await loadFromKeychain();
      const before = pending.length;
      pending = pending.filter(inAgent(await agentKeys(sock)));
      if (pending.length < before) log.line(c.gray('loaded your key from the macOS Keychain into ssh-agent'));
    }
  }

  const unlocked = [];
  for (const k of pending) {
    if (!ask) {
      if (k.explicit) throw new Error(`${k.file} has a passphrase. Set FTPSYNC_PASSPHRASE, or add the key to ssh-agent (ssh-add ${tilde(k.file)}).`);
      cfg.lockedKeys.push(k.file);
      continue;
    }
    let ok = false;
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      const passphrase = await ask(`Passphrase for ${tilde(k.file)}${attempt ? '' : c.gray(' (empty: skip this key)')}:`);
      if (!passphrase) break;
      const parsed = utils.parseKey(k.key, passphrase);
      if (parsed instanceof Error) {
        log.error('wrong passphrase');
        continue;
      }
      unlocked.push({ file: k.file, key: k.key, passphrase });
      ok = true;
    }
    if (!ok) cfg.lockedKeys.push(k.file);
  }
  return unlocked;
}

function authMethods(cfg) {
  const methods = [];
  const agent = cfg.agent === false ? null : process.env.SSH_AUTH_SOCK;
  if (agent) methods.push({ type: 'agent', username: cfg.user, agent });
  for (const { key, passphrase } of cfg.sshKeys ?? []) {
    methods.push({ type: 'publickey', username: cfg.user, key, passphrase });
  }
  if (cfg.password != null) {
    methods.push({ type: 'password', username: cfg.user, password: cfg.password });
    methods.push({
      type: 'keyboard-interactive',
      username: cfg.user,
      prompt: (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => cfg.password)),
    });
  }
  return methods;
}

function describeAuth(cfg) {
  const tried = [];
  if (cfg.agent !== false && process.env.SSH_AUTH_SOCK) tried.push('ssh-agent');
  for (const { file } of cfg.sshKeys ?? []) tried.push(file.replace(os.homedir(), '~'));
  if (cfg.password != null) tried.push('password');
  const skipped = cfg.lockedKeys?.length ? `; skipped ${cfg.lockedKeys.map(tilde).join(', ')}: passphrase needed` : '';
  return (tried.length ? tried.join(', ') : 'nothing (no agent, key or password)') + skipped;
}

/* ----------------------------------------------------------------- client */

const isDirectory = (mode) => (mode & 0o170000) === 0o040000;
const isRegularFile = (mode) => (mode & 0o170000) === 0o100000;

/** SFTP status errors (no such file, permission denied…) become "refusals" like FTP's 550. */
function wrap(err, what) {
  if (typeof err.code === 'number') {
    const wrapped = new Error(`${what}: ${err.message}`);
    wrapped.code = 550;
    wrapped.sftpCode = err.code;
    return wrapped;
  }
  return err;
}

/**
 * An SFTP client with the subset of basic-ftp's Client API that FtpPool uses,
 * so FTP and SFTP share the pool, retries and sync logic.
 */
export class SftpClient {
  constructor(timeout, { verbose = false } = {}) {
    this.timeout = timeout;
    this.verbose = verbose;
    this.conn = null;
    this.sftp = null;
    this.isClosed = true;
  }

  get closed() {
    return this.isClosed;
  }

  access(cfg) {
    return new Promise((resolve, reject) => {
      const conn = new SshClient();
      let hostError = null;
      let ready = false;
      this.conn = conn;

      conn.on('ready', () => {
        conn.sftp((err, sftp) => {
          if (err) {
            conn.end();
            reject(err);
            return;
          }
          ready = true;
          this.sftp = sftp;
          this.isClosed = false;
          sftp.on('close', () => (this.isClosed = true));
          resolve();
        });
      });
      conn.on('error', (err) => {
        this.isClosed = true;
        if (ready) return; // in-flight operations get their own errors
        if (hostError) {
          reject(hostError);
        } else if (err.level === 'client-authentication') {
          const login = new Error(`Login failed for ${cfg.user}@${cfg.host} (tried ${describeAuth(cfg)})`);
          login.code = 530;
          reject(login);
        } else {
          reject(err);
        }
      });
      conn.on('close', () => {
        this.isClosed = true;
        if (!ready) reject(hostError ?? new Error(`Connection to ${cfg.host} closed during login`));
      });

      conn.connect({
        host: cfg.connectHost ?? cfg.host,
        port: cfg.port,
        username: cfg.user,
        readyTimeout: cfg.timeout || 30000,
        keepaliveInterval: 15000,
        authHandler: authMethods(cfg),
        hostVerifier: (key) => {
          const result = verifyHostKey(cfg, key);
          if (!result.ok) hostError = new Error(result.message);
          return result.ok;
        },
        debug: this.verbose ? (msg) => console.log(msg) : undefined,
      });
    });
  }

  close() {
    this.isClosed = true;
    this.conn?.end();
    this.conn = null;
    this.sftp = null;
  }

  call(method, ...args) {
    if (!this.sftp || this.isClosed) return Promise.reject(new Error('SFTP connection closed'));
    return new Promise((resolve, reject) => {
      this.sftp[method](...args, (err, value) => (err ? reject(wrap(err, `${method} ${args[0]}`)) : resolve(value)));
    });
  }

  pwd() {
    return this.call('realpath', '.');
  }

  async isDir(dir) {
    try {
      return (await this.call('stat', dir)).isDirectory();
    } catch (err) {
      if (err.code === 550) return false;
      throw err;
    }
  }

  async cd(dir) {
    if (!(await this.isDir(dir))) {
      const err = new Error(`${dir}: no such directory`);
      err.code = 550;
      throw err;
    }
  }

  async ensureDir(dir) {
    if (dir === '/' || dir === '.' || (await this.isDir(dir))) return;
    await this.ensureDir(posix.dirname(dir));
    try {
      await this.call('mkdir', dir);
    } catch (err) {
      if (!(await this.isDir(dir))) throw err; // created meanwhile by another connection is fine
    }
  }

  async uploadFrom(localPath, remotePath) {
    if (!this.sftp || this.isClosed) throw new Error('SFTP connection closed');
    try {
      await pipeline(fs.createReadStream(localPath), this.sftp.createWriteStream(remotePath));
    } catch (err) {
      throw wrap(err, `upload ${remotePath}`);
    }
  }

  async downloadTo(localPath, remotePath) {
    if (!this.sftp || this.isClosed) throw new Error('SFTP connection closed');
    try {
      await pipeline(this.sftp.createReadStream(remotePath), fs.createWriteStream(localPath));
    } catch (err) {
      throw wrap(err, `download ${remotePath}`);
    }
  }

  async remove(remotePath, ignoreErrors = false) {
    try {
      await this.call('unlink', remotePath);
    } catch (err) {
      if (!(ignoreErrors && err.code === 550)) throw err;
    }
  }

  removeEmptyDir(remotePath) {
    return this.call('rmdir', remotePath);
  }

  async list(dir) {
    const entries = await this.call('readdir', dir);
    return Promise.all(
      entries.map(async ({ filename, attrs }) => {
        let target = attrs;
        const isLink = (attrs.mode & 0o170000) === 0o120000;
        if (isLink) {
          // Follow symlinks so linked folders (e.g. public_html) can be browsed.
          target = await this.call('stat', posix.join(dir, filename)).catch(() => attrs);
        }
        const modifiedAt = new Date(target.mtime * 1000);
        return {
          name: filename,
          size: target.size,
          isDirectory: isDirectory(target.mode),
          isFile: isRegularFile(target.mode),
          isSymbolicLink: isLink,
          modifiedAt,
          rawModifiedAt: modifiedAt.toISOString(),
        };
      }),
    );
  }
}
