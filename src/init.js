import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_NAME, PASSWORD_ENV, STATE_NAME, finalizeConfig, resolvePassword } from './config.js';
import { parseConnection } from './connection.js';
import { readSshConfig } from './sshconfig.js';
import { FtpPool, isConnectionError } from './ftp.js';
import { BUILTIN_IGNORE, DEFAULT_IGNORE, createFilter, createIgnore, matchingPattern } from './ignore.js';
import { walkLocal } from './local.js';
import { c, log, sym } from './log.js';
import { ask, askHidden, confirm, select } from './prompt.js';

const posix = path.posix;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const DEFAULT_PORTS = { sftp: 22, ftp: 21, ftps: 21 };
const STARTER_IGNORE = ['.env', '*.log'];

function describe(values) {
  const port = values.port && values.port !== DEFAULT_PORTS[values.protocol] ? `:${values.port}` : '';
  return `${values.protocol}://${values.user ? `${values.user}@` : ''}${values.host}${port}`;
}

/** Ask for anything the pasted text did not say, then let the user fix it. */
async function completeValues(values) {
  while (!values.host) values.host = (await ask('Host:')).trim();
  if (!values.protocol) {
    values.protocol = await select(`How do you connect to ${values.host}?`, [
      { label: 'SFTP (SSH)', hint: 'port 22, or what your host says', value: 'sftp' },
      { label: 'FTP', hint: 'port 21, not encrypted', value: 'ftp' },
      { label: 'FTPS', hint: 'FTP over TLS', value: 'ftps' },
    ]);
  }
  if (values.protocol === 'sftp') {
    // A Host entry in ~/.ssh/config can give the port and user, as it does for ssh.
    const ssh = readSshConfig(values.host);
    values.port ??= ssh.port;
    values.user ||= ssh.user;
  }
  values.port ??= DEFAULT_PORTS[values.protocol];
  if (!values.user) {
    values.user = await ask('Username:', values.protocol === 'sftp' ? os.userInfo().username : '');
  }

  log.line(`\n  ${c.bold(describe(values))}${values.privateKey ? c.gray(`  key ${values.privateKey}`) : ''}`);
  if (await confirm('Is this right?', true)) return;

  values.protocol = await select('Protocol:', [
    { label: 'SFTP (SSH)', value: 'sftp' },
    { label: 'FTP', value: 'ftp' },
    { label: 'FTPS (FTP over TLS)', value: 'ftps' },
  ]);
  values.host = await ask('Host:', values.host);
  values.port = Number(await ask('Port:', values.port ?? DEFAULT_PORTS[values.protocol])) || DEFAULT_PORTS[values.protocol];
  values.user = await ask('Username:', values.user);
  if (values.protocol === 'sftp') {
    values.privateKey = (await ask('Private key file (empty: ssh-agent and ~/.ssh keys):', values.privateKey ?? '')) || undefined;
  }
}

/** Log in, asking for a password or certificate trust when needed. */
async function connect(values, verbose) {
  let typedPassword = null;
  for (let attempt = 1; ; attempt++) {
    const cfg = finalizeConfig({ ...values, remoteDir: '.', concurrency: 1 });
    cfg.quietHostKey = true;
    const before = cfg.password ?? process.env[PASSWORD_ENV];
    await resolvePassword(cfg);
    if (cfg.password != null && cfg.password !== before && cfg.user !== 'anonymous') typedPassword = cfg.password;

    log.line(c.gray(`connecting to ${describe(values)}…`));
    const pool = new FtpPool(cfg, { verbose });
    try {
      const info = await pool.info();
      return { pool, cfg, info, typedPassword };
    } catch (err) {
      pool.close();
      if (attempt >= 4) throw err;
      if (err.code === 530) {
        log.error(err.message);
        values.password = await askHidden(`Password for ${cfg.user}@${cfg.host}:`);
        typedPassword = values.password;
        continue;
      }
      if (/allowSelfSigned/.test(err.message) && !values.allowSelfSigned) {
        log.warn(err.message.split('. If you trust')[0]);
        if (await confirm('The server uses a certificate that cannot be verified. Trust it anyway?', false)) {
          values.allowSelfSigned = true;
          continue;
        }
      }
      throw err;
    }
  }
}

/** Walk the server's folders with the arrow keys and pick where the files go. */
async function browse(pool, start) {
  let dir = start;
  let lastGood = null;
  for (;;) {
    let listing;
    try {
      listing = await pool.listDir(dir);
      lastGood = dir;
    } catch (err) {
      if (isConnectionError(err)) throw err;
      log.warn(`cannot open ${dir}: ${err.message}`);
      if (lastGood && lastGood !== dir) dir = lastGood;
      else if (dir !== '/') dir = posix.dirname(dir);
      else return askPath(pool, '/');
      continue;
    }

    const { folders, files } = listing;
    const preview = files.length ? ` (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''})` : '';
    const parent = dir === '/' ? null : posix.dirname(dir);
    const items = [
      { label: `✔ Use this folder: ${dir}`, hint: `${plural(files.length, 'file')}${preview}`, value: { use: dir }, done: dir },
      ...(parent ? [{ label: '..', hint: 'parent folder', value: { go: parent }, quiet: true }] : []),
      ...folders.map((f) => ({
        label: `${f.name}/`,
        hint: f.link ? 'link' : '',
        value: { go: posix.join(dir, f.name) },
        quiet: true,
      })),
      { label: '+ New folder here…', value: { create: true }, quiet: true },
      { label: '✎ Type a path…', value: { type: true }, quiet: true },
    ];
    const choice = await select(`Where on the server should your files go?  ${dir}`, items, {
      backValue: parent ? { go: parent } : undefined,
      summary: 'Server folder:',
    });

    if (choice.use) return choice.use;
    if (choice.go) {
      dir = choice.go;
    } else if (choice.create) {
      const name = (await ask('New folder name:')).trim().replace(/^\/+|\/+$/g, '');
      if (name) {
        const target = posix.join(dir, name);
        log.line(c.gray(`  ${target} will be created on the first push`));
        return target;
      }
    } else if (choice.type) {
      const typed = await askPath(pool, dir);
      if (typed.exists) dir = typed.path;
      else if (typed.path) return typed.path;
    }
  }
}

async function askPath(pool, from) {
  const answer = (await ask('Path on the server:', from)).trim();
  if (!answer) return { path: null };
  const target = posix.normalize(answer.startsWith('/') ? answer : posix.join(from, answer));
  try {
    await pool.listDir(target);
    return { path: target, exists: true };
  } catch (err) {
    if (isConnectionError(err)) throw err;
  }
  if (await confirm(`${target} does not exist. Use it anyway (it is created on the first push)?`, true)) {
    return { path: target, exists: false };
  }
  return { path: null };
}

/** Files and folders in `dir` (relative), on this computer and on the server, folders first. */
async function listBoth(pool, localRoot, remoteDir, dir) {
  const byName = new Map();
  const add = (name, isDir, side) => {
    const entry = byName.get(name) ?? { name, isDir: false, local: false, server: false };
    entry.isDir ||= isDir;
    entry[side] = true;
    byName.set(name, entry);
  };
  const localDir = path.join(localRoot, ...dir.split('/').filter(Boolean));
  for (const d of await fs.promises.readdir(localDir, { withFileTypes: true }).catch(() => [])) {
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) isDir = await fs.promises.stat(path.join(localDir, d.name)).then((st) => st.isDirectory(), () => false);
    add(d.name, isDir, 'local');
  }
  try {
    const listing = await pool.listDir(posix.join(remoteDir, dir));
    for (const f of listing.folders) add(f.name, true, 'server');
    for (const name of listing.files) add(name, false, 'server');
  } catch (err) {
    if (isConnectionError(err)) throw err;
  }
  const hidden = createIgnore(BUILTIN_IGNORE);
  return [...byName.values()]
    .filter((e) => !hidden(dir ? `${dir}/${e.name}` : e.name))
    .sort((a, b) => b.isDir - a.isDir || a.name.localeCompare(b.name));
}

/** "/public/", "public" and "public/" all name the path "public". */
const patternPath = (p) => p.replace(/^\/+|\/+$/g, '');

/**
 * Ask what to sync: everything, everything but a blacklist, or only a
 * whitelist. Files and folders of both sides are shown with check boxes.
 * Returns { ignore, include, defaultIgnore }.
 */
async function chooseFilter(pool, localRoot, remoteDir) {
  const kind = await select('What should be synced?', [
    { label: 'Everything', hint: `except ${DEFAULT_IGNORE.filter((p) => !p.startsWith('.') || p === '.git').join(', ')}, ${STARTER_IGNORE.join(', ')}`, value: 'all', done: 'everything' },
    { label: 'Everything except…', hint: 'pick files and folders to ignore (blacklist)', value: 'ignore', done: 'everything except…' },
    { label: 'Only…', hint: 'pick the files and folders to sync (whitelist)', value: 'include', done: 'only…' },
  ], { summary: 'Sync:' });
  if (kind === 'all') return { ignore: STARTER_IGNORE, include: [], defaultIgnore: true };

  const ignore = [...DEFAULT_IGNORE, ...STARTER_IGNORE];
  const include = [];
  const list = kind === 'ignore' ? ignore : include;
  const remove = (arr, value) => arr.splice(arr.indexOf(value), 1);
  const describeList = () => (list.length ? list.join(', ') : 'nothing yet');

  const toggle = (rel, isDir) => {
    const name = posix.basename(rel);
    if (kind === 'include') {
      const blocker = matchingPattern(ignore, rel);
      if (blocker) {
        // Picking something the ignore list hides: stop ignoring it.
        remove(ignore, blocker);
        if (patternPath(blocker) !== rel && patternPath(blocker) !== name) log.line(c.gray(`  no longer ignoring ${blocker} anywhere`));
        if (!matchingPattern(include, rel)) include.push(`/${rel}${isDir ? '/' : ''}`);
        return;
      }
    }
    const by = matchingPattern(list, rel);
    if (!by) {
      // Picking a folder replaces what was picked inside it.
      for (const p of [...list]) if (p.startsWith('/') && patternPath(p).startsWith(`${rel}/`)) remove(list, p);
      list.push(`/${rel}${isDir ? '/' : ''}`);
      return;
    }
    const own = patternPath(by) === rel || (by === name && !rel.includes('/'));
    const parent = posix.dirname(rel);
    if (!own && parent !== '.' && matchingPattern([by], parent)) {
      log.line(c.yellow(`  ${rel} is inside ${parent}/, which is ${kind === 'ignore' ? 'ignored' : 'picked'}: change that folder instead`));
      return;
    }
    remove(list, by);
    if (!own) log.line(c.gray(`  removed the pattern ${by}, it applied to more than ${name}`));
  };

  let dir = '';
  const cursor = new Map();
  for (;;) {
    const entries = await listBoth(pool, localRoot, remoteDir, dir);
    const filter = createFilter({ ignore, include });
    const items = [
      { label: `✔ Done`, hint: `${kind === 'ignore' ? 'ignoring' : 'syncing only'}: ${describeList()}`, value: { done: true }, quiet: true },
      ...(dir ? [{ label: '..', hint: 'parent folder', value: { go: posix.dirname(dir) === '.' ? '' : posix.dirname(dir) }, quiet: true }] : []),
      ...entries.map((e) => {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        let box;
        let why = '';
        if (kind === 'ignore') {
          const by = matchingPattern(ignore, rel);
          box = by ? '[x]' : '[ ]';
          if (by && patternPath(by) !== rel && by !== e.name) why = `by ${by}`;
        } else if (matchingPattern(ignore, rel)) {
          box = '[ ]';
          why = `ignored by ${matchingPattern(ignore, rel)}`;
        } else if (include.length && !filter(rel)) {
          box = '[x]';
          const by = matchingPattern(include, rel);
          if (patternPath(by) !== rel && by !== e.name) why = `by ${by}`;
        } else {
          box = e.isDir && !filter(rel, true) && include.length ? '[-]' : '[ ]';
          if (box === '[-]') why = 'some inside';
        }
        const where = e.local && e.server ? '' : e.local ? 'only here' : 'only on server';
        return {
          label: `${box} ${e.name}${e.isDir ? '/' : ''}`,
          match: e.name,
          hint: [why, where].filter(Boolean).join(' · '),
          value: { rel, isDir: e.isDir },
          quiet: true,
        };
      }),
      { label: '✎ Type a pattern…', hint: 'like *.log, /uploads or cache/', value: { type: true }, quiet: true },
    ];
    if (!entries.length) items.splice(dir ? 2 : 1, 0, { label: c.gray('(empty)'), value: { noop: true }, quiet: true });

    const title = kind === 'ignore' ? 'Check what NOT to sync' : 'Check what to sync';
    const choice = await select(`${title}  /${dir}`, items, {
      backValue: dir ? { go: posix.dirname(dir) === '.' ? '' : posix.dirname(dir) } : undefined,
      initial: cursor.get(dir) ?? 0,
      onSpace: (item) => (item.value.rel ? { ...item.value, toggle: true } : undefined),
      help: `space check · enter/→ open folder · ${dir ? '← back · ' : ''}Done when finished`,
    });
    cursor.set(dir, items.findIndex((item) => item.value.rel === choice.rel && choice.rel) >= 0
      ? items.findIndex((item) => item.value.rel === choice.rel)
      : cursor.get(dir) ?? 0);

    if (choice.done) {
      if (kind === 'include' && !include.length) {
        if (await confirm('Nothing is checked. Sync everything instead?', false)) {
          return { ignore: STARTER_IGNORE, include: [], defaultIgnore: true };
        }
        continue;
      }
      break;
    }
    if (choice.go !== undefined) dir = choice.go;
    else if (choice.type) {
      const typed = (await ask(`Pattern to ${kind === 'ignore' ? 'ignore' : 'sync'} (type an existing one to remove it):`)).trim();
      if (!typed) continue;
      if (list.includes(typed)) remove(list, typed);
      else list.push(typed);
    } else if (choice.rel && choice.isDir && !choice.toggle) dir = choice.rel;
    else if (choice.rel) toggle(choice.rel, choice.isDir);
  }

  // Keep the built-in defaults as "defaultIgnore" unless one of them was unchecked.
  const defaultIgnore = DEFAULT_IGNORE.every((p) => ignore.includes(p));
  const rest = defaultIgnore ? ignore.filter((p) => !DEFAULT_IGNORE.includes(p)) : ignore;
  log.line(kind === 'ignore'
    ? `Ignoring: ${c.cyan(ignore.join(', ') || 'nothing')}`
    : `Syncing only: ${c.cyan(include.join(', '))}${rest.length ? c.gray(`  (still ignoring ${rest.join(', ')})`) : ''}`);
  return { ignore: rest, include, defaultIgnore };
}

function writeConfig(file, config) {
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: config.password ? 0o600 : 0o644 });
  log.line(`${sym.ok} created ${file}`);
}

function toConfig(values, extra) {
  const config = {
    protocol: values.protocol ?? 'ftp',
    host: values.host ?? 'ftp.example.com',
    port: values.port ?? DEFAULT_PORTS[values.protocol ?? 'ftp'],
    user: values.user ?? 'username',
  };
  if (values.privateKey) config.privateKey = values.privateKey;
  if (values.hostFingerprint) config.hostFingerprint = values.hostFingerprint;
  if (values.allowSelfSigned) config.allowSelfSigned = true;
  Object.assign(config, { remoteDir: values.remoteDir ?? '.', localDir: '.', mode: 'instant', ignore: STARTER_IGNORE }, extra);
  if (values.password != null && extra.savePassword !== false) config.password = values.password;
  delete config.savePassword;
  return config;
}

/**
 * ftpsync init [connection…]
 * Takes whatever you use to connect ("ssh -p 65002 user@host", an sftp:// or
 * ftp:// URL, "user@host", a hosting panel's "Host: … Username: …"), logs in
 * and lets you browse the server to choose the folder to sync with.
 */
export async function initCommand(words, opts) {
  const file = path.resolve(opts.config || CONFIG_NAME);
  const interactive = Boolean(process.stdin.isTTY) && !opts.yes;

  if (fs.existsSync(file) && (!interactive || !(await confirm(`${file} already exists. Overwrite?`, false)))) {
    if (!interactive) log.error(`${file} already exists`);
    process.exitCode = 1;
    return;
  }

  let text = words.join(' ').trim();
  if (!text && interactive) {
    log.line(c.gray('Paste how you connect to your server, for example:'));
    log.line(c.gray('  ssh -p 65002 user@203.0.113.7     sftp://user@example.com     ftp.example.com'));
    text = await ask('Connection:');
  }
  const values = parseConnection(text);
  if (opts.sftp) values.protocol = 'sftp';
  if (opts.port) values.port = Number(opts.port);
  if (opts.user) values.user = opts.user;
  if (opts.key) values.privateKey = opts.key;
  if (opts.remote) values.remoteDir = opts.remote;

  if (!interactive) {
    writeConfig(file, toConfig(values, {}));
    if (!values.host) log.line(c.gray('  edit it with your server details'));
    return;
  }

  await completeValues(values);
  const { pool, cfg, info, typedPassword } = await connect(values, opts.verbose);
  try {
    log.line(`${sym.ok} logged in as ${cfg.user}${info.transport ? ` over ${info.transport}` : ''}`);

    if (cfg.seenHostKey && !cfg.seenHostKey.known) {
      log.line(c.gray(`  the server's key is ${cfg.seenHostKey.fingerprint}`));
      if (await confirm('Remember this key, so ftpsync refuses to connect if it ever changes?', true)) {
        values.hostFingerprint = cfg.seenHostKey.fingerprint;
      }
    }

    let start = info.root;
    if (values.remoteDir) start = values.remoteDir.startsWith('/') ? values.remoteDir : posix.join(info.root, values.remoteDir);
    const remoteDir = await browse(pool, posix.normalize(start));
    const remoteFiles = await pool.listDir(remoteDir).then((l) => l.files.length + l.folders.length, () => 0);

    const localAnswer = await ask('Local folder to sync (relative to here):', '.');
    const localRoot = path.resolve(path.dirname(file), localAnswer);
    if (!fs.existsSync(localRoot)) {
      if (await confirm(`${localRoot} does not exist. Create it?`, true)) fs.mkdirSync(localRoot, { recursive: true });
    }

    const filter = await chooseFilter(pool, localRoot, remoteDir);

    const mode = await select('When should changes be uploaded?', [
      { label: 'As soon as I save a file', hint: 'instant', value: 'instant' },
      { label: 'When I press p', hint: 'manual', value: 'manual' },
    ]);

    let savePassword = false;
    if (typedPassword != null) {
      savePassword = await confirm(`Save the password in ${path.basename(file)}? (otherwise set ${PASSWORD_ENV} or type it each time)`, false);
    }
    values.remoteDir = remoteDir;
    values.password = typedPassword ?? values.password;
    writeConfig(file, toConfig(values, {
      localDir: path.relative(path.dirname(file), localRoot) || '.',
      mode,
      ignore: filter.ignore,
      ...(filter.include.length ? { include: filter.include } : {}),
      ...(filter.defaultIgnore ? {} : { defaultIgnore: false }),
      savePassword,
    }));

    const gitignore = path.join(path.dirname(file), '.gitignore');
    if (fs.existsSync(gitignore)) {
      const lines = fs.readFileSync(gitignore, 'utf8').split(/\r?\n/);
      const missing = [path.basename(file), STATE_NAME].filter((name) => !lines.includes(name));
      if (missing.length && (await confirm(`Add ${missing.join(' and ')} to .gitignore?`, true))) {
        fs.appendFileSync(gitignore, `${lines.at(-1) === '' ? '' : '\n'}${missing.join('\n')}\n`);
      }
    } else if (savePassword) {
      log.line(c.yellow('  the config contains your password: keep it out of version control'));
    }

    const localFiles = fs.existsSync(localRoot) ? (await walkLocal(localRoot, createFilter({
      ignore: [...BUILTIN_IGNORE, ...(filter.defaultIgnore ? DEFAULT_IGNORE : []), ...filter.ignore],
      include: filter.include,
    }))).size : 0;
    log.line('\nNext:');
    if (remoteFiles) {
      log.line(`  ${c.bold('ftpsync pull')}    download what is already on the server ${c.gray(`(${plural(remoteFiles, 'item')} in ${remoteDir})`)}`);
    }
    log.line(`  ${c.bold('ftpsync watch')}   start syncing ${c.gray(`(${mode})`)}`);
    if (remoteFiles && localFiles) {
      log.line(c.gray('  both sides already have files: the first push only uploads what differs'));
    }
  } finally {
    pool.close();
  }
}
