import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import FtpSrv from 'ftp-srv';
import ssh2 from 'ssh2';
import { startSftpServer } from './fixtures/sftp-server.js';

const CLI = fileURLToPath(new URL('../bin/ftpsync.js', import.meta.url));
const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const quietLog = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
quietLog.child = () => quietLog;

/** A local FTP or SFTP server serving `root`, with user tester / secret. */
export async function startServer(protocol, root, port, { publicKey, hostKey } = {}) {
  if (protocol === 'sftp') {
    hostKey ??= ssh2.utils.generateKeyPairSync('ed25519').private;
    const server = await startSftpServer({ root, port, user: 'tester', password: 'secret', publicKey, hostKey });
    return () => new Promise((resolve) => server.close(resolve));
  }
  const server = new FtpSrv({
    url: `ftp://127.0.0.1:${port}`,
    pasv_url: '127.0.0.1',
    pasv_min: port + 1,
    pasv_max: port + 200,
    anonymous: false,
    log: quietLog,
  });
  server.on('login', ({ username, password }, resolve, reject) => {
    if (username === 'tester' && password === 'secret') resolve({ root });
    else reject(new Error('bad login'));
  });
  await server.listen();
  return () => server.close();
}

/** Environment for the CLI: no real ssh-agent, keys or known_hosts from the user. */
export function cliEnv(home) {
  const env = { ...process.env, NO_COLOR: '1', HOME: home };
  delete env.SSH_AUTH_SOCK;
  return env;
}

/** The same push / pull / watch scenarios, against an FTP or an SFTP server. */
export function defineSuite(protocol) {
describe(protocol, () => {
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ftpsync-test-'));
const serverRoot = path.join(tmp, 'server');
const local = path.join(tmp, 'local');
const remote = path.join(serverRoot, 'site');
const port = 21000 + Math.floor(Math.random() * 4000);
let stopServer;
const env = cliEnv(tmp);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const read = (file) => fs.readFileSync(file, 'utf8');
const exists = (file) => fs.existsSync(file);

async function ftpsync(...args) {
  const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
    cwd: local,
    env,
  });
  return stdout + stderr;
}

/** Start `ftpsync watch`, returning helpers to send commands and stop it. */
function watch(...args) {
  const child = spawn(process.execPath, [CLI, 'watch', ...args], {
    cwd: local,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  return {
    get output() {
      return output;
    },
    send: (cmd) => child.stdin.write(`${cmd}\n`),
    waitFor: async (pattern, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pattern.test(output)) return;
        await sleep(50);
      }
      throw new Error(`timed out waiting for ${pattern}\n${output}`);
    },
    stop: () =>
      new Promise((resolve) => {
        child.on('exit', resolve);
        child.stdin.write('q\nq\n');
      }),
  };
}

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(50);
  }
  assert.fail('condition not met in time');
}

before(async () => {
  fs.mkdirSync(serverRoot, { recursive: true });
  stopServer = await startServer(protocol, serverRoot, port);

  write(path.join(local, '.ftpsync.json'), JSON.stringify({
    protocol,
    host: '127.0.0.1',
    port,
    user: 'tester',
    password: 'secret',
    remoteDir: '/site',
    concurrency: 2,
    ignore: ['*.log'],
  }));
  write(path.join(local, 'index.html'), '<h1>hi</h1>');
  write(path.join(local, 'css/style.css'), 'body {}');
  write(path.join(local, 'js/lib/util.js'), 'export {}');
  write(path.join(local, 'debug.log'), 'ignored by config');
  write(path.join(local, 'node_modules/pkg/index.js'), 'ignored by default');
});

after(async () => {
  await stopServer?.();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('push uploads files and skips ignored ones', async () => {
  const out = await ftpsync('push');
  assert.match(out, /pushed 3 changes/);
  assert.equal(read(path.join(remote, 'index.html')), '<h1>hi</h1>');
  assert.equal(read(path.join(remote, 'js/lib/util.js')), 'export {}');
  assert.ok(!exists(path.join(remote, 'debug.log')));
  assert.ok(!exists(path.join(remote, 'node_modules')));
  assert.ok(!exists(path.join(remote, '.ftpsync.json')));
  assert.ok(!exists(path.join(remote, '.ftpsync-state.json')));
});

test('a second push has nothing to do', async () => {
  assert.match(await ftpsync('push'), /nothing to push/);
});

test('push sends edits and deletions, and removes deleted folders', async () => {
  await sleep(20);
  write(path.join(local, 'index.html'), '<h1>edited</h1>');
  fs.rmSync(path.join(local, 'js'), { recursive: true });
  const dry = await ftpsync('push', '--dry-run');
  assert.match(dry, /✗ js\//);
  assert.match(dry, /↑ index.html/);
  assert.equal(read(path.join(remote, 'index.html')), '<h1>hi</h1>');

  await ftpsync('push');
  assert.equal(read(path.join(remote, 'index.html')), '<h1>edited</h1>');
  assert.ok(!exists(path.join(remote, 'js')));
});

test('push with paths only pushes those paths', async () => {
  await sleep(20);
  write(path.join(local, 'a.txt'), 'a');
  write(path.join(local, 'b.txt'), 'b');
  await ftpsync('push', 'a.txt');
  assert.ok(exists(path.join(remote, 'a.txt')));
  assert.ok(!exists(path.join(remote, 'b.txt')));
  await ftpsync('push');
  assert.ok(exists(path.join(remote, 'b.txt')));
});

test('pull downloads server changes and keeps unpushed local edits', async () => {
  write(path.join(remote, 'new/from-server.txt'), 'hello from the server');
  write(path.join(remote, 'css/style.css'), 'body { color: red }');
  write(path.join(remote, 'a.txt'), 'server version of a');
  await sleep(20);
  write(path.join(local, 'a.txt'), 'local edit of a, not pushed');

  const out = await ftpsync('pull');
  assert.match(out, /↓ new\/from-server.txt/);
  assert.match(out, /! a.txt/);
  assert.equal(read(path.join(local, 'new/from-server.txt')), 'hello from the server');
  assert.equal(read(path.join(local, 'css/style.css')), 'body { color: red }');
  assert.equal(read(path.join(local, 'a.txt')), 'local edit of a, not pushed');

  await ftpsync('pull', '--force');
  assert.equal(read(path.join(local, 'a.txt')), 'server version of a');
  assert.match(await ftpsync('pull'), /nothing to pull/);
});

test('pull --delete removes files deleted on the server', async () => {
  fs.rmSync(path.join(remote, 'b.txt'));
  const out = await ftpsync('pull');
  assert.match(out, /deleted on the server/);
  assert.ok(exists(path.join(local, 'b.txt')));
  await ftpsync('pull', '--delete');
  assert.ok(!exists(path.join(local, 'b.txt')));
});

test('first sync without state compares with the server', async () => {
  fs.rmSync(path.join(local, '.ftpsync-state.json'));
  await sleep(20);
  write(path.join(local, 'fresh.txt'), 'only local');
  const out = await ftpsync('push');
  assert.match(out, /already on the server/);
  assert.match(out, /pushed 1 change/);
  assert.match(out, /↑ fresh.txt/);
});

test('watch --instant pushes changes as they happen', async () => {
  const w = watch('--instant');
  try {
    await w.waitFor(/watching in instant mode/);
    write(path.join(local, 'live/now.txt'), 'instant');
    // Wait for the whole content: the server creates the file before the data arrives.
    await until(() => exists(path.join(remote, 'live/now.txt')) && read(path.join(remote, 'live/now.txt')) === 'instant');
    await w.waitFor(/pushed/);

    fs.rmSync(path.join(local, 'live'), { recursive: true });
    await until(() => !exists(path.join(remote, 'live')));
  } finally {
    await w.stop();
  }
});

test('watch --manual waits for the push command', async () => {
  const w = watch('--manual');
  try {
    await w.waitFor(/watching in manual mode/);
    write(path.join(local, 'later.txt'), 'manual');
    await w.waitFor(/later.txt changed · 1 pending/);
    await sleep(300);
    assert.ok(!exists(path.join(remote, 'later.txt')));

    w.send('p');
    await w.waitFor(/pushed 1 change/);
    assert.equal(read(path.join(remote, 'later.txt')), 'manual');
  } finally {
    await w.stop();
  }
});

test('watch pulls server changes without pushing them back', async () => {
  const w = watch('--instant');
  try {
    await w.waitFor(/watching in instant mode/);
    write(path.join(remote, 'pulled.txt'), 'from server');
    w.send('d');
    await w.waitFor(/pulled 1 file/);
    assert.equal(read(path.join(local, 'pulled.txt')), 'from server');
    await sleep(800);
    assert.doesNotMatch(w.output, /↑ pulled.txt/);
  } finally {
    await w.stop();
  }
});

test('"include" syncs only the whitelisted files, both ways', async () => {
  const dir = path.join(tmp, 'whitelist');
  const server = path.join(serverRoot, 'only');
  write(path.join(dir, '.ftpsync.json'), JSON.stringify({
    protocol, host: '127.0.0.1', port, user: 'tester', password: 'secret',
    remoteDir: '/only', include: ['/public/', 'index.php'], ignore: ['*.log'],
  }));
  write(path.join(dir, 'public/index.html'), 'page');
  write(path.join(dir, 'public/debug.log'), 'log');
  write(path.join(dir, 'lib/index.php'), '<?php');
  write(path.join(dir, 'lib/other.php'), '<?php');
  write(path.join(dir, 'README.md'), 'readme');
  write(path.join(dir, 'secret/key.txt'), 'key');
  const sync = async (...args) => {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { cwd: dir, env });
    return stdout + stderr;
  };

  await sync('push');
  assert.equal(read(path.join(server, 'public/index.html')), 'page');
  assert.equal(read(path.join(server, 'lib/index.php')), '<?php');
  for (const skipped of ['public/debug.log', 'lib/other.php', 'README.md', 'secret']) {
    assert.equal(exists(path.join(server, skipped)), false, `${skipped} should not be uploaded`);
  }

  write(path.join(server, 'public/new.css'), 'css');
  write(path.join(server, 'notes.txt'), 'server only');
  await sync('pull');
  assert.equal(read(path.join(dir, 'public/new.css')), 'css');
  assert.equal(exists(path.join(dir, 'notes.txt')), false);

  const child = spawn(process.execPath, [CLI, 'watch', '--instant'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  try {
    await until(() => /watching in instant mode/.test(output));
    write(path.join(dir, 'drafts/todo.txt'), 'not synced');
    write(path.join(dir, 'public/app.js'), 'js');
    await until(() => exists(path.join(server, 'public/app.js')));
    await sleep(800);
    assert.equal(exists(path.join(server, 'drafts')), false, output);
  } finally {
    await new Promise((resolve) => {
      child.on('exit', resolve);
      child.stdin.write('q\nq\n');
    });
  }
});
});
}
