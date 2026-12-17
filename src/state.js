import fs from 'node:fs';

/**
 * Remembers what each file looked like the last time it was synced, so we can
 * tell local edits from remote edits without hashing or re-downloading.
 *
 * Entry: { size, mtime, rtime? }
 *   size, mtime  local file size and mtime (ms) right after the last sync
 *   rtime        remote modification time as listed by the server; absent
 *                right after an upload until the next listing fills it in
 *
 * One state file can hold several targets (e.g. staging and production).
 */
export class State {
  constructor(file, target) {
    this.file = file;
    this.target = target;
    this.files = new Map();
    this.dirty = false;
    this.timer = null;
  }

  static load(file, target) {
    const state = new State(file, target);
    const data = readJson(file);
    const entries = data?.targets?.[target]?.files;
    if (entries) state.files = new Map(Object.entries(entries));
    return state;
  }

  get size() {
    return this.files.size;
  }

  get(rel) {
    return this.files.get(rel);
  }

  has(rel) {
    return this.files.has(rel);
  }

  keys() {
    return [...this.files.keys()];
  }

  /** Paths equal to `dir` or inside it. */
  keysUnder(dir) {
    return this.keys().filter((k) => k === dir || k.startsWith(`${dir}/`));
  }

  set(rel, entry) {
    this.files.set(rel, entry);
    this.touch();
  }

  delete(rel) {
    if (this.files.delete(rel)) this.touch();
  }

  touch() {
    this.dirty = true;
    if (!this.timer) {
      this.timer = setTimeout(() => this.save(), 1000);
      this.timer.unref();
    }
  }

  save() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    const data = readJson(this.file) ?? {};
    data.version = 1;
    data.targets ??= {};
    const files = {};
    for (const key of [...this.files.keys()].sort()) files[key] = this.files.get(key);
    data.targets[this.target] = { files };
    // The *.ftpsync-tmp suffix keeps the watcher from noticing this file.
    const tmp = `${this.file}.${process.pid}.ftpsync-tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data) + '\n');
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read sync state ${file}: ${err.message}`);
  }
}
