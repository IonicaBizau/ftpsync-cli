import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import chokidar from 'chokidar';
import { fileMeta, toRel } from './local.js';
import { c, fmtDuration, fmtSize, log, sym } from './log.js';
import { applyOps, executePull, planPull, planPush, printPullNotes, sameLocal } from './sync.js';

const HELP = [
  ['p / Enter', 'push pending changes now'],
  ['d', 'pull changes from the server'],
  ['a', 'toggle auto push (instant / manual)'],
  ['s', 'show pending changes'],
  ['r', 'rescan the folder for changes'],
  ['c', 'clear pending changes (they are found again by r or the next start)'],
  ['q', 'quit'],
];

/**
 * Watches the local folder and pushes changes to the server, either right
 * away (instant mode, debounced) or when you ask for it (manual mode).
 */
export class Watcher {
  constructor(ctx, { mode, debounce, poll = 0, initial = true }) {
    this.ctx = ctx;
    this.mode = mode;
    this.debounce = debounce;
    this.poll = poll;
    this.initial = initial;
    /** rel -> 'upload' | 'delete' | 'mkdir' | 'rmdir'; the latest event wins. */
    this.queue = new Map();
    this.chain = Promise.resolve();
    this.flushTimer = null;
    this.retryTimer = null;
    this.pollTimer = null;
    this.quitArmed = false;
    this.stopping = false;
  }

  get canDelete() {
    return this.ctx.cfg.deleteRemote !== false;
  }

  async start() {
    const { ctx } = this;
    log.line(`${c.bold('ftpsync')} ${ctx.localRoot} ${c.gray('→')} ${ctx.cfg.target}`);

    const info = await ctx.pool.info();
    log.line(`${sym.ok} connected${info.transport ? ` (${info.transport})` : ''}${info.exists ? '' : c.gray(`, ${info.root} will be created`)}`);
    log.withTime = true;

    this.fsw = chokidar.watch(ctx.localRoot, {
      ignoreInitial: true,
      // Without stats the path may be a folder: let it through, files are checked again below.
      ignored: (abs, stats) => ctx.isIgnored(toRel(ctx.localRoot, abs), stats ? stats.isDirectory() : true),
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    });
    this.fsw
      .on('add', (abs, stats) => this.onFile(abs, stats))
      .on('change', (abs, stats) => this.onFile(abs, stats))
      .on('unlink', (abs) => this.enqueue(toRel(ctx.localRoot, abs), 'delete'))
      .on('addDir', (abs) => {
        // A folder walked only because something inside it is whitelisted is not created by itself.
        const rel = toRel(ctx.localRoot, abs);
        if (!ctx.isIgnored(rel)) this.enqueue(rel, 'mkdir');
      })
      .on('unlinkDir', (abs) => this.enqueue(toRel(ctx.localRoot, abs), 'rmdir'))
      .on('error', (err) => log.error(`watcher: ${err.message}`));
    await new Promise((resolve) => this.fsw.once('ready', resolve));

    // Scan after the watcher is ready, so nothing changed in between is missed.
    if (this.initial) await this.exclusive(() => this.rescan({ startup: true }));

    this.setupInput();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => this.stop());
    if (process.platform !== 'win32') process.on('SIGUSR2', () => this.flush(true));

    if (this.poll > 0) {
      this.pollTimer = setInterval(() => this.pull({ quiet: true }), this.poll * 1000);
    }

    this.printMode();
    if (this.queue.size) {
      if (this.mode === 'instant') this.flush();
      else this.printPending();
    }
  }

  printMode() {
    const mode = this.mode === 'instant' ? c.green('instant') : c.yellow('manual');
    const keys = this.interactive
      ? c.gray(`  [p] push  [d] pull  [a] auto  [s] status  [h] help  [q] quit`)
      : '';
    const poll = this.poll > 0 ? c.gray(`  pulling every ${this.poll}s`) : '';
    log.line(`watching in ${mode} mode${poll}${keys}`);
  }

  /* --------------------------------------------------------------- queue */

  async onFile(abs, stats) {
    const rel = toRel(this.ctx.localRoot, abs);
    if (this.ctx.isIgnored(rel)) return;
    if (!stats) stats = await fs.promises.stat(abs).catch(() => null);
    // Skip events for files that match what we last synced (e.g. files we just pulled).
    if (stats && sameLocal(this.ctx.state.get(rel), fileMeta(stats))) {
      if (this.queue.get(rel) === 'upload') this.queue.delete(rel);
      return;
    }
    this.enqueue(rel, 'upload');
  }

  enqueue(rel, type) {
    if (!rel || rel.startsWith('..')) return;
    const { state } = this.ctx;

    if (type === 'delete' || type === 'rmdir') {
      // Already covered by a pending removal of a parent folder.
      for (let d = path.posix.dirname(rel); d !== '.'; d = path.posix.dirname(d)) {
        if (this.queue.get(d) === 'rmdir') return;
      }
      let known = state.has(rel);
      if (type === 'rmdir') {
        // A folder created and deleted before it ever reached the server: nothing to do.
        known = this.queue.get(rel) !== 'mkdir' || state.keysUnder(rel).length > 0;
        for (const key of this.queue.keys()) if (key.startsWith(`${rel}/`)) this.queue.delete(key);
      }
      if (!known || !this.canDelete) {
        // Never synced (or deletions are off): nothing to do remotely.
        this.queue.delete(rel);
        return;
      }
    }

    this.queue.set(rel, type);
    this.quitArmed = false;
    if (this.mode === 'instant') {
      this.scheduleFlush();
    } else {
      const label = { upload: 'changed', delete: 'deleted', mkdir: 'new folder', rmdir: 'folder deleted' }[type];
      log.line(`${sym.pending} ${rel}${type.endsWith('dir') ? '/' : ''} ${c.gray(`${label} · ${this.queue.size} pending`)}`);
    }
  }

  scheduleFlush(delay = this.debounce) {
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), delay);
  }

  /** Run tasks one at a time so pushes and pulls never overlap. */
  exclusive(task) {
    this.chain = this.chain.then(task).catch((err) => log.error(err.message));
    return this.chain;
  }

  flush(explicit = false) {
    clearTimeout(this.flushTimer);
    clearTimeout(this.retryTimer);
    return this.exclusive(async () => {
      if (!this.queue.size) {
        if (explicit) log.line(c.gray('nothing to push'));
        return;
      }
      const ops = [...this.queue].map(([rel, type]) => ({ rel, type }));
      this.queue.clear();
      const started = Date.now();
      const result = await applyOps(this.ctx, ops);
      this.ctx.state.save();

      for (const failed of result.failed) {
        if (!this.queue.has(failed.rel)) this.queue.set(failed.rel, failed.type);
      }
      if (result.done) {
        const size = result.bytes ? `, ${fmtSize(result.bytes)}` : '';
        log.line(`${sym.ok} pushed ${result.done} change${result.done === 1 ? '' : 's'}${size} in ${fmtDuration(Date.now() - started)}`);
      } else if (explicit && !result.failed.length) {
        log.line(c.gray('nothing to push: the server is up to date'));
      }
      if (result.failed.length) {
        const retry = this.mode === 'instant' ? ', retrying in 10s' : ', press p to retry';
        log.warn(`${result.failed.length} change(s) failed${retry}`);
        if (this.mode === 'instant') {
          this.retryTimer = setTimeout(() => this.flush(), 10000);
        }
      }
    });
  }

  pull({ quiet = false } = {}) {
    return this.exclusive(async () => {
      if (!quiet) log.line(c.gray('checking the server for changes…'));
      const plan = await planPull(this.ctx);
      // Files waiting to be pushed must not be touched by a pull.
      plan.downloads = plan.downloads.filter(({ rel }) => !this.queue.has(rel));
      plan.adopt = plan.adopt.filter(([rel]) => !this.queue.has(rel));
      const started = Date.now();
      const result = await executePull(this.ctx, plan);
      this.ctx.state.save();
      if (result.done) {
        log.line(`${sym.ok} pulled ${result.done} file${result.done === 1 ? '' : 's'}, ${fmtSize(result.bytes)} in ${fmtDuration(Date.now() - started)}`);
      } else if (!quiet) {
        log.line(c.gray('nothing to pull: you are up to date'));
      }
      if (!quiet || plan.conflicts.length) printPullNotes(plan);
    });
  }

  /** Compare the folder with the sync state and queue whatever differs. */
  async rescan({ startup = false } = {}) {
    const firstSync = this.ctx.state.size === 0;
    if (firstSync) log.line(c.gray('first sync: comparing with the server…'));
    const plan = await planPush(this.ctx, { deletes: this.canDelete });
    for (const [rel, entry] of plan.adopt) this.ctx.state.set(rel, entry);
    for (const rel of plan.rmdirs) this.queue.set(rel, 'rmdir');
    for (const rel of plan.deletes) this.queue.set(rel, 'delete');
    for (const rel of plan.uploads) this.queue.set(rel, 'upload');
    const count = plan.uploads.length + plan.deletes.length + plan.rmdirs.length;
    if (firstSync && plan.adopt.length) {
      log.line(c.gray(`${plan.adopt.length} file(s) already on the server`));
    }
    if (startup && count) {
      log.line(`${count} change${count === 1 ? '' : 's'} to push since the last sync`);
    } else if (!startup) {
      log.line(count ? `rescan found ${count} change(s)` : c.gray('rescan: no changes'));
      if (count && this.mode === 'instant') this.flush();
    }
  }

  printPending() {
    if (!this.queue.size) {
      log.line(c.gray('no pending changes'));
      return;
    }
    log.line(`${this.queue.size} pending change${this.queue.size === 1 ? '' : 's'}:`);
    const symbols = { upload: sym.upload, delete: sym.delete, mkdir: sym.mkdir, rmdir: sym.rmdir };
    const items = [...this.queue].sort(([a], [b]) => a.localeCompare(b));
    for (const [rel, type] of items.slice(0, 50)) {
      console.log(`    ${symbols[type]} ${rel}${type.endsWith('dir') ? '/' : ''}`);
    }
    if (items.length > 50) console.log(c.gray(`    … and ${items.length - 50} more`));
  }

  toggleMode() {
    this.mode = this.mode === 'instant' ? 'manual' : 'instant';
    this.printMode();
    if (this.mode === 'instant' && this.queue.size) this.flush();
  }

  /* --------------------------------------------------------------- input */

  setupInput() {
    const { stdin } = process;
    this.interactive = Boolean(stdin.isTTY);
    if (this.interactive) {
      readline.emitKeypressEvents(stdin);
      stdin.setRawMode(true);
      stdin.on('keypress', (str, key = {}) => {
        if (key.ctrl && (key.name === 'c' || key.name === 'd')) return this.stop();
        this.command(key.name === 'return' || key.name === 'enter' ? 'p' : (str || '').toLowerCase());
      });
      stdin.resume();
    } else if (!stdin.readableEnded) {
      // Not a terminal: accept the same commands as lines on stdin (e.g. `echo p > fifo`).
      readline.createInterface({ input: stdin }).on('line', (line) => this.command(line.trim().toLowerCase()));
    }
  }

  command(cmd) {
    const aliases = { push: 'p', pull: 'd', auto: 'a', status: 's', rescan: 'r', clear: 'c', help: 'h', quit: 'q' };
    cmd = aliases[cmd] ?? cmd;
    if (cmd !== 'q') this.quitArmed = false;
    switch (cmd) {
      case 'p':
        return this.flush(true);
      case 'd':
        return this.pull();
      case 'a':
      case 'm':
        return this.toggleMode();
      case 's':
      case 'l':
        return this.printPending();
      case 'r':
        return this.exclusive(() => this.rescan());
      case 'c': {
        const n = this.queue.size;
        this.queue.clear();
        return log.line(c.gray(`cleared ${n} pending change(s)`));
      }
      case 'h':
      case '?':
        for (const [key, text] of HELP) console.log(`    ${c.bold(key.padEnd(10))} ${text}`);
        return;
      case 'q':
        if (this.queue.size && !this.quitArmed) {
          this.quitArmed = true;
          return log.warn(`${this.queue.size} change(s) not pushed yet. Press q again to quit anyway, or p to push.`);
        }
        return this.stop();
      default:
    }
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    clearTimeout(this.flushTimer);
    clearTimeout(this.retryTimer);
    clearInterval(this.pollTimer);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    await this.fsw?.close();
    // Let an upload that is already running finish, but don't wait forever.
    await Promise.race([this.chain, new Promise((resolve) => setTimeout(resolve, 5000))]);
    this.ctx.state.save();
    this.ctx.pool.close();
    if (this.queue.size) {
      log.line(c.gray(`${this.queue.size} change(s) left unpushed; they are picked up on the next start or push`));
    }
    log.line(c.gray('bye'));
    process.exit(0);
  }
}
