import fsp from 'node:fs/promises';
import path from 'node:path';

/** What we remember about a local file. mtime is floored so it survives JSON round trips. */
export function fileMeta(stats) {
  return { size: stats.size, mtime: Math.floor(stats.mtimeMs) };
}

export function toRel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

export function toAbs(root, rel) {
  return path.join(root, ...rel.split('/'));
}

/** Is `rel` one of `scope`, or inside one of them? An empty scope means everything. */
export function inScope(scope, rel) {
  if (!scope || scope.length === 0) return true;
  return scope.some((p) => p === '' || rel === p || rel.startsWith(`${p}/`));
}

/**
 * List all files under `root` that are not ignored.
 * Symlinked files are followed; symlinked directories are skipped (no loops).
 * Returns Map<relPath, { size, mtime }>.
 */
export async function walkLocal(root, isIgnored, scope) {
  const files = new Map();

  async function walk(dirAbs, relDir) {
    let entries;
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      if (relDir && (err.code === 'ENOENT' || err.code === 'EACCES')) return;
      throw err;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (isIgnored(rel, entry.isDirectory())) return;
        const abs = path.join(dirAbs, entry.name);
        if (entry.isDirectory()) {
          if (couldContain(scope, rel)) await walk(abs, rel);
          return;
        }
        if (!inScope(scope, rel)) return;
        if (!entry.isFile() && !entry.isSymbolicLink()) return;
        try {
          const stats = await fsp.stat(abs);
          if (stats.isFile()) files.set(rel, fileMeta(stats));
        } catch {
          // Broken symlink or the file vanished while scanning.
        }
      }),
    );
  }

  await walk(root, '');
  return files;
}

/** Should we descend into directory `dir` to find paths in `scope`? */
export function couldContain(scope, dir) {
  if (!scope || scope.length === 0) return true;
  return scope.some((p) => p === '' || p === dir || p.startsWith(`${dir}/`) || dir.startsWith(`${p}/`));
}
