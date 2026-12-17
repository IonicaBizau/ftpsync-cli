import picomatch from 'picomatch';

/** Always ignored, on both sides. */
export const BUILTIN_IGNORE = [
  '.ftpsync.json',
  '.ftpsync-state.json',
  '*.ftpsync-tmp',
  '.DS_Store',
  'Thumbs.db',
];

/** Ignored unless the config sets "defaultIgnore": false. */
export const DEFAULT_IGNORE = ['.git', '.svn', '.hg', 'node_modules'];

/**
 * Patterns are a gitignore-like subset:
 *   - a pattern without "/" matches any path segment: `node_modules`, `*.log`
 *   - a pattern with "/" matches from the sync root: `dist/cache`, `/config.php`
 *   - a pattern matching a folder also matches everything in it
 */
function compile(patterns) {
  const matchers = [];
  for (const raw of patterns ?? []) {
    let p = String(raw).trim();
    if (!p || p.startsWith('#')) continue;
    const anchored = p.startsWith('/');
    if (anchored) p = p.slice(1);
    if (p.endsWith('/')) p = p.slice(0, -1);
    if (!p) continue;
    const segment = !anchored && !p.includes('/');
    matchers.push({
      raw: String(raw).trim(),
      isMatch: picomatch(p, { dot: true }),
      segment,
      // For whitelists: one matcher per segment, to know which folders can hold a match.
      steps: segment ? null : p.split('/').map((s) => (s === '**' ? null : picomatch(s, { dot: true }))),
    });
  }
  return matchers;
}

/** Does `m` match the path (split in `parts`) or one of its parent folders? */
function matches(m, parts) {
  if (m.segment) return parts.some((seg) => m.isMatch(seg));
  let prefix = '';
  for (const seg of parts) {
    prefix = prefix ? `${prefix}/${seg}` : seg;
    if (m.isMatch(prefix)) return true;
  }
  return false;
}

/** Could something inside the folder `parts` match `m`? */
function mayContain(m, parts) {
  if (m.segment) return true;
  for (let i = 0; i < parts.length; i++) {
    if (i >= m.steps.length) return false;
    if (m.steps[i] === null) return true; // "**"
    if (!m.steps[i](parts[i])) return false;
  }
  return true;
}

/** The first pattern in `patterns` that matches `rel` (itself or a parent folder), or null. */
export function matchingPattern(patterns, rel) {
  const parts = rel.split('/');
  return compile(patterns).find((m) => matches(m, parts))?.raw ?? null;
}

/**
 * Build a function telling whether a relative (posix) path is left out of the sync.
 *
 * A path is left out when it matches `ignore`, or when `include` (a whitelist)
 * is not empty and the path matches none of it. Pass `isDir` = true while
 * walking folders: a folder that does not match the whitelist itself is still
 * walked when something inside it could match.
 */
export function createFilter({ ignore = [], include = [] } = {}) {
  const ignored = compile(ignore);
  const included = compile(include);

  return function isIgnored(rel, isDir = false) {
    if (!rel) return false;
    const parts = rel.split('/');
    if (ignored.some((m) => matches(m, parts))) return true;
    if (!included.length) return false;
    if (included.some((m) => matches(m, parts))) return false;
    return !(isDir && included.some((m) => mayContain(m, parts)));
  };
}

/** Kept for callers that only ignore. */
export function createIgnore(patterns) {
  return createFilter({ ignore: patterns });
}
