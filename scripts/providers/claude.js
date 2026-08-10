'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { extractText, collapse, trimForDisplay, summarizeUserTexts } = require('./shared');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const EXCERPT_LEN = 220;
const SCRATCHPAD_EXT = /\.(md|txt)$/i;
const MAX_PREVIEW_BYTES = 200000;
const BOILERPLATE_RE = /^<(command-name|local-command-stdout)>/;

// Single source of truth for "does this JSONL line represent a real user prompt" -
// shared by the scan-time parser and the lazy first/last-message fetchers below, so
// the two can't drift out of sync on what counts as boilerplate (as they had before).
function extractUserMessageText(d) {
  if (d.isMeta || d.isSidechain || d.type !== 'user' || !d.message || d.message.role !== 'user') return null;
  const text = extractText(d.message.content).trim();
  if (!text || BOILERPLATE_RE.test(text)) return null;
  return text;
}

async function parseSession(filePath) {
  const record = {
    cwd: null,
    gitBranch: null,
    aiTitle: null,
    // Every distinct title this session has carried, oldest to newest - Claude Code
    // re-emits an ai-title event as a conversation evolves, and the earlier text isn't
    // kept anywhere once aiTitle is overwritten. Not shown in the UI (there's no way to
    // jump to where a title changed yet), but kept searchable - see scoreRecord in lib.js.
    aiTitleHistory: [],
    firstMessage: '',
    recentUserTexts: [],
    allUserText: '',
    messageCount: 0,
  };
  const userTexts = [];

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record.cwd && d.cwd) record.cwd = d.cwd;
    if (d.gitBranch) record.gitBranch = d.gitBranch;
    if (d.aiTitle) {
      record.aiTitle = d.aiTitle;
      // The same title re-fires many times as the event replays through the file -
      // only record it as a "variation" the first time it actually changes.
      if (record.aiTitleHistory[record.aiTitleHistory.length - 1] !== d.aiTitle) {
        record.aiTitleHistory.push(d.aiTitle);
      }
    }

    if (!d.isMeta && (d.type === 'user' || d.type === 'assistant')) {
      record.messageCount++;
    }

    const text = extractUserMessageText(d);
    if (text) userTexts.push(text);
  }

  const summary = summarizeUserTexts(userTexts, EXCERPT_LEN);
  record.firstMessage = summary.firstMessage;
  record.recentUserTexts = summary.recentUserTexts;
  record.allUserText = summary.allUserText;
  return record;
}

async function scan(cache, nextCache) {
  const records = [];

  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return records;
  }

  for (const dirName of projectDirs) {
    const dirPath = path.join(PROJECTS_DIR, dirName);
    let files = [];
    try {
      files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }

    for (const file of files) {
      const filePath = path.join(dirPath, file);
      const sessionId = file.slice(0, -'.jsonl'.length);
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }

      const cacheKey = `claude:${filePath}`;
      const cached = cache[cacheKey];
      let parsed;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        parsed = cached.record;
      } else {
        parsed = await parseSession(filePath);
      }
      nextCache[cacheKey] = { mtimeMs: stat.mtimeMs, size: stat.size, record: parsed };

      if (!parsed.cwd) continue; // no usable data

      const pathExists = fs.existsSync(parsed.cwd);
      let gitBranch = parsed.gitBranch;
      if (gitBranch === 'HEAD' && pathExists && !fs.existsSync(path.join(parsed.cwd, '.git'))) {
        // Claude Code records "HEAD" even for non-git folders; only trust it when a .git actually exists.
        gitBranch = null;
      }

      records.push({
        provider: 'claude',
        sessionId,
        cwd: parsed.cwd,
        gitBranch,
        aiTitle: parsed.aiTitle,
        aiTitleHistory: parsed.aiTitleHistory,
        firstMessage: parsed.firstMessage,
        recentUserTexts: parsed.recentUserTexts,
        allUserText: parsed.allUserText,
        messageCount: parsed.messageCount,
        mtimeMs: stat.mtimeMs,
        pathExists,
      });
    }
  }

  return records;
}

function resumeArgs(record) {
  return { command: 'claude', args: ['--resume', record.sessionId], cwd: record.cwd };
}

function orphanHint(record) {
  return [
    `New-Item -ItemType Directory -Force -Path "${record.cwd}"`,
    `cd "${record.cwd}"`,
    `claude --resume ${record.sessionId}`,
    'Inside the session, run: /cd <path-to-where-you-actually-moved-it>',
  ];
}

function encodePath(p) {
  return p.replace(/[:\\]/g, '-');
}

// Lazy, uncached, full-file read - only called on demand for one specific session
// (e.g. opening its confirm/detail screen), not during the bulk scan.
async function extractUserMessagesForRecord(record) {
  const filePath = path.join(PROJECTS_DIR, encodePath(record.cwd), `${record.sessionId}.jsonl`);
  const texts = [];
  let rl;
  try {
    rl = readline.createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  } catch {
    return texts;
  }
  for await (const line of rl) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const text = extractUserMessageText(d);
    if (text) texts.push(text);
  }
  return texts;
}

async function firstMessage(record) {
  const texts = await extractUserMessagesForRecord(record);
  return texts.length ? trimForDisplay(texts[0]) : '';
}

async function lastMessage(record) {
  const texts = await extractUserMessagesForRecord(record);
  return texts.length ? trimForDisplay(texts[texts.length - 1]) : '';
}

// Lazy, uncached, full-file read - both sides of the conversation this time (not just
// user prompts), for the confirm screen's "view full conversation" action.
async function fullConversation(record) {
  const filePath = path.join(PROJECTS_DIR, encodePath(record.cwd), `${record.sessionId}.jsonl`);
  const turns = [];
  let rl;
  try {
    rl = readline.createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  } catch {
    return turns;
  }
  for await (const line of rl) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.isMeta || d.isSidechain || !d.message) continue;
    if (d.message.role === 'user') {
      const text = extractText(d.message.content).trim();
      if (!text || BOILERPLATE_RE.test(text)) continue;
      turns.push({ role: 'user', text: trimForDisplay(text) });
    } else if (d.message.role === 'assistant') {
      const text = extractText(d.message.content).trim();
      if (!text) continue; // pure tool-call turns have no text content - skip, not a conversational turn
      turns.push({ role: 'assistant', text: trimForDisplay(text) });
    }
  }
  return turns;
}

function scratchpadDir(record) {
  return path.join(os.tmpdir(), 'claude', encodePath(record.cwd), record.sessionId, 'scratchpad');
}

function listScratchpad(record) {
  const dir = scratchpadDir(record);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null; // no scratchpad for this session
  }

  return entries
    .filter((e) => e.isFile() && SCRATCHPAD_EXT.test(e.name))
    .map((e) => {
      const filePath = path.join(dir, e.name);
      let size = 0;
      let preview = '';
      try {
        size = fs.statSync(filePath).size;
        if (size > 0 && size < MAX_PREVIEW_BYTES) {
          const content = fs.readFileSync(filePath, 'utf8');
          const firstLine = content.split('\n').find((l) => l.trim());
          if (firstLine) preview = collapse(firstLine, 80);
        }
      } catch {
        // unreadable file - skip preview, keep the listing entry
      }
      return { name: e.name, path: filePath, size, preview };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = {
  id: 'claude',
  label: 'Claude Code',
  tag: 'CC',
  glyph: '✻',
  scan,
  resumeArgs,
  orphanHint,
  listScratchpad,
  firstMessage,
  lastMessage,
  fullConversation,
};
