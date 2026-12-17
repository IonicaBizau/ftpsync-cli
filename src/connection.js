/**
 * Understand the many ways people write down how to reach a server:
 *
 *   ssh -p 65002 user@203.0.113.7
 *   sftp -P 2222 -i ~/.ssh/key user@example.com
 *   sftp://user@example.com:2222/var/www
 *   ftp://user:pass@ftp.example.com
 *   lftp -u user,pass -p 21 ftp.example.com
 *   user@example.com:/var/www         (scp style)
 *   ftp.example.com 21
 *   Host: ftp.example.com  Username: me  Port: 21   (hosting control panels)
 *
 * Returns { protocol, host, port, user, password, privateKey, remoteDir },
 * leaving out what the text does not say.
 */

const COMMANDS = {
  ssh: 'sftp',
  sftp: 'sftp',
  scp: 'sftp',
  rsync: 'sftp',
  ftp: 'ftp',
  lftp: 'ftp',
  ncftp: 'ftp',
  ftps: 'ftps',
};

/** ssh options that take a value (so the value is not mistaken for the host). */
const SSH_VALUE_FLAGS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-J', '-L', '-m', '-O', '-Q', '-R', '-S', '-W', '-w', '-B', '-s']);

const LABELS = [
  [/^(?:s?ftp\s+|ssh\s+)?(?:host\s*name|hostname|host|server(?:\s+address)?|address|ip(?:\s+address)?)$/i, 'host'],
  [/^(?:s?ftp\s+|ssh\s+)?port$/i, 'port'],
  [/^(?:s?ftp\s+|ssh\s+)?(?:user\s*name|username|user|login)$/i, 'user'],
  [/^(?:s?ftp\s+|ssh\s+)?(?:password|pass)$/i, 'password'],
  [/^protocol$/i, 'protocol'],
  [/^(?:directory|folder|path|remote\s+dir(?:ectory)?)$/i, 'remoteDir'],
];

/** Split like a shell would: spaces separate, quotes group. */
export function shellSplit(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  let has = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || current) tokens.push(current);
      current = '';
      has = false;
    } else {
      current += ch;
    }
  }
  if (has || current) tokens.push(current);
  return tokens;
}

function protocolFromName(name) {
  const p = name.toLowerCase();
  if (p === 'ssh' || p === 'sftp' || p === 'scp') return 'sftp';
  if (p === 'ftps' || p === 'ftpes') return 'ftps';
  if (p === 'ftp') return 'ftp';
  return undefined;
}

function parseLabels(text) {
  const out = {};
  // "Label: value" pairs, several per line allowed (two+ spaces or tabs between them).
  for (const line of text.split(/\r?\n/)) {
    for (const part of line.split(/\t+|\s{2,}|\s*[|;]\s*/)) {
      const m = part.match(/^\s*([a-z][a-z ]*?)\s*[:=]\s*(\S.*?)\s*$/i);
      if (!m) continue;
      const rule = LABELS.find(([re]) => re.test(m[1]));
      if (rule && out[rule[1]] === undefined) out[rule[1]] = m[2];
    }
  }
  if (out.protocol) out.protocol = protocolFromName(out.protocol) ?? out.protocol;
  if (out.host?.includes('://')) Object.assign(out, parseUrl(out.host), out.user ? { user: out.user } : {});
  return out;
}

function parseUrl(token) {
  let url;
  try {
    url = new URL(token);
  } catch {
    return {};
  }
  const out = { host: url.hostname };
  const protocol = protocolFromName(url.protocol.slice(0, -1));
  if (protocol) out.protocol = protocol;
  if (url.port) out.port = url.port;
  if (url.username) out.user = decodeURIComponent(url.username);
  if (url.password) out.password = decodeURIComponent(url.password);
  if (url.pathname && url.pathname !== '/') out.remoteDir = decodeURIComponent(url.pathname);
  return out;
}

/** [user[:password]@]host[:port | :path] */
function parseTarget(token) {
  const out = {};
  let rest = token;
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    const userPart = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const colon = userPart.indexOf(':');
    if (colon === -1) out.user = userPart;
    else {
      out.user = userPart.slice(0, colon);
      out.password = userPart.slice(colon + 1);
    }
  }
  const m = rest.match(/^\[([^\]]+)\](?::(.*))?$/) ?? rest.match(/^([^:]+)(?::(.*))?$/);
  if (!m) return out;
  out.host = m[1];
  if (m[2] !== undefined && m[2] !== '') {
    if (/^\d+$/.test(m[2])) out.port = m[2];
    else {
      out.remoteDir = m[2];
      out.protocol = 'sftp'; // user@host:path is scp/ssh syntax
    }
  }
  return out;
}

const looksLikeHost = (token) =>
  token.includes('@') || /^[\w-]+(\.[\w-]+)+(:.*)?$/.test(token) || /^\[.+\]/.test(token) || /^localhost(:.*)?$/.test(token);

export function parseConnection(text) {
  const out = {};
  const trimmed = String(text).trim();
  if (!trimmed) return out;

  const labelled = parseLabels(trimmed);
  if (labelled.host) Object.assign(out, labelled);
  else {
    const tokens = shellSplit(trimmed.replace(/^\$\s*/, ''));
    let protocolHint;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const next = () => tokens[++i];
      const lower = token.toLowerCase();

      if (i === 0 && COMMANDS[lower]) {
        protocolHint = COMMANDS[lower];
      } else if (/^-[pP]$|^--port$/.test(token)) {
        out.port = next();
      } else if (/^-[pP]\d+$/.test(token)) {
        out.port = token.slice(2);
      } else if (/^--port=/.test(token)) {
        out.port = token.split('=')[1];
      } else if (token === '-l') {
        out.user = next();
      } else if (token === '-u' || token === '--user') {
        const [user, password] = (next() ?? '').split(',');
        out.user = user;
        if (password) out.password = password;
      } else if (token === '-i') {
        out.privateKey = next();
      } else if (token === '-o' || /^-o\w/.test(token)) {
        const option = token === '-o' ? next() ?? '' : token.slice(2);
        const [key, value] = option.split(/=|\s+/);
        if (/^port$/i.test(key)) out.port = value;
        else if (/^user$/i.test(key)) out.user = value;
        else if (/^identityfile$/i.test(key)) out.privateKey = value;
        else if (/^hostname$/i.test(key)) out.host = value;
      } else if (SSH_VALUE_FLAGS.has(token)) {
        next();
      } else if (token.startsWith('-')) {
        // other flags, ignored
      } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) {
        Object.assign(out, parseUrl(token));
      } else if (!out.host && looksLikeHost(token)) {
        const target = parseTarget(token);
        if (out.user && target.user === undefined) delete target.user;
        Object.assign(out, target, out.user && !token.includes('@') ? { user: out.user } : {});
      } else if (out.host && /^\d+$/.test(token) && !out.port) {
        out.port = token; // "ftp host 21"
      } else if (!out.host && tokens.length === 1) {
        out.host = token; // a bare hostname without dots
      }
    }
    if (protocolHint && !out.protocol) out.protocol = protocolHint;
  }

  if (out.port !== undefined) {
    const port = Number(out.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) out.port = port;
    else delete out.port;
  }
  if (!out.protocol && out.port) {
    if (out.port === 22) out.protocol = 'sftp';
    else if (out.port === 21) out.protocol = 'ftp';
    else if (out.port === 990) out.protocol = 'ftps';
  }
  if (!out.protocol && out.privateKey) out.protocol = 'sftp';
  for (const key of Object.keys(out)) if (out[key] === undefined || out[key] === '') delete out[key];
  return out;
}
