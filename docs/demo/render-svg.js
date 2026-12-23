'use strict';

// Turns captured picker screens (text with ANSI color codes) into SVG terminal
// images: one still per screen, or every screen in one looping animation.

const CHAR_W = 8.4;
const LINE_H = 19;
const PAD_X = 18;
const PAD_TOP = 44; // room for the title bar
const PAD_BOTTOM = 16;
const BG = '#16181d';
const FG = '#d4d7dd';
const FONT = "'Cascadia Mono', 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace";

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Parses one screen into rows of cells: { ch, fg, bold, italic, reverse }.
function parseScreen(screen, cols, rows) {
  const text = screen.replace(/^\x1b\[H/, '').replace(/\x1b\[J/g, '').replace(/\x1b\[K/g, '');
  const out = [];
  const style = { fg: null, bold: false, italic: false, reverse: false };
  for (const line of text.split('\n')) {
    let row = [];
    const re = /\x1b\[([0-9;]*)m|([\s\S])/gu;
    let m;
    while ((m = re.exec(line))) {
      if (m[1] !== undefined) {
        applySgr(style, m[1]);
        continue;
      }
      if (m[2] === '\r') continue;
      if (row.length >= cols) {
        out.push(row);
        row = [];
      }
      row.push({ ch: m[2], ...style });
    }
    out.push(row);
  }
  while (out.length && !out[out.length - 1].length) out.pop();
  return out.slice(0, rows);
}

function applySgr(style, params) {
  const p = params === '' ? [0] : params.split(';').map(Number);
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === 0) Object.assign(style, { fg: null, bold: false, italic: false, reverse: false });
    else if (c === 1) style.bold = true;
    else if (c === 3) style.italic = true;
    else if (c === 7) style.reverse = true;
    else if (c === 22) style.bold = false;
    else if (c === 23) style.italic = false;
    else if (c === 27) style.reverse = false;
    else if (c === 39) style.fg = null;
    else if (c === 38 && p[i + 1] === 2) {
      style.fg = `rgb(${p[i + 2]},${p[i + 3]},${p[i + 4]})`;
      i += 4;
    }
  }
}

const sameStyle = (a, b) => a.fg === b.fg && a.bold === b.bold && a.italic === b.italic && a.reverse === b.reverse;

// SVG for one screen, positioned at the top-left of the content area.
function screenSvg(screen, cols, rows) {
  const parts = [];
  parseScreen(screen, cols, rows).forEach((row, y) => {
    const baseline = PAD_TOP + y * LINE_H + LINE_H * 0.75;
    let x = 0;
    while (x < row.length) {
      let end = x + 1;
      while (end < row.length && sameStyle(row[x], row[end])) end++;
      const run = row.slice(x, end);
      const s = run[0];
      const left = PAD_X + x * CHAR_W;
      if (s.reverse) {
        parts.push(`<rect x="${left.toFixed(1)}" y="${PAD_TOP + y * LINE_H}" width="${(run.length * CHAR_W).toFixed(1)}" height="${LINE_H}" fill="${s.fg || FG}"/>`);
      }
      const text = run.map((c) => c.ch).join('');
      if (text.trim()) {
        const fill = s.reverse ? BG : s.fg || FG;
        const attrs = [`x="${left.toFixed(1)}"`, `y="${baseline.toFixed(1)}"`];
        if (fill !== FG) attrs.push(`fill="${fill}"`);
        if (s.bold) attrs.push('font-weight="bold"');
        if (s.italic) attrs.push('font-style="italic"');
        parts.push(`<text ${attrs.join(' ')}>${esc(text)}</text>`);
      }
      x = end;
    }
  });
  return parts.join('');
}

function frameSvg(inner, cols, rows, extraStyle = '') {
  const width = Math.ceil(PAD_X * 2 + cols * CHAR_W);
  const height = PAD_TOP + rows * LINE_H + PAD_BOTTOM;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="oh-my-sessions terminal demo">
<style>text{font-family:${FONT};font-size:14px;white-space:pre}${extraStyle}</style>
<rect width="${width}" height="${height}" rx="10" fill="${BG}"/>
<circle cx="22" cy="18" r="6" fill="#ff5f57"/><circle cx="42" cy="18" r="6" fill="#febc2e"/><circle cx="62" cy="18" r="6" fill="#28c840"/>
<text x="${width / 2}" y="23" text-anchor="middle" fill="#8b919c" style="font-size:13px">sessions</text>
<g fill="${FG}">
${inner}
</g>
</svg>
`;
}

function renderStill(frame, cols, rows) {
  return frameSvg(screenSvg(frame.screen, cols, rows), cols, rows);
}

// Every screen as a <g>, shown in turn by a CSS animation that loops forever.
function renderAnimated(frames, cols, rows) {
  const total = frames.reduce((s, f) => s + f.seconds, 0);
  let t = 0;
  const css = [];
  const groups = frames.map((f, i) => {
    const start = (t / total) * 100;
    t += f.seconds;
    const end = (t / total) * 100;
    const keys = [];
    if (start > 0) keys.push('0%{opacity:0}');
    keys.push(`${start.toFixed(3)}%{opacity:1}`);
    if (end < 100) keys.push(`${end.toFixed(3)}%{opacity:0}`);
    css.push(`@keyframes f${i}{${keys.join('')}}#f${i}{opacity:${i === 0 ? 1 : 0};animation:f${i} ${total.toFixed(2)}s step-end infinite}`);
    return `<g id="f${i}">${screenSvg(f.screen, cols, rows)}</g>`;
  });
  return frameSvg(groups.join('\n'), cols, rows, css.join(''));
}

module.exports = { renderAnimated, renderStill };
