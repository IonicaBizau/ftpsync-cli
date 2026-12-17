import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ssh2 from 'ssh2';
import { cliEnv, defineSuite, startServer } from './suite.js';

defineSuite('sftp');

const CLI = fileURLToPath(new URL('../bin/ftpsync.js', import.meta.url));
const run = promisify(execFile);

describe('sftp authentication and host keys', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ftpsync-ssh-'));
  const local = path.join(tmp, 'local');
  const port = 25000 + Math.floor(Math.random() * 4000);
  const env = cliEnv(tmp);
  const userKey = ssh2.utils.generateKeyPairSync('ed25519');
  const hostKey = ssh2.utils.generateKeyPairSync('ed25519');
  const keyFile = path.join(tmp, 'id_test');
  let stopServer;

  const ftpsync = async (config, ...args) => {
    fs.writeFileSync(path.join(local, '.ftpsync.json'), JSON.stringify({
      host: `sftp://tester@127.0.0.1:${port}/site`,
      ...config,
    }));
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { cwd: local, env });
      return { code: 0, out: stdout + stderr };
    } catch (err) {
      return { code: err.code, out: err.stdout + err.stderr };
    }
  };

  before(async () => {
    fs.mkdirSync(path.join(tmp, 'server'), { recursive: true });
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(local, 'a.txt'), 'a');
    fs.writeFileSync(keyFile, userKey.private, { mode: 0o600 });
    stopServer = await startServer('sftp', path.join(tmp, 'server'), port, {
      publicKey: userKey.public,
      hostKey: hostKey.private,
    });
  });

  after(async () => {
    await stopServer?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('logs in with a private key', async () => {
    const { code, out } = await ftpsync({ privateKey: keyFile }, 'push');
    assert.equal(code, 0, out);
    assert.equal(fs.readFileSync(path.join(tmp, 'server/site/a.txt'), 'utf8'), 'a');
  });

  test('reports a failed login', async () => {
    const { code, out } = await ftpsync({ password: 'wrong' }, 'test');
    assert.equal(code, 1);
    assert.match(out, /Login failed for tester@127\.0\.0\.1 \(tried password\)/);
  });

  test('warns about unknown hosts, refuses them in strict mode', async () => {
    const loose = await ftpsync({ password: 'secret' }, 'test');
    assert.equal(loose.code, 0, loose.out);
    assert.match(loose.out, /is not in ~\/\.ssh\/known_hosts/);
    const strict = await ftpsync({ password: 'secret', strictHostKey: true }, 'test');
    assert.equal(strict.code, 1);
  });

  test('accepts the host key from known_hosts and refuses a changed one', async () => {
    const sshDir = path.join(tmp, '.ssh');
    fs.mkdirSync(sshDir, { recursive: true });
    const hostEntry = (pub) => `[127.0.0.1]:${port} ${pub}`;
    fs.writeFileSync(path.join(sshDir, 'known_hosts'), `${hostEntry(hostKey.public)}\n`);
    const ok = await ftpsync({ password: 'secret', strictHostKey: true }, 'test');
    assert.equal(ok.code, 0, ok.out);

    const other = ssh2.utils.generateKeyPairSync('ed25519');
    fs.writeFileSync(path.join(sshDir, 'known_hosts'), `${hostEntry(other.public)}\n`);
    const bad = await ftpsync({ password: 'secret' }, 'test');
    assert.equal(bad.code, 1);
    assert.match(bad.out, /HOST KEY MISMATCH/);
    fs.rmSync(path.join(sshDir, 'known_hosts'));
  });

  test('checks a pinned fingerprint', async () => {
    const parsed = ssh2.utils.parseKey(hostKey.public);
    const { fingerprint } = await import('../src/sftp.js');
    const fp = fingerprint(parsed.getPublicSSH());
    assert.equal((await ftpsync({ password: 'secret', hostFingerprint: fp }, 'test')).code, 0);
    assert.equal((await ftpsync({ password: 'secret', hostFingerprint: 'SHA256:nope' }, 'test')).code, 1);
  });
});

describe('sftp keys with a passphrase and ~/.ssh/config', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ftpsync-keys-'));
  const home = path.join(tmp, 'home');
  const sshDir = path.join(home, '.ssh');
  const local = path.join(tmp, 'local');
  const port = 29000 + Math.floor(Math.random() * 900);
  const plain = ssh2.utils.generateKeyPairSync('ed25519');
  const locked = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'open sesame', cipher: 'aes256-ctr' });
  let stopServer;
  let agent;

  const ftpsync = async (extraEnv, ...args) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
        cwd: local,
        env: { ...cliEnv(home), ...extraEnv },
      });
      return { code: 0, out: stdout + stderr };
    } catch (err) {
      return { code: err.code, out: err.stdout + err.stderr };
    }
  };

  before(async () => {
    fs.mkdirSync(path.join(tmp, 'server'), { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(local, 'a.txt'), 'a');
    // The id_ed25519 in ~/.ssh has a passphrase; the server knows its public key.
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), locked.private, { mode: 0o600 });
    fs.writeFileSync(path.join(local, '.ftpsync.json'), JSON.stringify({ protocol: 'sftp', host: 'myserver', remoteDir: '/site' }));
    // A Host alias, like the user's: real host name, port and user come from ~/.ssh/config.
    fs.writeFileSync(path.join(sshDir, 'config'), `Host myserver\n  HostName 127.0.0.1\n  Port ${port}\n  User tester\n\nHost *\n  UseKeychain yes\n`);
    stopServer = await startServer('sftp', path.join(tmp, 'server'), port, { publicKey: locked.public });
  });

  after(async () => {
    agent?.kill();
    await stopServer?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('says which key needs a passphrase when it cannot ask', async () => {
    const { code, out } = await ftpsync({}, 'test');
    assert.equal(code, 1);
    assert.match(out, /No way to log in to tester@myserver/);
  });

  test('uses the passphrase from FTPSYNC_PASSPHRASE, with host, port and user from ~/.ssh/config', async () => {
    const { code, out } = await ftpsync({ FTPSYNC_PASSPHRASE: 'open sesame' }, 'push');
    assert.equal(code, 0, out);
    assert.equal(fs.readFileSync(path.join(tmp, 'server/site/a.txt'), 'utf8'), 'a');
  });

  test('uses the key through ssh-agent without asking', { skip: !fs.existsSync('/usr/bin/ssh-agent') || !fs.existsSync('/usr/bin/ssh-keygen') }, async () => {
    const sock = path.join(tmp, 'agent.sock');
    const { spawn } = await import('node:child_process');
    agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', sock], { stdio: 'ignore' });
    for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
    // Add the same key, unencrypted, to the agent (as the Keychain would).
    const loose = path.join(tmp, 'agent_key');
    fs.writeFileSync(loose, locked.private, { mode: 0o600 });
    await run('/usr/bin/ssh-keygen', ['-q', '-p', '-P', 'open sesame', '-N', '', '-f', loose]);
    await run('/usr/bin/ssh-add', ['-q', loose], { env: { ...process.env, SSH_AUTH_SOCK: sock } });

    fs.writeFileSync(path.join(local, 'b.txt'), 'b');
    const { code, out } = await ftpsync({ SSH_AUTH_SOCK: sock }, 'push');
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /[Pp]assphrase|[Pp]assword/);
    assert.equal(fs.readFileSync(path.join(tmp, 'server/site/b.txt'), 'utf8'), 'b');
  });

  test('a key named by IdentityFile is used instead of the default ones', async () => {
    fs.writeFileSync(path.join(sshDir, 'custom'), plain.private, { mode: 0o600 });
    fs.writeFileSync(path.join(sshDir, 'config'), `Host myserver\n  HostName 127.0.0.1\n  Port ${port}\n  User tester\n  IdentityFile ~/.ssh/custom\n`);
    const { code, out } = await ftpsync({}, 'test');
    // The server only accepts the locked key: the custom key is tried and refused.
    assert.equal(code, 1);
    assert.match(out, /tried ~\/\.ssh\/custom\)/, out);
  });
});
