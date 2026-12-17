import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function globToRegExp(pattern) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 'i');
}

/** Does a "Host" line (space-separated patterns, "!" negates) match `host`? */
function hostMatches(patterns, host) {
  let matched = false;
  for (let pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (negated) pattern = pattern.slice(1);
    if (globToRegExp(pattern).test(host)) {
      if (negated) return false;
      matched = true;
    }
  }
  return matched;
}

function splitArgs(text) {
  const out = [];
  for (const m of text.matchAll(/"([^"]*)"|(\S+)/g)) out.push(m[1] ?? m[2]);
  return out;
}

function readLines(file, depth, seen) {
  if (depth > 5 || seen.has(file)) return [];
  seen.add(file);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+?)\s*(?:=\s*|\s+)(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const args = splitArgs(m[2]);
    if (key === 'include') {
      // Include paths are relative to ~/.ssh; only "*" globs in the file name are supported.
      for (const arg of args) {
        const full = arg.startsWith('~/') ? path.join(os.homedir(), arg.slice(2)) : path.resolve(path.join(os.homedir(), '.ssh'), arg);
        const dir = path.dirname(full);
        const re = globToRegExp(path.basename(full));
        let names = [];
        try {
          names = fs.readdirSync(dir).filter((n) => re.test(n)).sort();
        } catch {
          // missing folder
        }
        for (const name of names) lines.push(...readLines(path.join(dir, name), depth + 1, seen));
      }
      continue;
    }
    lines.push({ key, args });
  }
  return lines;
}

/**
 * What ~/.ssh/config says for `host`, like `ssh` reads it: the first value
 * found wins, except IdentityFile, which adds up. "Match" blocks are skipped.
 * Returns { hostName, port, user, identityFiles, identitiesOnly }.
 */
export function readSshConfig(host, file = path.join(os.homedir(), '.ssh', 'config')) {
  const result = { identityFiles: [] };
  let active = true;
  for (const { key, args } of readLines(file, 0, new Set())) {
    if (key === 'host') {
      active = hostMatches(args, host);
      continue;
    }
    if (key === 'match') {
      active = args[0]?.toLowerCase() === 'all';
      continue;
    }
    if (!active || !args.length) continue;
    if (key === 'identityfile') {
      if (args[0].toLowerCase() !== 'none') result.identityFiles.push(args[0]);
    } else if (key === 'hostname') result.hostName ??= args[0];
    else if (key === 'port') result.port ??= Number(args[0]) || undefined;
    else if (key === 'user') result.user ??= args[0];
    else if (key === 'identitiesonly') result.identitiesOnly ??= args[0].toLowerCase() === 'yes';
  }
  if (result.hostName) result.hostName = result.hostName.replace(/%h/g, host);
  return result;
}

/** Expand ~, %d (home), %u (local user), %h (host) and %r (remote user) in an IdentityFile path. */
export function expandIdentityFile(file, { host, user }) {
  const home = os.homedir();
  let out = file
    .replace(/%d/g, home)
    .replace(/%u/g, os.userInfo().username)
    .replace(/%h/g, host)
    .replace(/%r/g, user)
    .replace(/%%/g, '%');
  if (out.startsWith('~/')) out = path.join(home, out.slice(2));
  return path.resolve(path.join(home, '.ssh'), out);
}
