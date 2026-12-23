'use strict';

// Runs the real picker with a fake terminal, plays a scripted set of key presses,
// and writes the screens it drew to a JSON file. Started by build.js with HOME,
// USERPROFILE and TEMP pointing at the demo data.
//   node harness.js <picker.js> <out.json> <cols> <rows>

const fs = require('fs');
const util = require('util');
const { PassThrough } = require('stream');

const [pickerPath, outPath, colsArg, rowsArg] = process.argv.slice(2);
const COLS = Number(colsArg) || 120;
const ROWS = Number(rowsArg) || 30;

// Fake terminal: stdin is a stream we write raw key bytes into; stdout keeps the
// most recent complete frame.
const stdin = new PassThrough();
stdin.isTTY = true;
stdin.setRawMode = () => stdin;
let current = '';
let buffer = '';
const stdout = {
  isTTY: true,
  columns: COLS,
  rows: ROWS,
  write(chunk, encoding, cb) {
    buffer += String(chunk);
    // A frame is everything between "synchronized output" start and end.
    let end;
    while ((end = buffer.indexOf('\x1b[?2026l')) !== -1) {
      const start = buffer.lastIndexOf('\x1b[?2026h', end);
      if (start !== -1) current = buffer.slice(start + 8, end);
      buffer = buffer.slice(end + 8);
    }
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') done();
    return true;
  },
  on() { return stdout; },
  once() { return stdout; },
  removeListener() { return stdout; },
};
Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
console.log = (...args) => stdout.write(util.format(...args) + '\n');
process.exit = () => {};

const KEYS = {
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  enter: '\r', esc: '\x1b', backspace: '\x7f', 'ctrl+g': '\x07',
};

// [keys to press, seconds the resulting screen is shown, still-image name]
// Basics first (the list, folding workers with Ctrl+G), then search, then using a
// session (details, full conversation, a session from a removed worktree).
const STORY = [
  [[], 3, 'list'],
  [['down'], 0.35], [['down'], 0.35], [['down'], 0.8],
  [['up', 'up', 'up'], 0.8],
  [['ctrl+g'], 2.4, 'workers'],
  [['ctrl+g'], 1.2],
  [['r'], 0.25], [['e'], 0.25], [['v'], 0.25], [['i'], 0.25], [['e'], 0.25], [['w'], 3, 'search'],
  [['backspace', 'backspace', 'backspace', 'backspace', 'backspace', 'backspace'], 0.9],
  [['enter'], 3.4, 'session'],
  [['3'], 3.4, 'conversation'],
  [['esc'], 0.7],
  [['esc'], 0.7],
  [['down'], 0.35], [['down'], 0.35], [['down'], 0.35], [['down'], 0.35], [['down'], 0.35], [['down'], 0.9],
  [['enter'], 3.4, 'worktree'],
  [['esc'], 0.8],
];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  require(pickerPath);
  for (let i = 0; i < 100 && !current; i++) await wait(100);
  const frames = [];
  for (const [keys, seconds, still] of STORY) {
    for (const k of keys) {
      stdin.write(KEYS[k] || k);
      // A lone Esc is only recognized after readline's escape timeout.
      await wait(k === 'esc' ? 700 : 60);
    }
    await wait(500); // let async loads (last message, conversation) finish
    frames.push({ screen: current, seconds, still: still || null });
  }
  fs.writeFileSync(outPath, JSON.stringify(frames));
  process.kill(process.pid);
}

main();
