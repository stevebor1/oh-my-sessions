'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { extractText, collapse, trimForDisplay, summarizeUserTexts, scratchpadKeyOf } = require('./shared');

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
    // Numbered scratchpads (<temp>\claude\s\<number>) this session wrote files to,
    // with a count of writes. Identifies the lead of a worker whose brief is there.
    scratchpadWrites: {},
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
    if (d.cwd) record.lastCwd = d.cwd;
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

    if (d.type === 'assistant' && !d.isSidechain && d.message && Array.isArray(d.message.content)) {
      for (const block of d.message.content) {
        if (!block || block.type !== 'tool_use' || !block.input) continue;
        const key = scratchpadKeyOf(block.input.file_path || block.input.notebook_path);
        if (key) record.scratchpadWrites[key] = (record.scratchpadWrites[key] || 0) + 1;
      }
    }

    const text = extractUserMessageText(d);
    if (text) userTexts.push(text);
  }

  const summary = summarizeUserTexts(userTexts, EXCERPT_LEN);
  record.firstMessage = summary.firstMessage;
  record.recentUserTexts = summary.recentUserTexts;
  record.allUserText = summary.allUserText;
  record.link = summary.link;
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

      // A session that started in a since-deleted worktree and was later resumed from
      // the main repo has a newer cwd that still exists; use it so it isn't shown as
      // orphaned. Otherwise keep the folder it started in.
      let cwd = parsed.cwd;
      let pathExists = fs.existsSync(cwd);
      if (!pathExists && parsed.lastCwd && parsed.lastCwd !== cwd && fs.existsSync(parsed.lastCwd)) {
        cwd = parsed.lastCwd;
        pathExists = true;
      }
      let gitBranch = parsed.gitBranch;
      if (gitBranch === 'HEAD' && pathExists && !fs.existsSync(path.join(cwd, '.git'))) {
        // Claude Code records "HEAD" even for non-git folders; only trust it when a .git actually exists.
        gitBranch = null;
      }

      records.push({
        provider: 'claude',
        sessionId,
        cwd,
        gitBranch,
        aiTitle: parsed.aiTitle,
        aiTitleHistory: parsed.aiTitleHistory,
        firstMessage: parsed.firstMessage,
        recentUserTexts: parsed.recentUserTexts,
        allUserText: parsed.allUserText,
        link: parsed.link || null,
        // Where the transcript really is. Don't rebuild it from cwd: cwd can point at
        // the main repo for a session that started in a since-removed worktree.
        transcriptPath: filePath,
        scratchpadWrites: parsed.scratchpadWrites || {},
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

// claude --resume <id> works from any folder, even after the original one is deleted:
// the session keeps its ID and history and carries on in the new folder (checked on
// Claude Code 2.1.333). So recovery is just resuming from wherever the code is now.
function orphanHint(record) {
  return [
    'cd "<the folder where this code lives now>"',
    `claude --resume ${record.sessionId}`,
  ];
}

function encodePath(p) {
  return p.replace(/[:\\]/g, '-');
}

function transcriptPathFor(record) {
  return record.transcriptPath || path.join(PROJECTS_DIR, encodePath(record.cwd), `${record.sessionId}.jsonl`);
}

// Reads a session's transcript line by line. A missing or unreadable file yields
// nothing instead of throwing, so one bad session can't crash the picker.
async function readTranscript(record, onEntry) {
  try {
    const rl = readline.createInterface({
      input: fs.createReadStream(transcriptPathFor(record), { encoding: 'utf8' }),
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
      onEntry(d);
    }
  } catch {
    // missing or unreadable transcript: keep whatever was read
  }
}

// Lazy, uncached, full-file read - only called on demand for one specific session
// (e.g. opening its confirm/detail screen), not during the bulk scan.
async function extractUserMessagesForRecord(record) {
  const texts = [];
  await readTranscript(record, (d) => {
    const text = extractUserMessageText(d);
    if (text) texts.push(text);
  });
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
  const turns = [];
  await readTranscript(record, (d) => {
    if (d.isMeta || d.isSidechain || !d.message) return;
    const text = extractText(d.message.content).trim();
    if (d.message.role === 'user') {
      if (!text || BOILERPLATE_RE.test(text)) return;
      turns.push({ role: 'user', text: trimForDisplay(text) });
    } else if (d.message.role === 'assistant') {
      if (!text) return; // pure tool-call turns have no text content - not a conversational turn
      turns.push({ role: 'assistant', text: trimForDisplay(text) });
    }
  });
  return turns;
}

// Scratchpads live in <temp>/claude/<hash>/<session id>/scratchpad on current Claude
// Code versions, and under an encoded project path on older ones. A session resumed
// from another folder can have more than one, so collect them all.
function scratchpadDirs(record) {
  const root = path.join(os.tmpdir(), 'claude');
  let parents;
  try {
    parents = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
  const dirs = parents.map((e) => path.join(root, e.name, record.sessionId, 'scratchpad'));
  // Newest layout: <temp>/claude/s/<number>/scratchpad, known from the session's writes.
  for (const key of Object.keys(record.scratchpadWrites || {})) {
    dirs.push(path.join(root, 's', key, 'scratchpad'));
  }
  return dirs.filter((dir) => fs.existsSync(dir));
}

function listScratchpad(record) {
  const dirs = scratchpadDirs(record);
  if (!dirs.length) return null; // no scratchpad for this session
  const entries = [];
  for (const dir of dirs) {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) entries.push({ e, dir });
    } catch {
      // unreadable folder - skip it
    }
  }

  return entries
    .filter(({ e }) => e.isFile() && SCRATCHPAD_EXT.test(e.name))
    .map(({ e, dir }) => {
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
