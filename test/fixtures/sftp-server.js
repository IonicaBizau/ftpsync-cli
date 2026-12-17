// A minimal SFTP server for tests: serves `root` as "/", accepts one
// user with a password and/or a public key. Not for real use.
import fs from 'node:fs';
import path from 'node:path';
import ssh2 from 'ssh2';

const { Server, utils } = ssh2;
const { STATUS_CODE, flagsToString } = utils.sftp;

function attrsOf(stats) {
  return {
    mode: stats.mode,
    uid: stats.uid,
    gid: stats.gid,
    size: stats.size,
    atime: Math.floor(stats.atimeMs / 1000),
    mtime: Math.floor(stats.mtimeMs / 1000),
  };
}

function statusFor(err) {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return STATUS_CODE.NO_SUCH_FILE;
  if (err.code === 'EACCES' || err.code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
  return STATUS_CODE.FAILURE;
}

export function startSftpServer({ root, port, user, password, publicKey, hostKey }) {
  const allowedKey = publicKey ? utils.parseKey(publicKey) : null;

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.username !== user) return ctx.reject();
      if (ctx.method === 'password' && password && ctx.password === password) return ctx.accept();
      if (ctx.method === 'publickey' && allowedKey && ctx.key.algo === allowedKey.type
        && ctx.key.data.equals(allowedKey.getPublicSSH())) {
        if (!ctx.signature) return ctx.accept();
        if (allowedKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      return ctx.reject(['password', 'publickey']);
    });
    client.on('error', () => {});
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => serveSftp(acceptSftp(), root));
      });
    });
  });

  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function serveSftp(sftp, root) {
  const handles = new Map();
  let nextHandle = 0;
  const real = (p) => path.join(root, path.posix.normalize(path.posix.join('/', p)));
  const newHandle = (value) => {
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(nextHandle++);
    handles.set(handle.toString('hex'), value);
    return handle;
  };
  const get = (handle) => handles.get(handle.toString('hex'));
  const attempt = (reqid, fn) => {
    try {
      fn();
    } catch (err) {
      sftp.status(reqid, statusFor(err));
    }
  };

  sftp
    .on('REALPATH', (reqid, p) => {
      const resolved = path.posix.normalize(path.posix.join('/', p));
      sftp.name(reqid, [{ filename: resolved, longname: resolved, attrs: {} }]);
    })
    .on('STAT', (reqid, p) => attempt(reqid, () => sftp.attrs(reqid, attrsOf(fs.statSync(real(p))))))
    .on('LSTAT', (reqid, p) => attempt(reqid, () => sftp.attrs(reqid, attrsOf(fs.lstatSync(real(p))))))
    .on('OPEN', (reqid, p, flags) =>
      attempt(reqid, () => sftp.handle(reqid, newHandle({ fd: fs.openSync(real(p), flagsToString(flags)) }))))
    .on('READ', (reqid, handle, offset, length) =>
      attempt(reqid, () => {
        const buf = Buffer.alloc(length);
        const n = fs.readSync(get(handle).fd, buf, 0, length, offset);
        if (n === 0) sftp.status(reqid, STATUS_CODE.EOF);
        else sftp.data(reqid, buf.subarray(0, n));
      }))
    .on('WRITE', (reqid, handle, offset, data) =>
      attempt(reqid, () => {
        fs.writeSync(get(handle).fd, data, 0, data.length, offset);
        sftp.status(reqid, STATUS_CODE.OK);
      }))
    .on('FSTAT', (reqid, handle) => attempt(reqid, () => sftp.attrs(reqid, attrsOf(fs.fstatSync(get(handle).fd)))))
    .on('FSETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK))
    .on('SETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK))
    .on('OPENDIR', (reqid, p) =>
      attempt(reqid, () => {
        const dir = real(p);
        const names = fs.readdirSync(dir);
        sftp.handle(reqid, newHandle({ dir, names, done: false }));
      }))
    .on('READDIR', (reqid, handle) =>
      attempt(reqid, () => {
        const h = get(handle);
        if (h.done) return sftp.status(reqid, STATUS_CODE.EOF);
        h.done = true;
        sftp.name(reqid, h.names.map((name) => {
          const attrs = attrsOf(fs.lstatSync(path.join(h.dir, name)));
          return { filename: name, longname: name, attrs };
        }));
      }))
    .on('CLOSE', (reqid, handle) =>
      attempt(reqid, () => {
        const h = get(handle);
        if (h?.fd !== undefined) fs.closeSync(h.fd);
        handles.delete(handle.toString('hex'));
        sftp.status(reqid, STATUS_CODE.OK);
      }))
    .on('MKDIR', (reqid, p) => attempt(reqid, () => { fs.mkdirSync(real(p)); sftp.status(reqid, STATUS_CODE.OK); }))
    .on('RMDIR', (reqid, p) => attempt(reqid, () => { fs.rmdirSync(real(p)); sftp.status(reqid, STATUS_CODE.OK); }))
    .on('REMOVE', (reqid, p) => attempt(reqid, () => { fs.unlinkSync(real(p)); sftp.status(reqid, STATUS_CODE.OK); }))
    .on('RENAME', (reqid, from, to) =>
      attempt(reqid, () => { fs.renameSync(real(from), real(to)); sftp.status(reqid, STATUS_CODE.OK); }));
}
