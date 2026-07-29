'use strict';

const fs = require('fs');
const path = require('path');

const CACHE_DIR = path.join(__dirname, '..', '..', '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'index.json');
const CACHE_VERSION = 4;
const MAX_USER_TEXT_LEN = 8000;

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

function collapse(str, len) {
  const flat = str.replace(/\s+/g, ' ').trim();
  return flat.length > len ? flat.slice(0, len - 1) + '…' : flat;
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

module.exports = {
  loadCache,
  saveCache,
  extractText,
  collapse,
  formatSize,
  appendUserText,
};
