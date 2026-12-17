import fsp from 'node:fs/promises';
import path from 'node:path';
import { Client } from 'basic-ftp';
import { couldContain, inScope } from './local.js';
import { SftpClient } from './sftp.js';

const posix = path.posix;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTCONN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/** The connection failed or dropped, as opposed to the server refusing one command. */
export function isConnectionError(err) {
  if (NETWORK_CODES.has(err.code)) return true;
  if (err.code === 421 || err.code === 425 || err.code === 426) return true;
  return /timeout|timed out|closed|FIN packet|socket hang up|control socket|not connected|no response/i.test(err.message || '');
}

/** Errors worth reconnecting and retrying for (dropped/idle connections, busy server). */
function isTransient(err, client) {
  return Boolean(client?.closed) || isConnectionError(err);
}

/**
 * The server answered with a refusal such as "no such directory" or
 * "permission denied". Servers disagree on the code (550, 450, 451…), so take
 * any 45x/5xx reply that is not about the connection itself.
 */
function isRefusal(err) {
  return typeof err.code === 'number' && err.code >= 450 && ![421, 425, 426].includes(err.code);
}

/** Remote names we refuse to write locally (path traversal from a hostile server). */
function isSafeName(name) {
  return name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

/**
 * A small pool of FTP connections. basic-ftp runs one command at a time per
 * connection, so parallel transfers need several connections. Connections are
 * opened lazily, reconnected when the server drops them, and closed when idle.
 */
export class FtpPool {
  constructor(cfg, { verbose = false, idleMs = 15000 } = {}) {
    this.cfg = cfg;
    this.verbose = verbose;
    this.idleMs = idleMs;
    this.slots = Array.from({ length: cfg.concurrency }, () => ({ client: null, busy: false }));
    this.waiters = [];
    this.idleTimer = null;
    /** Absolute remote root; known after the first connection. */
    this.root = null;
    /** Remote directories we know exist, to skip MKD/CWD round trips. */
    this.knownDirs = new Set();
  }

  async connect(slot) {
    const { cfg } = this;
    const sftp = cfg.protocol === 'sftp';
    const client = sftp ? new SftpClient(cfg.timeout, { verbose: this.verbose }) : new Client(cfg.timeout);
    if (!sftp) client.ftp.verbose = this.verbose;
    try {
      if (sftp) {
        await client.access(cfg);
      } else {
        await client.access({
          host: cfg.host,
          port: cfg.port,
          user: cfg.user,
          password: cfg.password,
          secure: cfg.secure,
          secureOptions: cfg.secure ? { rejectUnauthorized: !cfg.allowSelfSigned } : undefined,
        });
      }
      if (this.root === null) {
        this.root = cfg.remoteDir.startsWith('/')
          ? cfg.remoteDir
          : posix.join(await client.pwd(), cfg.remoteDir);
      }
    } catch (err) {
      client.close();
      if (err.code === 530 && !sftp) err.message = `Login failed for ${cfg.user}@${cfg.host}: ${err.message}`;
      if (/SELF_SIGNED|UNABLE_TO_VERIFY|CERT_/.test(err.code ?? '')) {
        err.message += '. If you trust this server, set "allowSelfSigned": true in the config.';
      }
      throw err;
    }
    slot.client = client;
  }

  acquire() {
    clearTimeout(this.idleTimer);
    const free = this.slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      return Promise.resolve(free);
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(slot) {
    const next = this.waiters.shift();
    if (next) {
      next(slot);
      return;
    }
    slot.busy = false;
    if (this.slots.every((s) => !s.busy)) {
      this.idleTimer = setTimeout(() => this.closeIdle(), this.idleMs);
      this.idleTimer.unref();
    }
  }

  /** Run `fn(client)` on a free connection, reconnecting and retrying on dropped connections. */
  async run(fn) {
    const slot = await this.acquire();
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          if (!slot.client || slot.client.closed) await this.connect(slot);
          return await fn(slot.client);
        } catch (err) {
          if (attempt >= 3 || !isTransient(err, slot.client)) throw err;
          slot.client?.close();
          slot.client = null;
          await sleep(400 * attempt);
        }
      }
    } finally {
      this.release(slot);
    }
  }

  closeIdle() {
    for (const slot of this.slots) {
      if (!slot.busy && slot.client) {
        slot.client.close();
        slot.client = null;
      }
    }
  }

  close() {
    clearTimeout(this.idleTimer);
    for (const slot of this.slots) {
      slot.client?.close();
      slot.client = null;
    }
  }

  /** Absolute remote path for a path relative to the sync root. Only valid inside run(). */
  abs(rel) {
    return rel ? posix.join(this.root, rel) : this.root;
  }

  async ensureDir(client, dir) {
    if (dir === '/' || this.knownDirs.has(dir)) return;
    await client.ensureDir(dir);
    for (let d = dir; d !== '/' && d !== '.' && !this.knownDirs.has(d); d = posix.dirname(d)) {
      this.knownDirs.add(d);
    }
  }

  /** Do we know that this directory (relative to the root) exists on the server? */
  hasDir(rel) {
    return this.root !== null && this.knownDirs.has(this.abs(rel));
  }

  forgetDir(dir) {
    for (const d of this.knownDirs) {
      if (d === dir || d.startsWith(`${dir}/`)) this.knownDirs.delete(d);
    }
  }

  /**
   * List one directory by absolute path, for browsing. Folders (including
   * links, which may point to folders) first, then the number of files.
   */
  listDir(dir) {
    return this.run(async (client) => {
      const entries = await client.list(dir);
      const folders = [];
      const files = [];
      for (const entry of entries) {
        if (!isSafeName(entry.name)) continue;
        if (entry.isDirectory || entry.isSymbolicLink) {
          folders.push({ name: entry.name, link: Boolean(entry.isSymbolicLink), maybe: !entry.isDirectory });
        } else if (entry.isFile) {
          files.push(entry.name);
        }
      }
      folders.sort((a, b) => a.name.localeCompare(b.name));
      files.sort((a, b) => a.localeCompare(b));
      return { folders, files };
    });
  }

  /** Check that we can log in and reach the remote directory. */
  info() {
    return this.run(async (client) => {
      const exists = await this.dirExists(client, this.root);
      const transport = this.cfg.protocol === 'sftp' ? 'SSH' : client.ftp.hasTLS ? 'TLS' : null;
      return { root: this.root, exists, transport };
    });
  }

  async dirExists(client, dir) {
    try {
      await client.cd(dir);
      return true;
    } catch (err) {
      if (isRefusal(err)) return false;
      throw err;
    }
  }

  upload(localAbs, rel) {
    return this.run(async (client) => {
      const remote = this.abs(rel);
      const dir = posix.dirname(remote);
      await this.ensureDir(client, dir);
      try {
        await client.uploadFrom(localAbs, remote);
      } catch (err) {
        if (!isRefusal(err)) throw err;
        // The directory may have been removed behind our back: recreate and try once more.
        this.forgetDir(dir);
        await this.ensureDir(client, dir);
        await client.uploadFrom(localAbs, remote);
      }
    });
  }

  /** Download to a temp file first so a dropped connection never leaves a half-written file. */
  download(rel, localAbs) {
    return this.run(async (client) => {
      await fsp.mkdir(path.dirname(localAbs), { recursive: true });
      const tmp = `${localAbs}.ftpsync-tmp`;
      try {
        await client.downloadTo(tmp, this.abs(rel));
        await fsp.rename(tmp, localAbs);
      } catch (err) {
        await fsp.rm(tmp, { force: true });
        throw err;
      }
    });
  }

  remove(rel) {
    return this.run((client) => client.remove(this.abs(rel), true));
  }

  mkdir(rel) {
    return this.run((client) => this.ensureDir(client, this.abs(rel)));
  }

  /** Remove a directory only if it is empty. Returns false if the server refused. */
  removeEmptyDir(rel) {
    if (!rel) return Promise.resolve(false);
    return this.run(async (client) => {
      const remote = this.abs(rel);
      try {
        await client.removeEmptyDir(remote);
        this.forgetDir(remote);
        return true;
      } catch (err) {
        if (isRefusal(err)) return false;
        throw err;
      }
    });
  }

  /**
   * Recursively list the remote root.
   * Returns { files: Map<rel, { size, time }>, missing, unreadable } where
   * `time` is the server's modification time (precise with MLSD, minute-level
   * with LIST), `missing` means the root does not exist and `unreadable` lists
   * subdirectories the server refused to list.
   */
  async listAll(isIgnored, scope) {
    const files = new Map();
    const unreadable = [];
    let missing = false;

    const walk = async (rel) => {
      let entries;
      try {
        entries = await this.run((client) => client.list(this.abs(rel)));
      } catch (err) {
        if (!isRefusal(err)) throw err;
        if (rel !== '') {
          unreadable.push(rel);
          return;
        }
        if (await this.run((client) => this.dirExists(client, this.abs('')))) throw err;
        missing = true;
        return;
      }
      const subdirs = [];
      for (const entry of entries) {
        if (!isSafeName(entry.name)) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (isIgnored(childRel, Boolean(entry.isDirectory))) continue;
        if (entry.isDirectory && entry.isSymbolicLink) continue; // no loops through links
        if (entry.isDirectory) {
          this.knownDirs.add(this.abs(childRel));
          if (couldContain(scope, childRel)) subdirs.push(childRel);
        } else if (entry.isFile && inScope(scope, childRel)) {
          files.set(childRel, {
            size: entry.size,
            time: entry.modifiedAt ? entry.modifiedAt.toISOString() : entry.rawModifiedAt || '',
            // Only MLSD gives a reliable (UTC, to the second) timestamp.
            mtimeMs: entry.modifiedAt?.getTime(),
          });
        }
      }
      await Promise.all(subdirs.map(walk));
    };

    await walk('');
    return { files, missing, unreadable };
  }
}
