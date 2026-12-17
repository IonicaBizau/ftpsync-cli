## Documentation

You can see below the API reference of this module.

### `parseConnection(text)` <sup><small><kbd>function</kbd></small></sup>

Parses how you connect to a server (an ssh/sftp/lftp command, a URL, `user@host:path`, or "Host: … Username: …" text) into connection values.

#### Params
- **String** `text`: The connection text, e.g. `ssh -p 65002 user@203.0.113.7`.

#### Return
- **Object** `{ protocol, host, port, user, password, privateKey, remoteDir }` (only what was found).

### `createFilter(options)` <sup><small><kbd>function</kbd></small></sup>

Builds the function telling whether a relative path is left out of the sync.

#### Params
- **Object** `options`: `{ ignore, include }`: gitignore-like patterns; `include` is a whitelist.

#### Return
- **Function** `isIgnored(relPath, isDir)`

### `loadConfig(opts)` <sup><small><kbd>function</kbd></small></sup>

Reads `.ftpsync.json` (from the current folder or its parents) and applies the defaults.

#### Params
- **Object** `opts`: Command line options (`config`, `host`, `port`, `user`, `local`, `remote`…).

#### Return
- **Object** The configuration.

### `shellSplit()` <sup><small><kbd>function</kbd></small></sup>

Split like a shell would: spaces separate, quotes group.

### `parseTarget()` <sup><small><kbd>function</kbd></small></sup>

[user[:password]@]host[:port | :path]

### `compile()` <sup><small><kbd>function</kbd></small></sup>

Patterns are a gitignore-like subset:
  - a pattern without "/" matches any path segment: `node_modules`, `*.log`
  - a pattern with "/" matches from the sync root: `dist/cache`, `/config.php`
  - a pattern matching a folder also matches everything in it

### `matches()` <sup><small><kbd>function</kbd></small></sup>

Does `m` match the path (split in `parts`) or one of its parent folders?

### `mayContain()` <sup><small><kbd>function</kbd></small></sup>

Could something inside the folder `parts` match `m`?

### `matchingPattern()` <sup><small><kbd>function</kbd></small></sup>

The first pattern in `patterns` that matches `rel` (itself or a parent folder), or null.

### `createFilter()` <sup><small><kbd>function</kbd></small></sup>

Build a function telling whether a relative (posix) path is left out of the sync.

A path is left out when it matches `ignore`, or when `include` (a whitelist) is not empty and the path matches none of it. Pass `isDir` = true while walking folders: a folder that does not match the whitelist itself is still walked when something inside it could match.

### `createIgnore()` <sup><small><kbd>function</kbd></small></sup>

Kept for callers that only ignore.

### `findConfig()` <sup><small><kbd>function</kbd></small></sup>

Look for .ftpsync.json in `dir` and its parents.

### `loadConfig()` <sup><small><kbd>function</kbd></small></sup>

Merge defaults, the config file and command-line options. `opts` holds the global CLI options (config, host, port, user, secure, local, remote, concurrency).

### `finalizeConfig()` <sup><small><kbd>function</kbd></small></sup>

Apply defaults, CLI options and validation to raw config values.

### `resolvePassword()` <sup><small><kbd>function</kbd></small></sup>

Credentials: the password from the config, FTPSYNC_PASSWORD or a prompt. For SFTP, ssh-agent and SSH keys come first, and the password is only asked for when there is nothing else to log in with.

### `askHidden()` <sup><small><kbd>function</kbd></small></sup>

Read a line without echoing it (for passwords).

### `select()` <sup><small><kbd>function</kbd></small></sup>

Arrow-key menu. `items` are { label, hint?, value, done?, quiet? }: `done` is what to print once chosen (default: the label), `quiet` prints nothing. `summary` replaces the title in that final line. Returns the chosen value, or `backValue` when ← / Backspace is pressed (if given). `initial` is the highlighted item's index; `onSpace(item)` returns the value to resolve with when space is pressed (nothing is printed then); `help` replaces the key hints; typing jumps to the next item whose `match` (default: label) starts with the typed character. Without a terminal it falls back to a numbered list.

### `knownHostEntries()` <sup><small><kbd>function</kbd></small></sup>

Entries for host:port in the user's and the system's known_hosts files.

### `verifyHostKey()` <sup><small><kbd>function</kbd></small></sup>

Check the server's key like OpenSSH does: a key listed in known_hosts (or the configured "hostFingerprint") is accepted; a different key of the same type is refused, since someone may be intercepting the connection.

### `publicBlobOf()` <sup><small><kbd>function</kbd></small></sup>

The public key stored in the clear inside an OpenSSH private key file, even an encrypted one.

### `keyFiles()` <sup><small><kbd>function</kbd></small></sup>

The key files to try: "privateKey", else IdentityFile from ~/.ssh/config, else the usual ones.

### `loadKeys()` <sup><small><kbd>function</kbd></small></sup>

Load private keys. Returns { keys: [{ file, key, passphrase }], locked: [{ file, key, pub }] } where `locked` are keys that need a passphrase.

### `loadFromKeychain()` <sup><small><kbd>function</kbd></small></sup>

macOS: put the keys whose passphrase is in the Keychain into ssh-agent (what "UseKeychain yes" gives ssh).

### `unlockKeys()` <sup><small><kbd>function</kbd></small></sup>

Make keys that have a passphrase usable, the way ssh does: a key already in ssh-agent needs nothing; on macOS, keys whose passphrase is in the Keychain are loaded into the agent; otherwise ask for the passphrase (when `ask` is given). Returns the keys unlocked by passphrase; keys still locked are kept in cfg.lockedKeys for the error message.

### `wrap()` <sup><small><kbd>function</kbd></small></sup>

SFTP status errors (no such file, permission denied…) become "refusals" like FTP's 550.

### SftpClient <sup><small><kbd>class</kbd></small></sup>

An SFTP client with the subset of basic-ftp's Client API that FtpPool uses, so FTP and SFTP share the pool, retries and sync logic.

### `hostMatches()` <sup><small><kbd>function</kbd></small></sup>

Does a "Host" line (space-separated patterns, "!" negates) match `host`?

### `readSshConfig()` <sup><small><kbd>function</kbd></small></sup>

What ~/.ssh/config says for `host`, like `ssh` reads it: the first value found wins, except IdentityFile, which adds up. "Match" blocks are skipped. Returns { hostName, port, user, identityFiles, identitiesOnly }.

### `expandIdentityFile()` <sup><small><kbd>function</kbd></small></sup>

Expand ~, %d (home), %u (local user), %h (host) and %r (remote user) in an IdentityFile path.

