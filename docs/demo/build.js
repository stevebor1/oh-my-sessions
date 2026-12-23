'use strict';

// Rebuilds the README images from made-up demo sessions:
//   docs/demo.svg            animated walkthrough
//   docs/screens/<name>.svg  stills of individual screens
// Run from the repo root: node docs/demo/build.js
// Windows only: it maps a spare drive letter with subst so the demo paths render as
// C:\Users\dev\..., then removes the mapping.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { build } = require('./demo-data');
const { renderAnimated, renderStill } = require('./render-svg');

const COLS = 118;
const ROWS = 31;
const REPO = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.join(REPO, 'docs');

function freeDrive() {
  for (const letter of 'QRSTUVWXYZ') {
    if (!fs.existsSync(`${letter}:\\`)) return `${letter}:`;
  }
  throw new Error('no free drive letter for subst');
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oms-demo-'));
  const drive = freeDrive();
  execFileSync('subst', [drive, work]);
  try {
    const root = `${drive}\\`;
    const { home, temp } = build(root);
    // Run a copy of the picker so its search cache doesn't replace the real one.
    copyDir(path.join(REPO, 'scripts'), path.join(root, 'app', 'scripts'));
    const framesFile = path.join(root, 'frames.json');
    const env = { ...process.env, USERPROFILE: home, HOME: home, TEMP: temp, TMP: temp };
    delete env.HERDR_ENV;
    const run = spawnSync(process.execPath, [
      path.join(__dirname, 'harness.js'),
      path.join(root, 'app', 'scripts', 'picker.js'),
      framesFile, String(COLS), String(ROWS),
    ], { env, stdio: 'inherit', timeout: 120000 });
    if (!fs.existsSync(framesFile)) throw new Error(`harness wrote no frames (exit ${run.status})`);
    // The demo drive stands in for C:, same length so columns don't shift.
    const frames = JSON.parse(fs.readFileSync(framesFile, 'utf8'))
      .map((f) => ({ ...f, screen: f.screen.split(`${drive}\\`).join('C:\\') }));

    fs.mkdirSync(path.join(OUT_DIR, 'screens'), { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'demo.svg'), renderAnimated(frames, COLS, ROWS));
    for (const f of frames.filter((x) => x.still)) {
      fs.writeFileSync(path.join(OUT_DIR, 'screens', `${f.still}.svg`), renderStill(f, COLS, ROWS));
    }
    console.log(`${frames.length} frames, ${frames.reduce((s, f) => s + f.seconds, 0).toFixed(1)}s`);
  } finally {
    execFileSync('subst', [drive, '/d']);
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main();
