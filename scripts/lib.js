'use strict';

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
  return results.flat();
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

async function lastMessageFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.lastMessage) return '';
  return provider.lastMessage(record);
}

// Display-quality version of record.firstMessage (which is flattened/tightly-capped
// for the search index) - fetched lazily, preserves real line breaks, generous cap.
async function firstMessageFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.firstMessage) return '';
  return provider.firstMessage(record);
}

// Every turn (both user and assistant) in the session, oldest to newest - fetched
// lazily and only for one record at a time, same as firstMessage/lastMessage above.
async function fullConversationFor(record) {
  const provider = providerFor(record);
  if (!provider || !provider.fullConversation) return [];
  return provider.fullConversation(record);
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
