# ftpsync

A small command line tool to keep a local folder in sync with an FTP, FTPS or SFTP (SSH) server.

- **watch** a folder and push changes **instantly**, or queue them and push **when you want** (press `p`)
- **push** what changed since the last sync, or only some paths
- **pull** what changed on the server, without overwriting your unpushed edits
- **set up** by pasting how you connect (`ssh -p 65002 user@host`, a URL…) and browsing the server for the folder
- FTP, FTPS (explicit or implicit TLS) and SFTP, parallel connections, automatic reconnects

## Install

Requires Node.js 22.12 or newer.

```sh
cd ftp-sync
npm install
npm link        # makes the `ftpsync` command available everywhere
```

## Quick start

```sh
cd ~/sites/my-site
ftpsync init ssh -p 65002 user@203.0.113.7
ftpsync watch         # push every change as you save
```

`init` understands the connection however you have it written down, logs in
(asking for the password if your SSH keys don't work), and lets you **browse
the server with the arrow keys** to pick the folder to sync with:

```
Where on the server should your files go?  /home/user
❯ ✔ Use this folder: /home/user  2 files (.bashrc, .profile)
  domains/
  public_html/  link
  + New folder here…
  ✎ Type a path…
  ↑↓ move · enter choose
```

Then it asks for the local folder and **what to sync**: everything, everything
except some files and folders (a blacklist), or only some (a whitelist). For the
last two it shows the files and folders of both sides with check boxes:

```
Check what to sync  /
  ✔ Done  syncing only: /public/, /src/app.js
  [x] public/
❯ [-] src/  some inside · only here
  [ ] uploads/  only on server
  [ ] .env  ignored by .env · only here
  [ ] README.md
  ✎ Type a pattern…  like *.log, /uploads or cache/
  space check · enter/→ open folder · Done when finished
```

Finally it asks for the upload mode and writes `.ftpsync.json`.
Connections it understands:

```
ssh -p 65002 user@203.0.113.7          sftp -P 2222 -i ~/.ssh/key user@host
sftp://user@example.com:2222/var/www   ftp://user:pass@ftp.example.com
user@example.com:/var/www              lftp -u user,pass -p 21 ftp.example.com
ftp.example.com 21                     Host: … / Username: … / Port: … (pasted from a hosting panel)
```

Or collect changes and push them yourself:

```sh
ftpsync watch --manual
```

## Commands

| Command | What it does |
| --- | --- |
| `ftpsync init [connection]` | Set up `.ftpsync.json`: parse the connection, log in, browse for the folder (`-y`: just write it) |
| `ftpsync watch` | Watch the folder and push changes |
| `ftpsync push [paths…]` | Upload what changed and delete what you deleted |
| `ftpsync pull [paths…]` | Download what changed on the server |
| `ftpsync status [paths…]` | Show what would be pushed and pulled |
| `ftpsync test` | Check login and the remote folder |

### watch

```
ftpsync watch [--manual | --instant] [--poll <seconds>] [--debounce <ms>] [--no-initial] [--no-delete]
```

- **instant** (default): changes are pushed after a short quiet period (`--debounce`, 300 ms).
- **manual**: changes are listed as they happen and pushed when you press `p`.
- `--poll 30` also pulls changes from the server every 30 seconds.
- Changes made while ftpsync was not running are picked up at start (skip with `--no-initial`).

Keys while watching:

| Key | Action |
| --- | --- |
| `p` / Enter | push pending changes now |
| `d` | pull changes from the server |
| `a` | toggle instant / manual |
| `s` | list pending changes |
| `r` | rescan the folder |
| `c` | clear the pending list |
| `q` | quit (asks again if changes are pending) |

If ftpsync is not running in a terminal (pm2, systemd…), it reads the same
letters as lines on stdin, and `kill -USR2 <pid>` triggers a push.

### push

```
ftpsync push [paths…] [--dry-run] [--all] [--compare] [--no-delete]
```

- `ftpsync push` uploads files that changed since the last sync and deletes on
  the server the files you deleted locally.
- `ftpsync push css/ index.html` only looks at those paths.
- `--dry-run` shows what would happen without doing it.
- `--all` uploads everything again.
- `--compare` compares with the server listing instead of the last sync.
  This happens automatically on the first sync, so files already on the
  server are not uploaded again.

### pull

```
ftpsync pull [paths…] [--dry-run] [--delete] [--force]
```

- Downloads files that are new or changed on the server.
- A file you changed locally and did not push yet is **not overwritten**; it
  is reported as a conflict. `push` keeps your version, `pull --force` takes
  the server's.
- Files deleted on the server are reported. `--delete` removes them locally too.
- Files you deleted locally are not restored unless you use `--force`.

## Configuration

`.ftpsync.json` is looked up in the current folder and its parents (like git),
or passed with `-c`.

```json
{
  "protocol": "sftp",
  "host": "example.com",
  "port": 22,
  "user": "me",
  "remoteDir": "/var/www/html",
  "localDir": ".",
  "mode": "instant",
  "ignore": [".env", "*.log", "/drafts", "src/**/*.map"],
  "concurrency": 2
}
```

| Key | Default | Description |
| --- | --- | --- |
| `protocol` | `ftp` | `ftp`, `ftps` or `sftp` |
| `host` | | Server. A URL such as `sftp://me@example.com:2222/www` also works |
| `port` | `21` / `22` | 22 for SFTP, 990 for implicit FTPS |
| `user` | `anonymous` / you | For SFTP, your local login name by default |
| `password` | | Better left out: use `FTPSYNC_PASSWORD` or the prompt |
| `secure` | `false` | FTP: `true` for FTPS (explicit TLS), `"implicit"` for implicit TLS |
| `allowSelfSigned` | `false` | FTPS: accept self-signed certificates |
| `privateKey` | | SFTP: key file (default: ssh-agent, then `~/.ssh/id_ed25519`, `id_ecdsa`, `id_rsa`) |
| `passphrase` | | SFTP: key passphrase (or `FTPSYNC_PASSPHRASE`, or a prompt) |
| `agent` | `true` | SFTP: use ssh-agent (`SSH_AUTH_SOCK`) |
| `hostFingerprint` | | SFTP: the server's key, e.g. `SHA256:…`; anything else is refused |
| `strictHostKey` | `false` | SFTP: refuse servers that are not in `known_hosts` |
| `sshConfig` | `true` | SFTP: use `HostName`, `Port`, `User`, `IdentityFile` from `~/.ssh/config` |
| `remoteDir` | `/` (FTP), login folder (SFTP) | Server folder. Relative paths start at your login folder |
| `localDir` | `.` | Local folder, relative to the config file |
| `mode` | `instant` | Default watch mode: `instant` or `manual` |
| `debounce` | `300` | Quiet time (ms) before an instant push |
| `ignore` | `[]` | Patterns to skip, on both sides (see below) |
| `include` | `[]` | Whitelist: when set, only paths matching these patterns are synced (`ignore` still applies) |
| `defaultIgnore` | `true` | Also skip `.git`, `.svn`, `.hg`, `node_modules` |
| `deleteRemote` | `true` | Delete files on the server when you delete them locally |
| `concurrency` | `2` | Parallel FTP connections |
| `timeout` | `30000` | Connection timeout (ms) |

Every option can also be given on the command line (`--host`, `--port`, `-u`,
`--sftp`, `--key`, `--secure`, `--implicit-tls`, `-l/--local`, `-r/--remote`,
`-j/--concurrency`), so ftpsync works without a config file too:

```sh
FTPSYNC_PASSWORD=… ftpsync --host ftp.example.com -u me -r /www -l ./dist push
ftpsync --host sftp://me@example.com:2222/var/www -l ./dist push
```

### SFTP login and host keys

ftpsync logs in like `ssh` does: ssh-agent first, then your keys in `~/.ssh`
(or `privateKey`), then a password (`password`, `FTPSYNC_PASSWORD` or a prompt).

- `~/.ssh/config` is read for the host: `HostName`, `Port`, `User` and
  `IdentityFile` work as they do for `ssh`, so `ftpsync init myserver` is enough
  when `Host myserver` is set up there (`"sshConfig": false` turns this off).
- A key with a passphrase is used through ssh-agent if it is loaded there. On
  macOS, keys whose passphrase is in the Keychain (`UseKeychain yes`) are
  loaded into the agent automatically. Otherwise ftpsync asks for the
  passphrase (or reads `FTPSYNC_PASSPHRASE`) before falling back to a password.

The server's key is checked against `~/.ssh/known_hosts` (plain and hashed
entries). A server whose key changed is refused, as `ssh` would. A server you
never connected to is accepted with a warning that shows its fingerprint;
`init` offers to save that fingerprint as `hostFingerprint`, after which any
other key is refused. Set `strictHostKey` to refuse unknown servers instead.

`-v` prints every FTP command, which helps when a server misbehaves.

### Ignore and include patterns

Patterns work like a simple `.gitignore`:

- `node_modules`, `*.log`: no slash, matches a file or folder name anywhere
- `/config.php`, `dist/cache`: with a slash, matches from the synced folder's root
- A pattern matching a folder matches everything in it

`include` turns the sync into a whitelist. With
`"include": ["/public/", "/index.php", "*.css"]` only the `public` folder, the
top-level `index.php` and CSS files anywhere are pushed, pulled and watched.
A path matching `ignore` is skipped even when `include` lists it.

`.ftpsync.json`, `.ftpsync-state.json`, `.DS_Store` and `Thumbs.db` are always ignored.

## How it tracks changes

After each sync, ftpsync writes the size and modification time of every
synced file, plus the server's timestamp, to `.ftpsync-state.json` next to the
config. That is how it knows:

- which local files changed (compared with the state; nothing is hashed or downloaded)
- which server files changed (compared with a listing of the server)
- which side changed when both differ (a conflict)

Safety rules that follow from it:

- ftpsync only deletes files on the server **that it uploaded or downloaded
  before**. Removing a local folder deletes those files and then the folders
  left empty. Files that only exist on the server are never touched.
- `pull` never overwrites or restores a file with unpushed local changes
  unless you pass `--force`.
- Downloads go to a temporary file first, so an interrupted pull does not
  leave half-written files.

Add `.ftpsync.json` (if it holds a password) and `.ftpsync-state.json` to
`.gitignore`. `ftpsync init` offers to do that.

## Limitations

- FTP servers without `MLSD` only list times to the minute (SFTP is precise to the second). A server-side edit
  that keeps the file size identical and happens within the same minute as the
  last sync is not detected by `pull`.
- Symlinked folders are not synced (locally or on the server); symlinked files are synced as regular files.
  The folder you sync with may itself be a link, e.g. `public_html`.
- Empty folders on the server are not created locally by `pull`.

## Development

```sh
npm test    # local FTP (ftp-srv) and SFTP (ssh2) servers, push/pull/watch end to end
```
