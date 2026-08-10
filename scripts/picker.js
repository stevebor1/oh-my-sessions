#!/usr/bin/env node
'use strict';

const fs = require('fs');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const {
  PROVIDERS,
  SORT_MODES,
  MIN_SEARCH_DEPTH,
  MAX_SEARCH_DEPTH,
  DEFAULT_SEARCH_DEPTH,
  scan,
  filterRecords,
  relativeTime,
  listScratchpad,
  formatSize,
  resumeArgsFor,
  orphanHintFor,
  firstMessageFor,
  lastMessageFor,
  providerLabel,
  providerGlyph,
} = require('./lib');

const HEAVY_MESSAGE_THRESHOLD = 150;
const HEAVY_TAG = '[!]';
const MAX_SCRATCHPAD_ROWS = 10;

function truncate(str, len) {
  if (!str) return '';
  return str.length > len ? str.slice(0, len - 1) + '…' : str;
}

function computeFiltered(records, state) {
  const base = state.pathFilter ? records.filter((r) => r.cwd === state.pathFilter) : records;
  return filterRecords(base, state.filterText, state.sortMode, { expanded: state.expandedSearch, depth: state.searchDepth });
}

function buildConfirmItems(state) {
  const record = state.confirmRecord;
  const items = [];
  if (state.scratchpadFiles && state.scratchpadFiles.length) {
    state.scratchpadFiles.slice(0, MAX_SCRATCHPAD_ROWS).forEach((file) => items.push({ type: 'scratchpad', file }));
  }
  if (record.pathExists && resumeArgsFor(record)) {
    items.push({ type: 'action', action: '1', label: 'Resume in this terminal' });
    items.push({ type: 'action', action: '2', label: 'Open in a new terminal' });
  }
  return items;
}

async function enterConfirmMode(state, record) {
  state.mode = 'confirm';
  state.confirmRecord = record;
  state.scratchpadFiles = listScratchpad(record);
  state.confirmItems = buildConfirmItems(state);
  state.confirmIndex = 0;
  state.firstMessage = null;
  state.lastMessage = null;
  renderConfirm(state);

  const [first, last] = await Promise.all([firstMessageFor(record), lastMessageFor(record)]);
  // Guard against a stale async result landing after the user already navigated away.
  if (state.confirmRecord === record && state.mode === 'confirm') {
    state.firstMessage = first;
    state.lastMessage = last;
    renderConfirm(state);
  }
}

const SHOW_BRANCH = false;
const BRANCH_WIDTH = 14;

const PROVIDER_GLYPH_WIDTH = 1;

// Approximate colors, not verified brand values - eyeball these in a real terminal and adjust.
const FG_RESET = '\x1b[39m'; // reset foreground color only - a full \x1b[0m would also clear an outer reverse-video wrap
const PROVIDER_COLORS = {
  claude: '\x1b[38;2;204;120;92m', // clay/rust
  grok: '\x1b[38;2;235;235;235m', // near-white
  opencode: '\x1b[38;2;100;200;140m', // green
};
const ORPHAN_COLOR = '\x1b[38;2;230;80;80m'; // red
const HEAVY_COLOR = '\x1b[38;2;230;180;70m'; // amber

function colorize(text, color) {
  return `${color}${text}${FG_RESET}`;
}

// The message text reaching here is already flattened to a single line and capped at
// ~220 chars by collapse() in lib.js's shared module - so multi-paragraph/code-block
// structure is already gone by the time it's extracted. Inline styling (bold/italic/
// code) survives that flattening fine, so that's what this formats - not a full
// markdown renderer. Uses attribute-specific resets (22/23, not a blanket 0) so this
// stays safe to nest inside a reverse-video-wrapped line elsewhere, matching FG_RESET's
// approach above.
const MD_INLINE_RE = /\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`|\*([^*]+)\*|_([^_]+)_/g;
const CODE_COLOR = '\x1b[38;2;100;200;220m';

function formatInlineMarkdown(text) {
  if (!text) return '';
  let result = '';
  let lastIndex = 0;
  let match;
  MD_INLINE_RE.lastIndex = 0;
  while ((match = MD_INLINE_RE.exec(text)) !== null) {
    if (match.index > lastIndex) result += text.slice(lastIndex, match.index);
    if (match[1] !== undefined) result += `\x1b[1m${match[1]}\x1b[22m`;
    else if (match[2] !== undefined) result += `\x1b[1m${match[2]}\x1b[22m`;
    else if (match[3] !== undefined) result += colorize(match[3], CODE_COLOR);
    else if (match[4] !== undefined) result += `\x1b[3m${match[4]}\x1b[23m`;
    else if (match[5] !== undefined) result += `\x1b[3m${match[5]}\x1b[23m`;
    lastIndex = MD_INLINE_RE.lastIndex;
  }
  if (lastIndex < text.length) result += text.slice(lastIndex);
  return result;
}

function buildLegend(records) {
  const present = new Set(records.map((r) => r.provider));
  return PROVIDERS
    .filter((p) => present.has(p.id))
    .map((p) => `${colorize(p.glyph, PROVIDER_COLORS[p.id] || '')} ${p.label}`)
    .join('   ');
}

function renderRow(record, selected, cols) {
  const orphanFlagPlain = record.pathExists ? '  ' : '⚠ ';
  const orphanFlag = record.pathExists ? orphanFlagPlain : colorize(orphanFlagPlain, ORPHAN_COLOR);
  const time = relativeTime(record.mtimeMs).padEnd(8);
  const heavyTagPlain = (record.messageCount > HEAVY_MESSAGE_THRESHOLD ? HEAVY_TAG : '').padEnd(HEAVY_TAG.length);
  const heavyTag = record.messageCount > HEAVY_MESSAGE_THRESHOLD ? colorize(heavyTagPlain, HEAVY_COLOR) : heavyTagPlain;
  const providerColPlain = providerGlyph(record.provider).padEnd(PROVIDER_GLYPH_WIDTH);
  const providerCol = colorize(providerColPlain, PROVIDER_COLORS[record.provider] || '');
  const branchSegment = SHOW_BRANCH ? `${truncate(record.gitBranch || '-', BRANCH_WIDTH).padEnd(BRANCH_WIDTH)} ` : '';
  const title = record.aiTitle || record.firstMessage || '(no message)';

  const fixedWidth = orphanFlagPlain.length + time.length + 1 + HEAVY_TAG.length + 1 + PROVIDER_GLYPH_WIDTH + 1 + branchSegment.length;
  const remaining = Math.max(20, cols - fixedWidth);
  const titleWidth = Math.max(20, Math.round(remaining * 0.6));
  const pathWidth = remaining - titleWidth - 1;

  const titleCol = truncate(title, titleWidth).padEnd(titleWidth);
  const pathCol = pathWidth > 8 ? truncate(record.cwd, pathWidth) : '';

  const line = `${time} ${heavyTag} ${providerCol} ${titleCol} ${branchSegment}${orphanFlag}${pathCol}`.trimEnd();
  return selected ? `\x1b[7m${line}\x1b[0m` : line;
}

function render(state) {
  const cols = process.stdout.columns || 100;
  const rows = process.stdout.rows || 24;
  const visibleRows = Math.max(5, rows - 8);

  if (state.selectedIndex < state.viewOffset) state.viewOffset = state.selectedIndex;
  if (state.selectedIndex >= state.viewOffset + visibleRows) {
    state.viewOffset = state.selectedIndex - visibleRows + 1;
  }

  const searchModeLabel = state.expandedSearch ? 'expanded' : `fast:last${state.searchDepth}`;

  const lines = [];
  lines.push(`Sessions — type to filter, ↑/↓ move, → filter by path/select, ← back, Enter select, Tab sort:${state.sortMode}, Esc/Ctrl+C quit`);
  lines.push(`Ctrl+F search:${searchModeLabel} (Ctrl+↑/↓ adjust depth)`);
  lines.push(state.legendLine);
  lines.push(`> ${state.filterText}█`);
  if (state.pathFilter) lines.push(`Filtered to path: ${state.pathFilter}  (Esc clears this filter)`);
  if (state.statusMessage) lines.push(state.statusMessage);
  lines.push('');

  const visible = state.filtered.slice(state.viewOffset, state.viewOffset + visibleRows);
  if (!visible.length) {
    lines.push('  (no matches)');
  }
  visible.forEach((r, i) => {
    const idx = state.viewOffset + i;
    lines.push(renderRow(r, idx === state.selectedIndex, cols));
  });

  lines.push('');
  lines.push(`${state.filtered.length} session(s)${state.filterText ? ' matched' : ' total'}`);

  process.stdout.write('\x1b[2J\x1b[H' + lines.join('\n') + '\n');
}

function renderConfirm(state) {
  const record = state.confirmRecord;
  process.stdout.write('\x1b[2J\x1b[H');
  console.log(record.pathExists ? 'RESUME SESSION' : 'ORPHANED SESSION');
  console.log('');

  const heavyNote = record.messageCount > HEAVY_MESSAGE_THRESHOLD ? '  [!] heavy' : '';
  const rows = [
    ['Provider', `${colorize(providerGlyph(record.provider), PROVIDER_COLORS[record.provider] || '')} ${providerLabel(record.provider)}`],
    ['Title', record.aiTitle ? `"${record.aiTitle}"` : '(none)'],
    ['Path', record.cwd],
    ['Last active', relativeTime(record.mtimeMs)],
    ['Messages', `${record.messageCount}${heavyNote}`],
  ];
  if (SHOW_BRANCH) rows.splice(4, 0, ['Branch', record.gitBranch || '-']);
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  rows.forEach(([label, value]) => {
    console.log(`  ${(label + ':').padEnd(labelWidth + 2)}${value}`);
  });

  // Use the lazily-fetched, full-fidelity first message once it lands; until then, fall
  // back to the flattened/capped one from the scan cache so something shows immediately.
  const displayFirst = state.firstMessage !== null ? state.firstMessage : record.firstMessage;
  if (displayFirst) {
    console.log('');
    console.log(`  First message: ${formatInlineMarkdown(displayFirst)}`);
  }
  if (state.lastMessage === null) {
    console.log('  ...');
    console.log('  Last message:  (loading...)');
  } else if (state.lastMessage && state.lastMessage !== displayFirst) {
    console.log('  ...');
    console.log(`  Last message:  ${formatInlineMarkdown(state.lastMessage)}`);
  }
  console.log('');

  if (state.scratchpadFiles === null) {
    console.log('  Scratchpad: none found');
  } else if (!state.scratchpadFiles.length) {
    console.log('  Scratchpad: empty (no .md/.txt files)');
  } else {
    const count = state.scratchpadFiles.length;
    console.log(`  Scratchpad (${count} file${count === 1 ? '' : 's'}):`);
    if (count > MAX_SCRATCHPAD_ROWS) {
      console.log(`    (showing first ${MAX_SCRATCHPAD_ROWS}, ${count - MAX_SCRATCHPAD_ROWS} more not shown)`);
    }
  }

  if (!record.pathExists) {
    console.log('');
    console.log('  Original folder no longer exists at that path.');
    const hint = orphanHintFor(record);
    if (hint) {
      console.log('  Recovery (unverified - test on a low-stakes session first):');
      hint.forEach((line, i) => console.log(`    ${i + 1}. ${line}`));
    } else {
      console.log(`  No known recovery procedure for ${providerLabel(record.provider)} yet.`);
    }
  }
  console.log('');

  if (!state.confirmItems.length) {
    if (record.pathExists && !resumeArgsFor(record)) {
      console.log(`  (resume not yet configured for ${providerLabel(record.provider)})`);
    } else {
      console.log('  (nothing selectable here)');
    }
  } else {
    state.confirmItems.forEach((item, i) => {
      const selected = i === state.confirmIndex;
      let line;
      if (item.type === 'scratchpad') {
        const sizeStr = formatSize(item.file.size).padStart(8);
        const previewStr = item.file.preview ? `  ${item.file.preview}` : '';
        line = `    ${sizeStr}  ${item.file.name}${previewStr}`;
      } else {
        line = `  [${item.action}] ${item.label}`;
      }
      console.log(selected ? `\x1b[7m${line}\x1b[0m` : line);
    });
  }

  console.log('');
  console.log('  ↑/↓ move, Enter/→ select, Esc/← back to list');
}

function renderView(state) {
  const file = state.viewFile;
  process.stdout.write('\x1b[2J\x1b[H');
  console.log(`Viewing: ${file.name}`);
  console.log(`  ${file.path}`);
  console.log('');
  let content;
  try {
    content = fs.readFileSync(file.path, 'utf8');
  } catch (err) {
    content = `(failed to read file: ${err.message})`;
  }
  console.log(content);
  console.log('');
  console.log('[Esc/←] Back to session');
}

function cleanupAndExit(message) {
  process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write('\x1b[2J\x1b[H');
  if (message) console.log(message);
  process.exit(0);
}

function resumeHere(record) {
  const resume = resumeArgsFor(record);
  if (!resume) return; // shouldn't happen - buildConfirmItems guards this

  process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write('\x1b[2J\x1b[H');
  console.log(`Resuming ${record.sessionId} in ${record.cwd} via ${resume.command} ...\n`);
  const res = spawnSync(resume.command, resume.args, {
    cwd: resume.cwd,
    stdio: 'inherit',
    shell: true,
  });
  process.exit(res.status == null ? 0 : res.status);
}

function openNewTerminal(record) {
  const resume = resumeArgsFor(record);
  if (!resume) return; // shouldn't happen - buildConfirmItems guards this

  const innerCommand = `${resume.command} ${resume.args.join(' ')}`;
  const wt = spawn('wt.exe', ['-d', resume.cwd, 'pwsh', '-NoExit', '-Command', innerCommand], {
    detached: true,
    stdio: 'ignore',
  });
  wt.on('error', () => {
    const escapedCwd = resume.cwd.replace(/'/g, "''");
    const psCommand = `Start-Process pwsh -WorkingDirectory '${escapedCwd}' -ArgumentList '-NoExit','-Command','${innerCommand}'`;
    spawn('powershell.exe', ['-NoProfile', '-Command', psCommand], { detached: true, stdio: 'ignore' }).unref();
  });
  wt.unref();
}

async function handleListKey(state, records, key, str) {
  state.statusMessage = null;

  if (key.name === 'escape') {
    if (state.pathFilter) {
      state.pathFilter = null;
      state.filterText = '';
      state.filtered = computeFiltered(records, state);
      state.selectedIndex = 0;
      state.viewOffset = 0;
      render(state);
      return;
    }
    cleanupAndExit();
    return;
  }
  if (key.ctrl && key.name === 'f') {
    state.expandedSearch = !state.expandedSearch;
    state.filtered = computeFiltered(records, state);
    state.selectedIndex = 0;
    state.viewOffset = 0;
    render(state);
    return;
  }
  if (key.ctrl && key.name === 'up') {
    state.searchDepth = Math.min(MAX_SEARCH_DEPTH, state.searchDepth + 1);
    state.filtered = computeFiltered(records, state);
    state.selectedIndex = 0;
    state.viewOffset = 0;
    render(state);
    return;
  }
  if (key.ctrl && key.name === 'down') {
    state.searchDepth = Math.max(MIN_SEARCH_DEPTH, state.searchDepth - 1);
    state.filtered = computeFiltered(records, state);
    state.selectedIndex = 0;
    state.viewOffset = 0;
    render(state);
    return;
  }
  if (key.name === 'up') {
    state.selectedIndex = Math.max(0, state.selectedIndex - 1);
    render(state);
    return;
  }
  if (key.name === 'down') {
    state.selectedIndex = Math.min(state.filtered.length - 1, state.selectedIndex + 1);
    render(state);
    return;
  }
  if (key.name === 'return') {
    if (state.filtered.length) {
      await enterConfirmMode(state, state.filtered[state.selectedIndex]);
    }
    return;
  }
  if (key.name === 'right') {
    if (state.filtered.length) {
      const record = state.filtered[state.selectedIndex];
      if (state.pathFilter) {
        // already drilled into a path filter - right arrow selects, same as Enter
        await enterConfirmMode(state, record);
      } else {
        state.pathFilter = record.cwd;
        state.filterText = '';
        state.filtered = computeFiltered(records, state);
        state.selectedIndex = 0;
        state.viewOffset = 0;
        render(state);
      }
    }
    return;
  }
  if (key.name === 'left') {
    if (state.pathFilter) {
      state.pathFilter = null;
      state.filterText = '';
      state.filtered = computeFiltered(records, state);
      state.selectedIndex = 0;
      state.viewOffset = 0;
      render(state);
    }
    return;
  }
  if (key.name === 'backspace') {
    state.filterText = state.filterText.slice(0, -1);
    state.filtered = computeFiltered(records, state);
    state.selectedIndex = 0;
    state.viewOffset = 0;
    render(state);
    return;
  }
  if (key.name === 'tab') {
    const nextIndex = (SORT_MODES.indexOf(state.sortMode) + 1) % SORT_MODES.length;
    state.sortMode = SORT_MODES[nextIndex];
    state.filtered = computeFiltered(records, state);
    state.selectedIndex = 0;
    state.viewOffset = 0;
    render(state);
    return;
  }
  if (str && str.length === 1 && !key.ctrl && !key.meta) {
    state.filterText += str;
    state.filtered = computeFiltered(records, state);
    state.selectedIndex = 0;
    state.viewOffset = 0;
    render(state);
  }
}

function activateConfirmItem(state, item) {
  if (!item) return;
  const record = state.confirmRecord;

  if (item.type === 'scratchpad') {
    state.viewFile = item.file;
    state.mode = 'view';
    renderView(state);
    return;
  }

  if (item.action === '1') {
    resumeHere(record);
  } else if (item.action === '2') {
    openNewTerminal(record);
    state.mode = 'list';
    state.statusMessage = `Opened a new terminal for: ${record.cwd}`;
    render(state);
  }
}

function handleConfirmKey(state, key, str) {
  if (key.name === 'escape' || key.name === 'left') {
    state.mode = 'list';
    render(state);
    return;
  }
  if (key.name === 'up') {
    if (state.confirmItems.length) {
      state.confirmIndex = Math.max(0, state.confirmIndex - 1);
      renderConfirm(state);
    }
    return;
  }
  if (key.name === 'down') {
    if (state.confirmItems.length) {
      state.confirmIndex = Math.min(state.confirmItems.length - 1, state.confirmIndex + 1);
      renderConfirm(state);
    }
    return;
  }
  if (key.name === 'return' || key.name === 'right') {
    activateConfirmItem(state, state.confirmItems[state.confirmIndex]);
    return;
  }
  if (str === '1' || str === '2') {
    const item = state.confirmItems.find((it) => it.type === 'action' && it.action === str);
    if (item) activateConfirmItem(state, item);
  }
}

function handleViewKey(state, key) {
  if (key.name === 'escape' || key.name === 'left') {
    state.mode = 'confirm';
    renderConfirm(state);
  }
}

async function runPicker() {
  if (!process.stdin.isTTY) {
    console.error('Interactive mode requires a real terminal. Run "sessions" directly in PowerShell, not through /sessions in chat.');
    process.exit(1);
  }

  const records = await scan();
  if (!records.length) {
    console.log('No sessions found for any configured provider.');
    return;
  }

  const state = {
    filterText: '',
    sortMode: 'recency',
    expandedSearch: false,
    searchDepth: DEFAULT_SEARCH_DEPTH,
    pathFilter: null,
    legendLine: buildLegend(records),
    filtered: filterRecords(records, '', 'recency'),
    selectedIndex: 0,
    viewOffset: 0,
    mode: 'list',
    confirmRecord: null,
    scratchpadFiles: null,
    confirmItems: [],
    confirmIndex: 0,
    lastMessage: null,
    viewFile: null,
    statusMessage: null,
  };

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();

  render(state);

  process.stdin.on('keypress', (str, key) => {
    if (key && key.ctrl && key.name === 'c') {
      cleanupAndExit();
      return;
    }

    if (state.mode === 'confirm') {
      handleConfirmKey(state, key || {}, str);
    } else if (state.mode === 'view') {
      handleViewKey(state, key || {});
    } else {
      handleListKey(state, records, key || {}, str);
    }
  });
}

runPicker().catch((err) => {
  console.error('picker.js failed:', err.message);
  process.exit(1);
});
