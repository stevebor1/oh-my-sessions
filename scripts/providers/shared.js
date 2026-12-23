'use strict';

const fs = require('fs');
const path = require('path');

const CACHE_DIR = path.join(__dirname, '..', '..', '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'index.json');
const CACHE_VERSION = 9;
const MAX_USER_TEXT_LEN = 8000;
// Upper bound on how many trailing messages a record keeps for the fast-search "recent
// history" window - the picker's adjustable depth is clamped to this. Bounds cache size
// regardless of a session's total length, independent of MAX_USER_TEXT_LEN's cap on the
// full-conversation blob used by expanded search.
const MAX_RECENT_MESSAGES = 20;

function loadCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (parsed.version !== CACHE_VERSION) return {};
    return parsed.entries;
  } catch {
    return {};
  }
}

function saveCache(cache) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({ version: CACHE_VERSION, entries: cache }));
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join(' ');
  }
  return '';
}

// For the search index: flattens all whitespace (including newlines) to single spaces
// and caps tightly, since this feeds a cache and a search haystack, not a human reader.
function collapse(str, len) {
  const flat = str.replace(/\s+/g, ' ').trim();
  return flat.length > len ? flat.slice(0, len - 1) + '…' : flat;
}

// For on-demand display (confirm/detail screens): preserves real line breaks (so
// paragraphs and inline markdown structure survive) and caps far more generously,
// since this is fetched lazily for one record at a time, not cached in bulk.
function trimForDisplay(str, maxLen = 4000) {
  const trimmed = str.replace(/\n{3,}/g, '\n\n').trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen - 1) + '…' : trimmed;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Accumulates every user prompt into one searchable blob, capped so a very long
// session doesn't blow up cache size or search haystack length.
function appendUserText(acc, text) {
  if (acc.length >= MAX_USER_TEXT_LEN) return acc;
  return acc ? `${acc} ${text}` : text;
}

// Turns a provider's plain array of raw (unflattened) user message texts, in
// chronological order, into the fields the search index actually needs. Standardizes
// this aggregation so providers only need to implement "collect the raw texts," not
// separately re-derive firstMessage/recentUserTexts/allUserText themselves.
// recentUserTexts (the trailing MAX_RECENT_MESSAGES messages, oldest-to-newest) falls
// out of the same pass for free - the provider already has to read the whole session to
// build allUserText, so no extra I/O is needed to keep a window of the tail end too.
// The picker slices this window down to whatever depth the user has dialed in.
function summarizeUserTexts(texts, excerptLen) {
  let firstMessage = '';
  let allUserText = '';
  let link = null;
  const recentUserTexts = [];
  for (const text of texts) {
    if (!text) continue;
    const collapsed = collapse(text, excerptLen);
    if (!firstMessage) {
      firstMessage = collapsed;
      // Detected from the raw text, not the capped excerpt, so a tag at the end of a
      // long first prompt still counts.
      link = detectSessionLink(text);
    }
    allUserText = appendUserText(allUserText, collapsed);
    recentUserTexts.push(collapsed);
    if (recentUserTexts.length > MAX_RECENT_MESSAGES) recentUserTexts.shift();
  }
  return { firstMessage, recentUserTexts, allUserText, link };
}

// Worker sessions: sessions started by another session (a brief handoff, or a
// dev-team role pane in Herdr). Claude Code records prompts sent through Herdr
// exactly like typed ones, so the first message's text is the only signal.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Explicit tag a lead session can add to any prompt it sends: [lead-session: <id>]
const LEAD_TAG_RE = new RegExp(`\\[lead-session:\\s*(${UUID})\\s*\\]`, 'i');
// Claude Code scratchpads are per session: ...\claude\<hash>\<session id>\scratchpad\.
// A brief file written there names the session that wrote it.
const BRIEF_PATH_RE = new RegExp(`[\\\\/]claude[\\\\/][^\\\\/\\s]+[\\\\/](${UUID})[\\\\/]scratchpad[\\\\/][^\\s"'\`]*brief[^\\s"'\`]*\\.md`, 'i');
// Newer Claude Code versions use ...\claude\s\<number>\scratchpad\, with no session
// ID. The lead is then found by which session wrote files there (see
// SCRATCHPAD_WRITE_RE and linkRecords in lib.js).
const BRIEF_SCRATCH_RE = /[\\/]claude[\\/]s[\\/](\d+)[\\/]scratchpad[\\/][^\s"'`]*brief[^\s"'`]*\.md/i;
// A file path in a session's own Write/Edit calls that lies in a numbered scratchpad.
const SCRATCHPAD_WRITE_RE = /[\\/]claude[\\/]s[\\/](\d+)[\\/]scratchpad[\\/]/i;
// dev-team Herdr role brief: <git-dir>/dev-gate/roles/<role>.md, where the git dir is
// <repo>/.git, or <repo>/.git/worktrees/<name> when the gate runs in a worktree.
const ROLE_RE = /[\\/]\.git(?:[\\/]worktrees[\\/][^\\/\s]+)?[\\/]dev-gate[\\/]roles[\\/]([a-z][a-z0-9_-]*)\.md/i;
// Any other brief file: worker, but no way to tell which session sent it.
const LOOSE_BRIEF_RE = /[^\s"'`]*brief[^\s"'`]*\.md\b/i;

function detectSessionLink(text) {
  if (!text) return null;
  const tag = text.match(LEAD_TAG_RE);
  const briefPath = text.match(BRIEF_PATH_RE);
  const role = text.match(ROLE_RE);
  const scratch = !tag && !briefPath ? text.match(BRIEF_SCRATCH_RE) : null;
  const parentId = (tag && tag[1]) || (briefPath && briefPath[1]) || null;
  if (!parentId && !scratch && !role && !LOOSE_BRIEF_RE.test(text)) return null;
  return {
    parentId: parentId ? parentId.toLowerCase() : null,
    scratchpadKey: scratch ? scratch[1] : null,
    role: role ? role[1].toLowerCase() : null,
    via: tag ? 'tag' : briefPath || scratch ? 'brief' : role ? 'role' : 'brief-unknown',
  };
}

// Numbered scratchpad a file path lies in, or null.
function scratchpadKeyOf(filePath) {
  const m = typeof filePath === 'string' ? filePath.match(SCRATCHPAD_WRITE_RE) : null;
  return m ? m[1] : null;
}

module.exports = {
  loadCache,
  saveCache,
  extractText,
  collapse,
  trimForDisplay,
  formatSize,
  appendUserText,
  summarizeUserTexts,
  detectSessionLink,
  scratchpadKeyOf,
  MAX_RECENT_MESSAGES,
};
