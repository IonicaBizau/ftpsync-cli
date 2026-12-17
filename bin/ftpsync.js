#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'commander';
import {
  CONFIG_NAME,
  PASSWORD_ENV,
  loadConfig,
  requireHost,
  resolvePassword,
} from '../src/config.js';
import { toRel } from '../src/local.js';
import { c, fmtDuration, fmtSize, log, sym } from '../src/log.js';
import {
  createContext,
  executePull,
  executePush,
  planPull,
  planPush,
  printOp,
  printPullNotes,
  printPullPlan,
  printPushPlan,
} from '../src/sync.js';
import { initCommand } from '../src/init.js';
import { Watcher } from '../src/watcher.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/* --------------------------------------------------------------- helpers */

/** Load config + state, run the command, always save state and close connections. */
function withContext(fn, { keepAlive = false } = {}) {
  return async (...args) => {
    const command = args.at(-1);
    const opts = command.optsWithGlobals();
    let ctx;
    try {
      const cfg = loadConfig(opts);
      if (opts.delete === false) cfg.deleteRemote = false;
      requireHost(cfg);
      if (!opts.offline) await resolvePassword(cfg);
      ctx = createContext(cfg, { verbose: opts.verbose });
      await fn(ctx, opts, ...args.slice(0, -2));
    } catch (err) {
      log.error(err.message);
      if (opts.verbose && err.stack) console.error(c.gray(err.stack));
      process.exitCode = 1;
      keepAlive = false;
    } finally {
      if (ctx && !keepAlive) {
        ctx.state.save();
        ctx.pool.close();
      }
    }
  };
}

/** Turn path arguments into paths relative to the sync root. */
function toScope(ctx, paths = []) {
  return paths.map((p) => {
    const rel = toRel(ctx.localRoot, path.resolve(p));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`${p} is outside the synced folder ${ctx.localRoot}`);
    }
    return rel;
  });
}

function printResult(verb, result, started) {
  const size = result.bytes ? `, ${fmtSize(result.bytes)}` : '';
  const time = fmtDuration(Date.now() - started);
  if (result.failed.length) {
    log.line(`${sym.fail} ${verb} ${plural(result.done, 'change')}${size} in ${time}; ${c.red(`${result.failed.length} failed`)}`);
    process.exitCode = 1;
  } else {
    log.line(`${sym.ok} ${verb} ${plural(result.done, 'change')}${size} in ${time}`);
  }
}

/* -------------------------------------------------------------- commands */

async function testCommand(ctx) {
  const { cfg } = ctx;
  const info = await ctx.pool.info();
  log.line(`${sym.ok} logged in to ${cfg.host} as ${cfg.user}${info.transport ? ` over ${info.transport}` : ''}`);
  if (info.exists) log.line(`${sym.ok} remote directory ${info.root} exists`);
  else log.line(`${sym.pending} remote directory ${info.root} does not exist yet; the first push creates it`);
  log.line(`${sym.ok} local directory ${ctx.localRoot}`);
  if (!info.transport) {
    log.line(c.gray('note: plain FTP sends the password unencrypted; set "secure": true if the server supports FTPS'));
  }
}

async function pushCommand(ctx, opts, paths) {
  const scope = toScope(ctx, paths);
  if (ctx.state.size === 0 && !opts.all && opts.compare === undefined) {
    log.line(c.gray('first sync: comparing with the server so existing files are not uploaded again…'));
  }
  const plan = await planPush(ctx, {
    all: opts.all,
    compare: opts.compare,
    deletes: ctx.cfg.deleteRemote,
    scope,
  });
  if (plan.compared && plan.adopt.length) {
    log.line(c.gray(`${plural(plan.adopt.length, 'file')} already on the server`));
  }
  const removals = plan.deletes.length + plan.rmdirs.length;
  const total = plan.uploads.length + removals;
  if (plan.keptRemote) {
    log.line(c.gray(`${plural(plan.keptRemote, 'local deletion')} not pushed: deleting on the server is off`));
  }

  if (opts.dryRun) {
    printPushPlan(plan);
    log.line(c.gray(`dry run: would upload ${plural(plan.uploads.length, 'file')} (${fmtSize(plan.bytes)}) and make ${plural(removals, 'deletion')} on the server`));
    return;
  }
  if (!total) {
    await executePush(ctx, plan);
    log.line(`${sym.ok} nothing to push`);
    return;
  }
  log.line(`pushing to ${ctx.cfg.target}`);
  const started = Date.now();
  printResult('pushed', await executePush(ctx, plan), started);
}

async function pullCommand(ctx, opts, paths) {
  const scope = toScope(ctx, paths);
  log.line(c.gray(`checking ${ctx.cfg.target}…`));
  const plan = await planPull(ctx, { force: opts.force, deletes: opts.delete, scope });
  const total = plan.downloads.length + plan.deletes.length;

  if (opts.dryRun) {
    printPullPlan(plan);
    log.line(c.gray(`dry run: would download ${plural(plan.downloads.length, 'file')} (${fmtSize(plan.bytes)}) and delete ${plan.deletes.length} locally`));
    return;
  }
  const started = Date.now();
  const result = await executePull(ctx, plan);
  if (total) printResult('pulled', result, started);
  else log.line(`${sym.ok} nothing to pull: you are up to date`);
  printPullNotes(plan);
}

async function statusCommand(ctx, opts, paths) {
  const scope = toScope(ctx, paths);
  log.line(`${c.bold('ftpsync')} ${ctx.localRoot} ${c.gray('→')} ${ctx.cfg.target}`);

  const push = await planPush(ctx, {
    compare: opts.offline ? false : undefined,
    deletes: ctx.cfg.deleteRemote,
    scope,
  });
  const pushCount = push.uploads.length + push.deletes.length + push.rmdirs.length;
  log.line(`\n${c.bold('To push')} ${c.gray(`(${pushCount ? plural(pushCount, 'change') : 'nothing'})`)}`);
  printPushPlan(push);

  if (opts.offline) return;
  const pull = await planPull(ctx, { scope });
  const pullCount = pull.downloads.length + pull.deletes.length;
  log.line(`\n${c.bold('To pull')} ${c.gray(`(${pullCount ? plural(pullCount, 'change') : 'nothing'})`)}`);
  for (const { rel, remote } of pull.downloads) printOp('download', rel, fmtSize(remote.size));
  printPullNotes(pull);
}

async function watchCommand(ctx, opts) {
  let mode = ctx.cfg.mode;
  if (opts.manual) mode = 'manual';
  if (opts.instant) mode = 'instant';
  const watcher = new Watcher(ctx, {
    mode,
    debounce: opts.debounce ?? ctx.cfg.debounce,
    poll: opts.poll ?? 0,
    initial: opts.initial,
  });
  await watcher.start();
}

/* ------------------------------------------------------------------- cli */

const int = (name) => (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number`);
  return n;
};

const program = new Command()
  .name('ftpsync')
  .description('Sync a local folder with an FTP, FTPS or SFTP server: watch and push changes, or pull from the server.')
  .version(pkg.version)
  .option('-c, --config <file>', `config file (default: nearest ${CONFIG_NAME})`)
  .option('--host <host>', 'server host, or a URL like sftp://user@host:22/path')
  .option('--port <port>', 'server port')
  .option('-u, --user <user>', 'username')
  .option('--sftp', 'use SFTP (SSH) instead of FTP')
  .option('--key <file>', 'SSH private key for SFTP')
  .option('--secure', 'use FTPS (explicit TLS)')
  .option('--implicit-tls', 'use FTPS with implicit TLS (usually port 990)')
  .option('-l, --local <dir>', 'local folder to sync')
  .option('-r, --remote <dir>', 'remote folder to sync with')
  .option('-j, --concurrency <n>', 'parallel FTP connections')
  .option('-v, --verbose', 'log FTP commands')
  .showHelpAfterError()
  .addHelpText(
    'after',
    `
Examples:
  $ ftpsync init ssh -p 2222 me@example.com   set up, then pick the server folder
  $ ftpsync watch                push every change as it happens
  $ ftpsync watch --manual       collect changes, push when you press p
  $ ftpsync push                 push everything that changed
  $ ftpsync push src/app.js      push one file (or folder)
  $ ftpsync pull                 download what changed on the server
  $ ftpsync status               what would be pushed / pulled

The password comes from "password" in ${CONFIG_NAME}, the ${PASSWORD_ENV}
environment variable, or a prompt.`,
  );

program
  .command('init [connection...]')
  .description(`set up ${CONFIG_NAME}: paste how you connect, then pick the server folder`)
  .option('-y, --yes', 'write the config without asking questions')
  .addHelpText(
    'after',
    `
The connection can be written the way you already have it:
  $ ftpsync init ssh -p 65002 user@203.0.113.7
  $ ftpsync init sftp://user@example.com:2222/var/www
  $ ftpsync init ftp://user@ftp.example.com
  $ ftpsync init user@example.com:/var/www
  $ ftpsync init              (asks, and accepts pasted "Host: … Username: …" text)`,
  )
  .allowUnknownOption()
  .allowExcessArguments()
  .action((words, opts, command) => initCommand(words, command.optsWithGlobals()));

program
  .command('watch')
  .description('watch the folder and push changes, instantly or on demand')
  .addOption(new Option('-m, --manual', 'queue changes and push when you press p').conflicts('instant'))
  .option('-i, --instant', 'push changes as soon as they happen')
  .option('--poll <seconds>', 'also pull changes from the server every N seconds', int('--poll'))
  .option('--debounce <ms>', 'quiet time before an instant push', int('--debounce'))
  .option('--no-initial', 'ignore changes made while ftpsync was not running')
  .option('--no-delete', 'never delete files on the server')
  .addHelpText(
    'after',
    `
Keys while watching:
  p / Enter  push now          d  pull from the server
  a          toggle auto push  s  show pending changes
  r          rescan            c  clear pending changes
  q          quit

Without a terminal, send the same letters as lines on stdin, or
"kill -USR2 <pid>" to push.`,
  )
  .action(withContext(watchCommand, { keepAlive: true }));

program
  .command('push [paths...]')
  .description('upload local changes (all, or only the given paths)')
  .option('-n, --dry-run', 'show what would be uploaded or deleted')
  .option('-a, --all', 'upload every file, even unchanged ones')
  .option('--compare', 'compare with the server listing instead of the last sync')
  .option('--no-delete', 'do not delete files on the server')
  .action(withContext(pushCommand));

program
  .command('pull [paths...]')
  .description('download changes from the server (all, or only the given paths)')
  .option('-n, --dry-run', 'show what would be downloaded or deleted')
  .option('--delete', 'delete local files that were deleted on the server')
  .option('-f, --force', 'overwrite local changes and restore locally deleted files')
  .action(withContext(pullCommand));

program
  .command('status [paths...]')
  .description('show what would be pushed and pulled')
  .option('--offline', 'only show local changes, do not contact the server')
  .action(withContext(statusCommand));

program
  .command('test')
  .description('check the connection and the remote folder')
  .action(withContext(testCommand));

/**
 * `init` takes a pasted command such as "ssh -p 65002 -l me host", whose
 * flags must not be read as ftpsync's own options: hand it over untouched.
 */
function rawInit(argv) {
  const opts = {};
  let i = 0;
  for (; i < argv.length && argv[i] !== 'init'; i++) {
    if (argv[i] === '-c' || argv[i] === '--config') opts.config = argv[++i];
    else if (argv[i] === '-v' || argv[i] === '--verbose') opts.verbose = true;
    else return null;
  }
  if (argv[i] !== 'init') return null;
  const words = [];
  for (const arg of argv.slice(i + 1)) {
    if (arg === '-h' || arg === '--help') return null;
    if (arg === '-y' || arg === '--yes') opts.yes = true;
    else words.push(arg);
  }
  return { words, opts };
}

const init = rawInit(process.argv.slice(2));
if (init) {
  try {
    await initCommand(init.words, init.opts);
  } catch (err) {
    log.error(err.message);
    process.exitCode = 1;
  }
} else {
  await program.parseAsync();
}
