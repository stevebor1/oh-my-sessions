'use strict';

const fs = require('fs');
const { loadCache, saveCache, formatSize, MAX_RECENT_MESSAGES } = require('./providers/shared');
const claudeProvider = require('./providers/claude');
const grokProvider = require('./providers/grok');
const opencodeProvider = require('./providers/opencode');

const PROVIDERS = [claudeProvider, grokProvider, opencodeProvider];
const PROVIDERS_BY_ID = Object.fromEntries(PROVIDERS.map((p) => [p.id, p]));

const MIN_SEARCH_DEPTH = 1;
const MAX_SEARCH_DEPTH = MAX_RECENT_MESSAGES;
const DEFAULT_SEARCH_DEPTH = 3;

async function scan() {
  const cache = loadCache();
  const nextCache = {};

  const results = await Promise.all(
    PROVIDERS.map((p) => Promise.resolve().then(() => p.scan(cache, nextCache)).catch(() => []))
  );

  saveCache(nextCache);
  return linkRecords(results.flat());
}

// Joins worker sessions to the session that started them (see detectSessionLink in
// providers/shared.js). Sets, on every record:
//   parent     - the lead session's record, when it was found
//   workers    - records this session started, newest first
//   collapsed  - hidden from the default list: every worker, whether or not its
//                lead was found. Search still finds it, and Ctrl+G lists it.
function linkRecords(records) {
  const byId = new Map(records.map((r) => [String(r.sessionId).toLowerCase(), r]));
  // Numbered scratchpad -> the session that wrote to it most (its owner).
  const scratchpadOwner = new Map();
  for (const r of records) {
    for (const [key, count] of Object.entries(r.scratchpadWrites || {})) {
      const best = scratchpadOwner.get(key);
      if (!best || count > best.count) scratchpadOwner.set(key, { record: r, count });
    }
  }
  for (const r of records) {
    r.parent = null;
    r.workers = [];
    r.collapsed = false;
  }
  for (const r of records) {
    if (!r.link) continue;
    let parent = r.link.parentId ? byId.get(r.link.parentId) : null;
    if (!parent && r.link.scratchpadKey) {
      const owner = scratchpadOwner.get(r.link.scratchpadKey);
      parent = owner ? owner.record : null;
    }
    if (parent && parent !== r) {
      r.parent = parent;
      parent.workers.push(r);
    }
    r.collapsed = true;
  }
  for (const r of records) {
    if (r.workers.length > 1) r.workers.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  for (const r of records) {
    r.worktree = r.pathExists ? null : resolveRemovedWorktree(r);
  }
  return records;
}

// Most orphaned sessions ran in a git worktree that was removed after its branch
// merged. Work out the main repo so the session can be resumed there (claude --resume
// works from any folder and keeps the same session ID). Recognized layouts, in order:
//   <parent>\<repo>-worktrees\<name>\...   (the dev-team convention)
//   <repo>\.claude\worktrees\<name>\...    (claude --worktree)
//   <parent>\<repo>-<TICKET-KEY>           (sibling folder, e.g. fons-FONS-122)
//   a worker's lead session folder          (fallback)
// Only a main repo folder that still exists counts.
const TICKET_RE = /\b([A-Za-z][A-Za-z0-9]+-\d+)\b/;
const WORKTREES_DIR_RE = /^(.*?[\\/])([^\\/]+)-worktrees[\\/]([^\\/]+)/i;
const CLAUDE_WORKTREE_RE = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)/i;
const SIBLING_TICKET_RE = /^(.*[\\/])([^\\/]+?)-([A-Za-z][A-Za-z0-9]+-\d+[^\\/]*)$/;

function resolveRemovedWorktree(record) {
  const cwd = String(record.cwd || '').replace(/[\\/]+$/, '');
  const candidates = [];
  let m = cwd.match(WORKTREES_DIR_RE);
  if (m) candidates.push({ mainRepo: m[1] + m[2], name: m[3], via: 'worktrees-folder' });
  m = cwd.match(CLAUDE_WORKTREE_RE);
  if (m) candidates.push({ mainRepo: m[1], name: m[2], via: 'claude-worktree' });
  m = cwd.match(SIBLING_TICKET_RE);
  if (m) candidates.push({ mainRepo: m[1] + m[2], name: m[2] + '-' + m[3], via: 'sibling' });
  if (record.parent && record.parent.pathExists && record.parent.cwd !== record.cwd) {
    candidates.push({ mainRepo: record.parent.cwd, name: cwd.split(/[\\/]/).pop(), via: 'lead' });
  }
  const hit = candidates.find((c) => fs.existsSync(c.mainRepo));
  if (!hit) return null;
  const ticket = (hit.name.match(TICKET_RE) || cwd.match(TICKET_RE) || [])[1];
  return { ...hit, ticket: ticket ? ticket.toUpperCase() : null };
}

// Where resume options should run: the session's own folder, or the main repo when
// its worktree was removed. Returns null when there's nowhere to resume.
function resumeTarget(record) {
  if (record.pathExists) return record;
  if (record.worktree) return { ...record, cwd: record.worktree.mainRepo, pathExists: true };
  return null;
}

function workerLabel(record) {
  if (!record.link) return null;
  if (record.link.role) return `dev-team ${record.link.role}`;
  return 'worker';
}

function providerFor(record) {
  return PROVIDERS_BY_ID[record.provider];
}

function providerLabel(id) {
  return (PROVIDERS_BY_ID[id] && PROVIDERS_BY_ID[id].label) || id;
}

function providerTag(id) {
  return (PROVIDERS_BY_ID[id] && PROVIDERS_BY_ID[id].tag) || id.slice(0, 2).toUpperCase();
}

function providerGlyph(id) {
  return (PROVIDERS_BY_ID[id] && PROVIDERS_BY_ID[id].glyph) || '?';
}

function resumeArgsFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.resumeArgs) return null;
  return provider.resumeArgs(record);
}

function orphanHintFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.orphanHint) return null;
  return provider.orphanHint(record);
}

function listScratchpad(record) {
  const provider = providerFor(record);
  if (!provider || !provider.listScratchpad) return null;
  return provider.listScratchpad(record);
}

// The lazy readers below never throw: a session whose files are missing or unreadable
// shows as empty instead of crashing the picker.
async function lastMessageFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.lastMessage) return '';
  return provider.lastMessage(record).catch(() => '');
}

// Display-quality version of record.firstMessage (which is flattened/tightly-capped
// for the search index) - fetched lazily, preserves real line breaks, generous cap.
async function firstMessageFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.firstMessage) return '';
  return provider.firstMessage(record).catch(() => '');
}

// Every turn (both user and assistant) in the session, oldest to newest - fetched
// lazily and only for one record at a time, same as firstMessage/lastMessage above.
async function fullConversationFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.fullConversation) return [];
  return provider.fullConversation(record).catch(() => []);
}

// Two search tiers, both built from fields already sitting in memory from the scan
// cache - neither does any file I/O, so "fast" vs "expanded" is about match precision,
// not speed. Fast: title (plus any earlier titles this session has carried - see
// aiTitleHistory in claude.js) + first message + a depth-adjustable window of the most
// recent messages. Expanded: title(s) + every user prompt in the session (allUserText
// already covers first/recent messages too, so it's a strict superset).
function scoreRecord(record, tokens, { expanded = false, depth = DEFAULT_SEARCH_DEPTH } = {}) {
  const conversationFields = expanded
    ? [record.allUserText]
    : [record.firstMessage, (record.recentUserTexts || []).slice(-depth).join(' • ')];

  const titleFields = [record.aiTitle, ...(record.aiTitleHistory || [])];

  const haystack = [record.cwd, ...conversationFields, ...titleFields, record.gitBranch, providerLabel(record.provider)]
    .filter(Boolean)
    .join(' • ')
    .toLowerCase();

  let score = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) score++;
  }
  return score;
}

const SORT_MODES = ['recency', 'path', 'messages'];

function compareBy(sortMode) {
  switch (sortMode) {
    case 'path':
      return (a, b) => a.cwd.localeCompare(b.cwd);
    case 'messages':
      return (a, b) => b.messageCount - a.messageCount;
    case 'recency':
    default:
      return (a, b) => b.mtimeMs - a.mtimeMs;
  }
}

function filterRecords(records, filterText, sortMode = 'recency', searchOptions) {
  const cmp = compareBy(sortMode);
  if (!filterText.trim()) {
    return records.slice().sort(cmp);
  }
  const tokens = filterText.toLowerCase().split(/\s+/).filter(Boolean);
  return records
    .map((r) => ({ r, score: scoreRecord(r, tokens, searchOptions) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || cmp(a.r, b.r))
    .map((x) => x.r);
}

function relativeTime(mtimeMs) {
  const diffMs = Date.now() - mtimeMs;
  const min = Math.floor(diffMs / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

module.exports = {
  PROVIDERS,
  SORT_MODES,
  MIN_SEARCH_DEPTH,
  MAX_SEARCH_DEPTH,
  DEFAULT_SEARCH_DEPTH,
  scan,
  linkRecords,
  workerLabel,
  resolveRemovedWorktree,
  resumeTarget,
  scoreRecord,
  filterRecords,
  relativeTime,
  listScratchpad,
  lastMessageFor,
  firstMessageFor,
  fullConversationFor,
  formatSize,
  resumeArgsFor,
  orphanHintFor,
  providerLabel,
  providerTag,
  providerGlyph,
};
