/**
 * ftpsync-cli is mostly used as the `ftpsync` command. These are the pieces
 * it is built from, for scripts that want them.
 */

/**
 * parseConnection
 * Parses how you connect to a server (an ssh/sftp/lftp command, a URL,
 * `user@host:path`, or "Host: … Username: …" text) into connection values.
 *
 * @name parseConnection
 * @function
 * @param {String} text The connection text, e.g. `ssh -p 65002 user@203.0.113.7`.
 * @returns {Object} `{ protocol, host, port, user, password, privateKey, remoteDir }` (only what was found).
 */
export { parseConnection } from '../src/connection.js';

/**
 * createFilter
 * Builds the function telling whether a relative path is left out of the sync.
 *
 * @name createFilter
 * @function
 * @param {Object} options `{ ignore, include }`: gitignore-like patterns; `include` is a whitelist.
 * @returns {Function} `isIgnored(relPath, isDir)`
 */
export { createFilter } from '../src/ignore.js';

/**
 * loadConfig
 * Reads `.ftpsync.json` (from the current folder or its parents) and applies the defaults.
 *
 * @name loadConfig
 * @function
 * @param {Object} opts Command line options (`config`, `host`, `port`, `user`, `local`, `remote`…).
 * @returns {Object} The configuration.
 */
export { loadConfig } from '../src/config.js';
