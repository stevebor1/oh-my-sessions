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
  fullConversationFor,
  providerLabel,
  providerGlyph,
} = require('./lib');
const herdr = require('./herdr');

// The picker draws in the terminal's alternate screen buffer so its redraws never
// land in the user's scrollback. Clearing with "home + erase below" rather than
// ESC[2J matters too: Windows Terminal pushes the whole screen into scrollback on
// ESC[2J, and a large scrollback makes the next full-screen app (claude --resume)
// stall the terminal while it redraws.
const ENTER_ALT_SCREEN = '\x1b[?1049h';
const LEAVE_ALT_SCREEN = '\x1b[?1049l';
const CLEAR_SCREEN = '\x1b[H\x1b[J';
let inAltScreen = false;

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
    const ctx = state.herdrCtx;
    if (ctx && herdr.agentKindFor(record)) {
      // Already running somewhere in Herdr: offer to jump there first, and flag that
      // the other options would start a second copy of the same session.
      const dup = ctx.openPane ? ' (second copy)' : '';
      if (ctx.openPane) {
        items.push({ type: 'action', action: '0', label: `Switch to it in Herdr (already open in ${ctx.openPane.pane_id})` });
      }
      items.push({ type: 'action', action: '4', label: `Resume in a new Herdr pane beside this one${dup}` });
      const tabWhere = ctx.repoWorkspace ? `the "${ctx.repoWorkspace.label}" workspace` : 'this workspace';
      items.push({ type: 'action', action: '5', label: `Resume in a new Herdr tab in ${tabWhere}${dup}` });
      items.push({ type: 'action', action: '6', label: `Resume in a new Herdr workspace${dup}` });
    }
    items.push({ type: 'action', action: '1', label: 'Resume in this terminal' });
    items.push({ type: 'action', action: '2', label: 'Open in a new terminal' });
  }
  items.push({ type: 'action', action: '3', label: 'View full conversation' });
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
  state.herdrCtx = null;
  state.confirmStatus = null;
  renderConfirm(state);

  if (herdr.isHerdr() && record.pathExists && herdr.agentKindFor(record)) {
    herdr
      .contextFor(record)
      .then((ctx) => {
        if (state.confirmRecord !== record || state.mode !== 'confirm') return;
        // Keep the highlighted row on the same item when the Herdr rows appear.
        const current = state.confirmItems[state.confirmIndex];
        state.herdrCtx = ctx;
        state.confirmItems = buildConfirmItems(state);
        // If the session is already open, highlight "Switch to it" so Enter jumps there.
        const idx = ctx.openPane
          ? state.confirmItems.findIndex((it) => it.action === '0')
          : state.confirmItems.findIndex((it) =>
              current && (current.type === 'scratchpad' ? it.file === current.file : it.action === current.action)
            );
        state.confirmIndex = idx >= 0 ? idx : 0;
        renderConfirm(state);
      })
      .catch((err) => {
        if (state.confirmRecord !== record || state.mode !== 'confirm') return;
        state.confirmStatus = `Herdr options unavailable: ${err.message}`;
        renderConfirm(state);
      });
  }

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

// Originally only ever saw ~220-char flattened single-line excerpts (collapse() in
// lib.js's shared module), where multi-paragraph/code-block structure was already gone.
// Now also used on full, unflattened conversation turns, which regularly contain real
// code - so the emphasis markers below require non-word flanking (CommonMark's flanking
// rule, simplified), otherwise "_" in snake_case_identifiers or "__init__" gets misread
// as italic/bold. Still not a full markdown renderer - no nested emphasis, no lists.
// Uses attribute-specific resets (22/23, not a blanket 0) so this stays safe to nest
// inside a reverse-video-wrapped line elsewhere, matching FG_RESET's approach above.
const MD_INLINE_RE =
  /(?<!\w)\*\*(\S(?:[^*]*\S)?)\*\*(?!\w)|(?<!\w)__(\S(?:[^_]*\S)?)__(?!\w)|`([^`]+)`|(?<!\w)\*(\S(?:[^*]*\S)?)\*(?!\w)|(?<!\w)_(\S(?:[^_]*\S)?)_(?!\w)/g;
const CODE_COLOR = '\x1b[38;2;100;200;220m';
const CODE_FENCE_RE = /```[\s\S]*?```/g;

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

// Fenced code blocks are exactly where naked underscores/asterisks are common as real
// code syntax, not emphasis - so they're rendered literally (in code color) and never
// handed to formatInlineMarkdown. Everything outside a fence still gets inline styling.
function formatMarkdown(text) {
  if (!text) return '';
  let result = '';
  let lastIndex = 0;
  let match;
  CODE_FENCE_RE.lastIndex = 0;
  while ((match = CODE_FENCE_RE.exec(text)) !== null) {
    if (match.index > lastIndex) result += formatInlineMarkdown(text.slice(lastIndex, match.index));
    result += colorize(match[0], CODE_COLOR);
    lastIndex = CODE_FENCE_RE.lastIndex;
  }
  if (lastIndex < text.length) result += formatInlineMarkdown(text.slice(lastIndex));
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

  process.stdout.write(CLEAR_SCREEN + lines.join('\n') + '\n');
}

function renderConfirm(state) {
  const record = state.confirmRecord;
  process.stdout.write(CLEAR_SCREEN);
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
    console.log(`  First message: ${formatMarkdown(displayFirst)}`);
  }
  if (state.lastMessage === null) {
    console.log('  ...');
    console.log('  Last message:  (loading...)');
  } else if (state.lastMessage && state.lastMessage !== displayFirst) {
    console.log('  ...');
    console.log(`  Last message:  ${formatMarkdown(state.lastMessage)}`);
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

  if (state.confirmStatus) {
    console.log('');
    console.log(`  ${state.confirmStatus}`);
  }

  console.log('');
  console.log('  ↑/↓ move, Enter/→ select, Esc/← back to list');
}

const CONVERSATION_PAGE_JUMP = 5;
const CONVERSATION_RESERVED_ROWS = 8; // header + path + search line + blank + trailing footer lines

async function enterConversationMode(state, record) {
  state.mode = 'conversation';
  state.conversationRecord = record;
  state.conversationTurns = null;
  state.conversationFilter = '';
  state.conversationScroll = 0;
  renderConversation(state);

  const turns = await fullConversationFor(record);
  // Guard against a stale async result landing after the user already navigated away.
  if (state.conversationRecord === record && state.mode === 'conversation') {
    // Stamp each turn with its position in the unfiltered conversation up front, so the
    // "[N/total]" label stays correct against the full conversation even once a search
    // term narrows what's actually rendered.
    state.conversationTurns = turns.map((turn, i) => ({ ...turn, index: i }));
    renderConversation(state);
  }
}

function visibleConversationTurns(state) {
  const filterLower = state.conversationFilter.trim().toLowerCase();
  if (!filterLower) return state.conversationTurns;
  return state.conversationTurns.filter((turn) => turn.text.toLowerCase().includes(filterLower));
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const HIGHLIGHT_ON = '\x1b[7m'; // reverse video - stands out regardless of the surrounding color/bold/italic state
const HIGHLIGHT_OFF = '\x1b[27m'; // reverse-video-off specifically, not a blanket reset

function visibleLength(str) {
  return str.replace(ANSI_RE, '').length;
}

// Real terminal rows a formatted (already-ANSI-styled) block will occupy, accounting
// for column-width wrapping - the previous version just counted '\n's, which wildly
// undercounted long paragraphs and pushed the header (including the search box) off
// the top of the screen before the scroll budget realized it had run out.
function wrappedRowCount(formatted, cols) {
  return formatted.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(visibleLength(line) / cols)), 0);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Applied after formatMarkdown, so this operates on text that may already contain ANSI
// codes from bold/italic/code styling - reverse video composes fine on top of those
// (it's a separate SGR attribute), it just won't find a match that a markdown span
// happens to split in the middle of.
function highlightMatches(formatted, filterTerm) {
  if (!filterTerm) return formatted;
  const re = new RegExp(escapeRegExp(filterTerm), 'gi');
  return formatted.replace(re, (m) => `${HIGHLIGHT_ON}${m}${HIGHLIGHT_OFF}`);
}

function renderConversation(state) {
  const record = state.conversationRecord;
  process.stdout.write(CLEAR_SCREEN);
  console.log(`Full conversation - ${providerLabel(record.provider)}`);
  console.log(`  ${record.cwd}`);
  console.log(`> ${state.conversationFilter}█`);
  console.log('');

  if (state.conversationTurns === null) {
    console.log('  Loading full conversation...');
  } else {
    const filterTerm = state.conversationFilter.trim();
    const visible = visibleConversationTurns(state);
    const total = state.conversationTurns.length;

    if (!visible.length) {
      console.log(filterTerm ? '  (no turns match)' : '  (no conversation turns found)');
    } else {
      state.conversationScroll = Math.min(state.conversationScroll, visible.length - 1);

      const cols = process.stdout.columns || 100;
      const rows = process.stdout.rows || 30;
      const budget = Math.max(5, rows - CONVERSATION_RESERVED_ROWS);
      const assistantLabel = providerLabel(record.provider);
      const assistantColor = PROVIDER_COLORS[record.provider] || '';

      // Hard-capped at `budget` total rows, even for the very first turn on this page -
      // a single turn longer than the screen gets truncated (with a marker) rather than
      // printed in full, since letting it overflow unconditionally is exactly what was
      // pushing the header/search box off the top of the visible screen.
      let used = 0;
      let shown = 0;
      for (let i = state.conversationScroll; i < visible.length; i++) {
        const turn = visible[i];
        const remainingBudget = budget - used - 2; // reserve speaker line + blank separator
        if (remainingBudget <= 0) break;

        const speaker = turn.role === 'user' ? 'You' : assistantLabel;
        const speakerLine = `[${turn.index + 1}/${total}] ${speaker}`;
        const formatted = highlightMatches(formatMarkdown(turn.text), filterTerm);
        const bodyLines = formatted.split('\n');

        let printedLines = [];
        let rowsUsed = 0;
        let truncated = false;
        for (const line of bodyLines) {
          const lineRows = Math.max(1, Math.ceil(visibleLength(line) / cols));
          if (rowsUsed + lineRows > remainingBudget) {
            truncated = true;
            break;
          }
          printedLines.push(line);
          rowsUsed += lineRows;
        }
        if (!printedLines.length) {
          // Not even one line fits - show it anyway rather than a blank turn; it'll
          // overflow the budget by itself, but this only happens for the very first
          // turn on a page (an empty page would be worse than a one-line overshoot).
          printedLines = [bodyLines[0]];
          rowsUsed = Math.max(1, Math.ceil(visibleLength(bodyLines[0]) / cols));
          truncated = bodyLines.length > 1;
        }

        used += 2 + rowsUsed;
        shown++;
        console.log(turn.role === 'user' ? `\x1b[1m${speakerLine}\x1b[22m` : colorize(speakerLine, assistantColor));
        console.log(printedLines.join('\n'));
        if (truncated) console.log('  ... (turn continues - too long for one screen, see terminal scrollback for the rest)');
        console.log('');

        if (truncated) break;
      }

      const remaining = visible.length - (state.conversationScroll + shown);
      if (remaining > 0) console.log(`  ... ${remaining} more turn(s) below (↓/PageDown) ...`);
    }
  }

  console.log('');
  console.log('↑/↓ scroll  PageUp/PageDown jump  type to search  Esc/← back to session');
}

function renderView(state) {
  const file = state.viewFile;
  process.stdout.write(CLEAR_SCREEN);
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

function leaveAltScreen() {
  if (!inAltScreen) return;
  inAltScreen = false;
  process.stdout.write(LEAVE_ALT_SCREEN);
}

// Hand the console back completely. pause() alone is not enough on Windows:
// turning raw mode off while reading makes libuv start a line-mode ReadConsole
// on a background thread, and pause() does not reliably cancel it. That stray
// read then competes with the child for keystrokes, so the resumed session
// appears frozen until it gives up. destroy() closes our handle for good.
function releaseTerminal() {
  process.stdin.removeAllListeners('keypress');
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.stdin.destroy();
  leaveAltScreen();
}

function cleanupAndExit(message) {
  releaseTerminal();
  if (message) console.log(message);
  process.exit(0);
}

function resumeHere(record) {
  const resume = resumeArgsFor(record);
  if (!resume) return; // shouldn't happen - buildConfirmItems guards this

  releaseTerminal();

  // Preferred path: the `sessions` PowerShell wrapper sets OMS_RESUME_FILE, we
  // write the command there and exit, and the wrapper runs it. The resumed
  // session then owns the console outright, with no Node process in between.
  const resumeFile = process.env.OMS_RESUME_FILE;
  if (resumeFile) {
    fs.writeFileSync(resumeFile, JSON.stringify(resume), 'utf8');
    process.exit(0);
  }

  // Fallback (e.g. run via the npm bin without the wrapper): spawn as a child.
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
  } else if (item.action === '3') {
    enterConversationMode(state, record);
  } else if (item.action === '0') {
    runHerdrAction(state, record, 'Switching', () =>
      herdr.focusPane(state.herdrCtx.openPane.pane_id).then(() => `Switched to ${state.herdrCtx.openPane.pane_id}`)
    );
  } else if (item.action === '4' || item.action === '5' || item.action === '6') {
    const where = { 4: 'pane', 5: 'tab', 6: 'workspace' }[item.action];
    const ctx = state.herdrCtx;
    runHerdrAction(state, record, 'Opening in Herdr', () =>
      herdr
        .openSession(record, resumeArgsFor(record), where, ctx)
        .then((r) => `Resumed as agent "${r.name}" in ${r.place}`)
    );
  }
}

// Herdr launches wait for the agent to come up, which can take several seconds,
// so they run in the background and report back without blocking the picker.
function runHerdrAction(state, record, verb, fn) {
  if (state.herdrBusy) return;
  state.herdrBusy = true;
  state.confirmStatus = `${verb}...`;
  renderConfirm(state);
  fn()
    .then((message) => {
      state.herdrBusy = false;
      state.statusMessage = message;
      if (state.mode === 'confirm' && state.confirmRecord === record) {
        state.mode = 'list';
        render(state);
      } else if (state.mode === 'list') {
        render(state);
      }
    })
    .catch((err) => {
      state.herdrBusy = false;
      const message = `Herdr failed: ${err.message}`;
      if (state.mode === 'confirm' && state.confirmRecord === record) {
        state.confirmStatus = message;
        renderConfirm(state);
      } else {
        state.statusMessage = message;
        if (state.mode === 'list') render(state);
      }
    });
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
  if (str && /^[0-6]$/.test(str)) {
    const item = state.confirmItems.find((it) => it.type === 'action' && it.action === str);
    if (item) activateConfirmItem(state, item);
  }
}

function handleConversationKey(state, key, str) {
  if (key.name === 'escape') {
    if (state.conversationFilter) {
      state.conversationFilter = '';
      state.conversationScroll = 0;
      renderConversation(state);
      return;
    }
    state.mode = 'confirm';
    renderConfirm(state);
    return;
  }
  if (key.name === 'left') {
    state.mode = 'confirm';
    renderConfirm(state);
    return;
  }
  if (key.name === 'up') {
    state.conversationScroll = Math.max(0, state.conversationScroll - 1);
    renderConversation(state);
    return;
  }
  if (key.name === 'down') {
    state.conversationScroll += 1;
    renderConversation(state);
    return;
  }
  if (key.name === 'pageup') {
    state.conversationScroll = Math.max(0, state.conversationScroll - CONVERSATION_PAGE_JUMP);
    renderConversation(state);
    return;
  }
  if (key.name === 'pagedown') {
    state.conversationScroll += CONVERSATION_PAGE_JUMP;
    renderConversation(state);
    return;
  }
  if (key.name === 'backspace') {
    state.conversationFilter = state.conversationFilter.slice(0, -1);
    state.conversationScroll = 0;
    renderConversation(state);
    return;
  }
  if (str && str.length === 1 && !key.ctrl && !key.meta) {
    state.conversationFilter += str;
    state.conversationScroll = 0;
    renderConversation(state);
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
    conversationRecord: null,
    conversationTurns: null,
    conversationFilter: '',
    conversationScroll: 0,
    statusMessage: null,
  };

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();

  process.stdout.write(ENTER_ALT_SCREEN);
  inAltScreen = true;
  // Safety net so a crash or unexpected exit never strands the user in the
  // alternate screen.
  process.on('exit', leaveAltScreen);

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
    } else if (state.mode === 'conversation') {
      handleConversationKey(state, key || {}, str);
    } else {
      handleListKey(state, records, key || {}, str);
    }
  });
}

runPicker().catch((err) => {
  leaveAltScreen();
  console.error('picker.js failed:', err.message);
  process.exit(1);
});
