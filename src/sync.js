import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { FtpPool, isConnectionError } from './ftp.js';
import { State } from './state.js';
import { fileMeta, inScope, toAbs, walkLocal } from './local.js';
import { c, fmtSize, log, sym } from './log.js';

const posix = path.posix;

export function createContext(cfg, { verbose = false } = {}) {
  return {
    cfg,
    localRoot: cfg.localRoot,
    isIgnored: cfg.isIgnored,
    state: State.load(cfg.stateFile, cfg.target),
    pool: new FtpPool(cfg, { verbose }),
  };
}

/** Is the local file exactly as it was after the last sync? */
export const sameLocal = (entry, meta) =>
  Boolean(entry) && entry.size === meta.size && entry.mtime === meta.mtime;

/** Has the remote file changed since the last sync? */
function remoteChanged(entry, remote) {
  if (remote.size !== entry.size) return true;
  // rtime is unknown right after an upload; same size then means "ours".
  return entry.rtime !== undefined && entry.rtime !== remote.time;
}

async function statOrNull(abs) {
  try {
    return await fsp.stat(abs);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function printOp(type, rel, detail = '') {
  const suffix = type === 'mkdir' || type === 'rmdir' ? '/' : '';
  log.line(`  ${sym[type]} ${rel}${suffix}${detail ? `  ${c.gray(detail)}` : ''}`);
}

/**
 * Records a failed operation. When the connection itself is down, every other
 * operation would fail the same way, so the rest of the batch is not tried and
 * the error is printed once.
 */
function failureTracker(result) {
  let connectionError = null;
  return {
    get aborted() {
      return connectionError;
    },
    fail(op, error) {
      result.failed.push({ ...op, error });
      if (isConnectionError(error)) {
        if (!connectionError) log.line(`  ${sym.fail} ${c.red(`connection failed: ${error.message}`)}`);
        connectionError = error;
        return;
      }
      const suffix = op.type === 'mkdir' || op.type === 'rmdir' ? '/' : '';
      log.line(`  ${sym.fail} ${op.rel}${suffix}  ${c.red(error.message)}`);
    },
  };
}

/* ------------------------------------------------------------------ push */

/**
 * Work out what to upload and what to delete remotely.
 *   all      upload every local file, ignoring the sync state
 *   compare  compare with a remote listing instead of the sync state. This is
 *            the default when there is no sync state yet (first sync), so
 *            files the server already has are not uploaded again.
 *   deletes  delete remote files that were synced before and are gone locally
 */
export async function planPush(ctx, { all = false, compare, deletes = true, scope } = {}) {
  const local = await walkLocal(ctx.localRoot, ctx.isIgnored, scope);
  const plan = {
    uploads: [],
    deletes: [],
    rmdirs: [],
    adopt: [],
    unchanged: 0,
    bytes: 0,
    compared: false,
    keptRemote: 0,
  };

  compare ??= ctx.state.size === 0;
  let remote = null;
  if (compare && !all && local.size) {
    remote = (await ctx.pool.listAll(ctx.isIgnored, scope)).files;
    plan.compared = true;
  }

  for (const [rel, meta] of local) {
    let upload;
    if (all) {
      upload = true;
    } else if (remote) {
      // Same size and not edited after the server copy (when the server tells
      // us precise times): assume identical.
      const r = remote.get(rel);
      upload = !r || r.size !== meta.size || (r.mtimeMs !== undefined && meta.mtime > r.mtimeMs + 2000);
      if (!upload) plan.adopt.push([rel, { ...meta, rtime: r.time }]);
    } else {
      upload = !sameLocal(ctx.state.get(rel), meta);
    }
    if (upload) {
      plan.uploads.push(rel);
      plan.bytes += meta.size;
    } else {
      plan.unchanged++;
    }
  }

  const deleted = ctx.state
    .keys()
    // An ignored path is not "deleted": it just stopped being synced.
    .filter((rel) => !local.has(rel) && inScope(scope, rel) && !ctx.isIgnored(rel));

  if (!deletes) {
    plan.keptRemote = deleted.length;
  } else {
    // When the file's folder is gone too, remove the highest missing folder
    // instead, so the server is not left with empty folders.
    const gone = new Map();
    const isGone = (dir) => {
      if (!gone.has(dir)) gone.set(dir, !fs.existsSync(toAbs(ctx.localRoot, dir)));
      return gone.get(dir);
    };
    const rmdirs = new Set();
    for (const rel of deleted) {
      let top = null;
      for (let d = posix.dirname(rel); d !== '.' && inScope(scope, d) && isGone(d); d = posix.dirname(d)) top = d;
      if (top) rmdirs.add(top);
      else plan.deletes.push(rel);
    }
    plan.rmdirs = [...rmdirs].sort();
  }

  plan.uploads.sort();
  plan.deletes.sort();
  // Uploads chosen by --all or a remote comparison must not be skipped by the state check.
  plan.force = all || plan.compared;
  return plan;
}

export function printPushPlan(plan) {
  for (const rel of plan.rmdirs) printOp('rmdir', rel);
  for (const rel of plan.deletes) printOp('delete', rel);
  for (const rel of plan.uploads) printOp('upload', rel);
}

export async function executePush(ctx, plan) {
  for (const [rel, entry] of plan.adopt) ctx.state.set(rel, entry);
  const ops = [
    ...plan.rmdirs.map((rel) => ({ type: 'rmdir', rel })),
    ...plan.deletes.map((rel) => ({ type: 'delete', rel })),
    ...plan.uploads.map((rel) => ({ type: 'upload', rel })),
  ];
  return applyOps(ctx, ops, { force: plan.force });
}

/* ----------------------------------------------- operations (push + watch) */

/**
 * Apply local changes to the server. Each op is { type, rel } with type one of
 * upload | delete | mkdir | rmdir. Removals run first, then directory
 * creation, then uploads. Ops that turn out to be no-ops are skipped quietly.
 */
export async function applyOps(ctx, ops, { force = false } = {}) {
  const result = { done: 0, skipped: 0, bytes: 0, failed: [] };
  const failures = failureTracker(result);
  const rank = { rmdir: 0, delete: 1, mkdir: 2, upload: 3 };
  const groups = [[], [], [], []];
  const rmdirs = ops.filter((op) => op.type === 'rmdir').map((op) => op.rel);
  const uploads = ops.filter((op) => op.type === 'upload').map((op) => op.rel);
  for (const op of ops) {
    // Files inside a removed directory are handled by the rmdir itself.
    if (op.type === 'delete' && rmdirs.some((d) => op.rel.startsWith(`${d}/`))) continue;
    // Uploads create their folders anyway.
    if (op.type === 'mkdir' && uploads.some((u) => u.startsWith(`${op.rel}/`))) continue;
    groups[rank[op.type]].push(op);
  }

  for (const group of groups) {
    group.sort((a, b) => a.rel.localeCompare(b.rel));
    await mapLimit(group, ctx.cfg.concurrency, async (op) => {
      if (failures.aborted) {
        result.failed.push({ ...op, error: failures.aborted });
        return;
      }
      try {
        const out = await runOp(ctx, op, force);
        if (!out) {
          result.skipped++;
          return;
        }
        result.done++;
        result.bytes += out.bytes ?? 0;
        printOp(op.type, op.rel, out.detail);
      } catch (error) {
        failures.fail(op, error);
      }
    });
  }
  return result;
}

function runOp(ctx, op, force) {
  switch (op.type) {
    case 'upload':
      return uploadFile(ctx, op.rel, force);
    case 'delete':
      return deleteRemoteFile(ctx, op.rel);
    case 'mkdir':
      return makeRemoteDir(ctx, op.rel);
    case 'rmdir':
      return removeRemoteDir(ctx, op.rel);
    default:
      throw new Error(`Unknown operation ${op.type}`);
  }
}

async function uploadFile(ctx, rel, force) {
  const abs = toAbs(ctx.localRoot, rel);
  const stats = await statOrNull(abs);
  if (!stats?.isFile()) return null;
  const meta = fileMeta(stats);
  if (!force && sameLocal(ctx.state.get(rel), meta)) return null;
  await ctx.pool.upload(abs, rel);
  // Record the stat from *before* the upload: if the file changed meanwhile,
  // it will not match and gets uploaded again next time.
  ctx.state.set(rel, meta);
  return { bytes: meta.size, detail: fmtSize(meta.size) };
}

async function deleteRemoteFile(ctx, rel) {
  // Never delete remote files we did not sync ourselves.
  if (!ctx.state.has(rel)) return null;
  if (await statOrNull(toAbs(ctx.localRoot, rel))) return null;
  await ctx.pool.remove(rel);
  ctx.state.delete(rel);
  return { detail: '' };
}

async function makeRemoteDir(ctx, rel) {
  const stats = await statOrNull(toAbs(ctx.localRoot, rel));
  if (!stats?.isDirectory() || ctx.pool.hasDir(rel)) return null;
  await ctx.pool.mkdir(rel);
  return { detail: '' };
}

/**
 * Remove a directory remotely: delete the files we synced inside it, then the
 * directories that became empty. RMD refuses non-empty directories, so files
 * that only exist on the server are never removed.
 */
async function removeRemoteDir(ctx, rel) {
  if (await statOrNull(toAbs(ctx.localRoot, rel))) return null;
  const files = ctx.state.keysUnder(rel).filter((file) => !ctx.isIgnored(file));
  await mapLimit(files, ctx.cfg.concurrency, async (file) => {
    await ctx.pool.remove(file);
    ctx.state.delete(file);
  });
  const dirs = new Set([rel]);
  for (const file of files) {
    for (let d = posix.dirname(file); d.startsWith(`${rel}/`); d = posix.dirname(d)) dirs.add(d);
  }
  const deepestFirst = [...dirs].sort((a, b) => b.split('/').length - a.split('/').length);
  let removed = false;
  for (const dir of deepestFirst) removed = (await ctx.pool.removeEmptyDir(dir)) || removed;
  if (!files.length && !removed) return null;
  return { detail: files.length ? `${files.length} file${files.length === 1 ? '' : 's'}` : '' };
}

/* ------------------------------------------------------------------ pull */

/**
 * Work out what to download. Local changes that were not pushed yet are never
 * overwritten (reported as conflicts) unless `force` is set.
 *   deletes  delete local files that were deleted on the server
 */
export async function planPull(ctx, { force = false, deletes = false, scope } = {}) {
  const [listing, local] = await Promise.all([
    ctx.pool.listAll(ctx.isIgnored, scope),
    walkLocal(ctx.localRoot, ctx.isIgnored, scope),
  ]);
  const remote = listing.files;
  const plan = {
    missing: listing.missing,
    downloads: [],
    conflicts: [],
    keptDeleted: [],
    deletes: [],
    remoteDeleted: [],
    adopt: [],
    forget: [],
    unreadable: listing.unreadable,
    bytes: 0,
  };
  // Nothing on the server yet: there is nothing to pull, and nothing was "deleted remotely".
  if (listing.missing) return plan;

  const download = (rel, r) => {
    plan.downloads.push({ rel, remote: r });
    plan.bytes += r.size;
  };

  for (const [rel, r] of remote) {
    const entry = ctx.state.get(rel);
    const l = local.get(rel);

    if (!entry) {
      if (!l) download(rel, r);
      // Never synced, same size on both sides: assume identical and start tracking.
      else if (l.size === r.size) plan.adopt.push([rel, { ...l, rtime: r.time }]);
      else if (force) download(rel, r);
      else plan.conflicts.push({ rel, reason: 'exists locally with different content' });
      continue;
    }

    const changedRemotely = remoteChanged(entry, r);
    if (!l) {
      if (changedRemotely || force) download(rel, r);
      else plan.keptDeleted.push(rel);
      continue;
    }

    const changedLocally = !sameLocal(entry, l);
    if (!changedRemotely) {
      if (entry.rtime === undefined && !changedLocally) plan.adopt.push([rel, { ...entry, rtime: r.time }]);
    } else if (changedLocally && !force) {
      plan.conflicts.push({ rel, reason: 'changed locally and on the server' });
    } else {
      download(rel, r);
    }
  }

  const unreadable = (rel) => listing.unreadable.some((d) => rel.startsWith(`${d}/`));
  for (const rel of ctx.state.keys()) {
    if (remote.has(rel) || !inScope(scope, rel) || ctx.isIgnored(rel) || unreadable(rel)) continue;
    const l = local.get(rel);
    if (!l) plan.forget.push(rel); // gone on both sides
    else if (!sameLocal(ctx.state.get(rel), l)) continue; // edited locally: keep it, push re-uploads it
    else (deletes ? plan.deletes : plan.remoteDeleted).push(rel);
  }

  plan.downloads.sort((a, b) => a.rel.localeCompare(b.rel));
  plan.deletes.sort();
  return plan;
}

export function printPullPlan(plan) {
  for (const rel of plan.deletes) printOp('delete', rel);
  for (const { rel, remote } of plan.downloads) printOp('download', rel, fmtSize(remote.size));
  printPullNotes(plan);
}

export function printPullNotes(plan) {
  if (plan.missing) log.line(c.gray('  the remote folder does not exist yet: push to create it'));
  for (const { rel, reason } of plan.conflicts) {
    log.line(`  ${sym.conflict} ${rel}  ${c.yellow(`skipped: ${reason}`)}`);
  }
  if (plan.conflicts.length) {
    log.line(c.yellow(`  ${plan.conflicts.length} conflict(s) kept as is. Push to keep your version, or pull --force to take the server's.`));
  }
  if (plan.keptDeleted.length) {
    log.line(c.gray(`  ${plan.keptDeleted.length} file(s) deleted locally were not restored (push deletes them on the server; pull --force restores them).`));
  }
  if (plan.remoteDeleted.length) {
    log.line(c.gray(`  ${plan.remoteDeleted.length} file(s) were deleted on the server; pull --delete removes them locally too.`));
  }
  for (const dir of plan.unreadable) log.warn(`could not list ${dir}/ on the server (permission denied?)`);
}

export async function executePull(ctx, plan) {
  for (const [rel, entry] of plan.adopt) ctx.state.set(rel, entry);
  for (const rel of plan.forget) ctx.state.delete(rel);
  const result = { done: 0, bytes: 0, failed: [] };
  const failures = failureTracker(result);

  for (const rel of plan.deletes) {
    const abs = toAbs(ctx.localRoot, rel);
    try {
      await fsp.rm(abs, { force: true });
      ctx.state.delete(rel);
      await removeEmptyParents(ctx.localRoot, abs);
      result.done++;
      printOp('delete', rel);
    } catch (error) {
      failures.fail({ type: 'delete', rel }, error);
    }
  }

  await mapLimit(plan.downloads, ctx.cfg.concurrency, async ({ rel, remote }) => {
    if (failures.aborted) {
      result.failed.push({ type: 'download', rel, error: failures.aborted });
      return;
    }
    const abs = toAbs(ctx.localRoot, rel);
    try {
      await ctx.pool.download(rel, abs);
      const stats = await fsp.stat(abs);
      ctx.state.set(rel, { ...fileMeta(stats), rtime: remote.time });
      result.done++;
      result.bytes += stats.size;
      printOp('download', rel, fmtSize(stats.size));
    } catch (error) {
      failures.fail({ type: 'download', rel }, error);
    }
  });
  return result;
}

async function removeEmptyParents(root, abs) {
  for (let dir = path.dirname(abs); dir !== root && dir.startsWith(root); dir = path.dirname(dir)) {
    try {
      await fsp.rmdir(dir);
    } catch {
      return;
    }
  }
}
