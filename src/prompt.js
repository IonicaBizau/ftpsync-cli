import readline from 'node:readline/promises';
import { c } from './log.js';

export async function ask(question, def) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const hint = def !== undefined && def !== '' ? ` ${c.gray(`(${def})`)}` : '';
    const answer = (await rl.question(`${question}${hint} `)).trim();
    return answer || (def ?? '');
  } finally {
    rl.close();
  }
}

export async function confirm(question, def = false) {
  const answer = (await ask(`${question} ${c.gray(def ? '[Y/n]' : '[y/N]')}`)).toLowerCase();
  if (!answer) return def;
  return answer === 'y' || answer === 'yes';
}

/** Read a line without echoing it (for passwords). */
export function askHidden(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return ask(question);

  return new Promise((resolve) => {
    stdout.write(`${question} `);
    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
        } else if (ch >= ' ') {
          value += ch;
        }
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.resume();
  });
}

/**
 * Arrow-key menu. `items` are { label, hint?, value, done?, quiet? }: `done`
 * is what to print once chosen (default: the label), `quiet` prints nothing.
 * `summary` replaces the title in that final line. Returns the chosen
 * value, or `backValue` when ← / Backspace is pressed (if given).
 * `initial` is the highlighted item's index; `onSpace(item)` returns the
 * value to resolve with when space is pressed (nothing is printed then);
 * `help` replaces the key hints; typing jumps to the next item whose
 * `match` (default: label) starts with the typed character.
 * Without a terminal it falls back to a numbered list.
 */
export async function select(title, items, { backValue, pageSize = 14, summary, initial = 0, onSpace, help } = {}) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    console.log(title);
    items.forEach((item, i) => console.log(`  ${i + 1}) ${item.label}${item.hint ? `  ${item.hint}` : ''}`));
    for (;;) {
      const n = Number(await ask('Number:'));
      if (n >= 1 && n <= items.length) return items[n - 1].value;
    }
  }

  const { emitKeypressEvents, moveCursor, clearScreenDown } = await import('node:readline');
  emitKeypressEvents(stdin);
  const width = () => Math.max(20, (stdout.columns || 80) - 1);
  const fit = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  let index = Math.min(Math.max(0, initial), items.length - 1);
  let rendered = 0;

  const render = () => {
    if (rendered) {
      moveCursor(stdout, 0, -rendered);
      clearScreenDown(stdout);
    }
    const start = Math.min(Math.max(0, index - Math.floor(pageSize / 2)), Math.max(0, items.length - pageSize));
    const lines = [fit(title, width())];
    items.slice(start, start + pageSize).forEach((item, i) => {
      const active = start + i === index;
      const label = fit(item.label, width() - 4);
      const room = width() - 4 - label.length - 2;
      const hint = item.hint && room > 3 ? `  ${c.gray(fit(item.hint, room))}` : '';
      lines.push(active ? `${c.cyan('❯')} ${c.bold(label)}${hint}` : `  ${label}${hint}`);
    });
    const back = backValue !== undefined ? ' · ← back' : '';
    lines.push(c.gray(`  ${help ?? `↑↓ move · enter choose${back}`}${items.length > pageSize ? ` · ${index + 1}/${items.length}` : ''}`));
    stdout.write(`${lines.join('\n')}\n`);
    rendered = lines.length;
  };

  return new Promise((resolve) => {
    const finish = (value, item) => {
      stdin.off('keypress', onKey);
      stdin.setRawMode(false);
      stdin.pause();
      moveCursor(stdout, 0, -rendered);
      clearScreenDown(stdout);
      if (item && !item.quiet) {
        const label = item.done ?? item.label;
        stdout.write(`${fit(summary ?? title, Math.max(10, width() - label.length - 3))} ${c.cyan(label)}\n`);
      }
      resolve(value);
    };
    const onKey = (str, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        stdin.setRawMode(false);
        stdout.write('\n');
        process.exit(130);
      }
      if (key.name === 'space' && onSpace) {
        const value = onSpace(items[index]);
        if (value !== undefined) return finish(value, null);
        return;
      }
      if (key.name === 'up') index = (index - 1 + items.length) % items.length;
      else if (key.name === 'down') index = (index + 1) % items.length;
      else if (key.name === 'pageup') index = Math.max(0, index - pageSize);
      else if (key.name === 'pagedown') index = Math.min(items.length - 1, index + pageSize);
      else if (key.name === 'home') index = 0;
      else if (key.name === 'end') index = items.length - 1;
      else if (key.name === 'return' || key.name === 'enter' || key.name === 'right') {
        return finish(items[index].value, items[index]);
      } else if ((key.name === 'left' || key.name === 'backspace') && backValue !== undefined) {
        return finish(backValue, null);
      } else if (str && /^[\w.-]$/.test(str)) {
        // Jump to the next item starting with the typed character.
        const lower = str.toLowerCase();
        for (let step = 1; step <= items.length; step++) {
          const i = (index + step) % items.length;
          if ((items[i].match ?? items[i].label).toLowerCase().startsWith(lower)) {
            index = i;
            break;
          }
        }
      } else return;
      render();
    };
    stdin.setRawMode(true);
    stdin.on('keypress', onKey);
    stdin.resume();
    render();
  });
}
