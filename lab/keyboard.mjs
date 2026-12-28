// Presses keys on the keyboard of a lab machine, and takes pictures of its
// screen, through the control socket of QEMU.
// Usage: node keyboard.mjs SOCKET [TEXT | '<Key>' | '<Ctrl-Alt-Key>' | --picture=FILE]...
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const [socketPath, ...actions] = process.argv.slice(2);
if (!socketPath) throw new Error("Usage: node keyboard.mjs SOCKET [TEXT | '<Key>' | --picture=FILE]...");

// The keys of a US keyboard, as QEMU calls them.
const plain = { ' ': 'spc', '-': 'minus', '=': 'equal', '[': 'bracket_left', ']': 'bracket_right', ';': 'semicolon',
  "'": 'apostrophe', '`': 'grave_accent', '\\': 'backslash', ',': 'comma', '.': 'dot', '/': 'slash' };
const shifted = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  _: '-', '+': '=', '{': '[', '}': ']', ':': ';', '"': "'", '~': '`', '|': '\\', '<': ',', '>': '.', '?': '/' };
const named = { Enter: 'ret', Escape: 'esc', Backspace: 'backspace', Delete: 'delete', Tab: 'tab', Up: 'up', Down: 'down',
  Ctrl: 'ctrl', Alt: 'alt', Shift: 'shift', SysRq: 'sysrq', ScrollLock: 'scroll_lock' };

const press = letter => {
  if (/[a-z0-9]/.test(letter)) return [letter];
  if (/[A-Z]/.test(letter)) return ['shift', letter.toLowerCase()];
  if (plain[letter]) return [plain[letter]];
  if (shifted[letter]) return ['shift', ...press(shifted[letter])];
  throw new Error(`No key for ${JSON.stringify(letter)}`);
};
const chord = names => names.split(/-(?=.)/).map(name =>
  named[name] ?? (/^F\d+$/.test(name) ? name.toLowerCase() : press(name).at(-1)));

const socket = createConnection(socketPath);
const waiting = [];
let text = '';
socket.setEncoding('utf8').on('data', data => {
  text += data;
  for (let end; (end = text.indexOf('\n')) >= 0; text = text.slice(end + 1)) {
    const said = JSON.parse(text.slice(0, end));
    if ('return' in said || 'error' in said) waiting.shift()?.(said);
  }
});
const ask = async (execute, args) => {
  const said = await new Promise((resolve, reject) => {
    waiting.push(resolve);
    socket.once('error', reject);
    socket.write(`${JSON.stringify({ execute, arguments: args })}\n`);
  });
  if (said.error) throw new Error(`${execute}: ${said.error.desc}`);
};

await ask('qmp_capabilities');
for (const action of actions) {
  if (action.startsWith('--picture=')) {
    await ask('screendump', { filename: action.slice(10), format: 'png' });
    continue;
  }
  const special = /^<(.+)>$/.exec(action)?.[1];
  for (const keys of special ? [chord(special)] : [...action].map(press)) {
    await ask('send-key', { keys: keys.map(data => ({ type: 'qcode', data })), 'hold-time': 20 });
    // A real person is slower, and the keyboard of QEMU loses keys that come faster.
    await sleep(60);
  }
}
socket.end();
