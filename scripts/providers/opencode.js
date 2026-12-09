'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { trimForDisplay, summarizeUserTexts } = require('./shared');

const STORAGE_DIR = path.join(os.homedir(), '.local', 'share', 'opencode', 'storage');
const SESSION_DIR = path.join(STORAGE_DIR, 'session');
const MESSAGE_DIR = path.join(STORAGE_DIR, 'message');
const PART_DIR = path.join(STORAGE_DIR, 'part');
const EXCERPT_LEN = 220;
const DEFAULT_TITLE_RE = /^New session -/;

// message/part ids look like sortable (ULID/cuid2-style) ids, so an ascending filename
// sort approximates chronological order without needing timestamps. Reads every user
// message's parts (no early exit) so every prompt in the session is captured - shared
// by the scan-time parser and the lazy first/last-message fetchers below, so a single
// forward pass serves both instead of scan needing a separate reverse-order pass.
function extractUserTexts(sessionId) {
  const msgDir = path.join(MESSAGE_DIR, sessionId);
  let files;
  try {
    files = fs.readdirSync(msgDir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return { count: 0, texts: [] };
  }

  const texts = [];
  for (const file of files) {
    let msg;
    try {
      msg = JSON.parse(fs.readFileSync(path.join(msgDir, file), 'utf8'));
    } catch {
      continue;
    }
    if (msg.role !== 'user') continue;

    const partDir = path.join(PART_DIR, msg.id);
    let partFiles;
    try {
      partFiles = fs.readdirSync(partDir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      continue;
    }

    for (const partFile of partFiles) {
      let part;
      try {
        part = JSON.parse(fs.readFileSync(path.join(partDir, partFile), 'utf8'));
      } catch {
        continue;
      }
      if (part.type === 'text' && part.text && part.text.trim()) {
        texts.push(part.text.trim());
        break; // one text part per message is enough - move to the next message
      }
    }
  }

  return { count: files.length, texts };
}

async function scan(cache, nextCache) {
  const records = [];

  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(SESSION_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return records;
  }

  for (const projectDir of projectDirs) {
    const projectPath = path.join(SESSION_DIR, projectDir);
    let sessionFiles = [];
    try {
      sessionFiles = fs.readdirSync(projectPath).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }

    for (const file of sessionFiles) {
      const filePath = path.join(projectPath, file);
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }

      const cacheKey = `opencode:${filePath}`;
      const cached = cache[cacheKey];
      let session;
      let messageCount;
      let sessionFirstMessage;
      let sessionRecentUserTexts;
      let sessionAllUserText;
      let sessionLink = null;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        session = cached.session;
        messageCount = cached.messageCount;
        sessionFirstMessage = cached.firstMessage;
        sessionRecentUserTexts = cached.recentUserTexts || [];
        sessionAllUserText = cached.allUserText;
        sessionLink = cached.link || null;
      } else {
        try {
          session = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch {
          continue;
        }
        const inspected = extractUserTexts(session.id);
        messageCount = inspected.count;
        const summarized = summarizeUserTexts(inspected.texts, EXCERPT_LEN);
        sessionFirstMessage = summarized.firstMessage;
        sessionRecentUserTexts = summarized.recentUserTexts;
        sessionAllUserText = summarized.allUserText;
        sessionLink = summarized.link;
      }
      nextCache[cacheKey] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        session,
        messageCount,
        firstMessage: sessionFirstMessage,
        recentUserTexts: sessionRecentUserTexts,
        allUserText: sessionAllUserText,
        link: sessionLink,
      };

      if (!session || !session.directory) continue;

      records.push({
        provider: 'opencode',
        sessionId: session.id,
        cwd: session.directory,
        gitBranch: null,
        aiTitle: session.title && !DEFAULT_TITLE_RE.test(session.title) ? session.title : null,
        firstMessage: sessionFirstMessage,
        recentUserTexts: sessionRecentUserTexts,
        allUserText: sessionAllUserText,
        link: sessionLink,
        messageCount,
        mtimeMs: (session.time && session.time.updated) || stat.mtimeMs,
        pathExists: fs.existsSync(session.directory),
      });
    }
  }

  return records;
}

// Invocation not yet confirmed on this machine (the `opencode` binary wasn't found on PATH) -
// resume/orphan-recovery wiring is intentionally deferred until that's known.
function resumeArgs() {
  return null;
}

function firstMessage(record) {
  const { texts } = extractUserTexts(record.sessionId);
  return texts.length ? trimForDisplay(texts[0]) : '';
}

function lastMessage(record) {
  const { texts } = extractUserTexts(record.sessionId);
  return texts.length ? trimForDisplay(texts[texts.length - 1]) : '';
}

// Both sides of the conversation this time (extractUserTexts only ever reads user
// messages), so this walks the message directory itself rather than reusing it.
function fullConversation(record) {
  const msgDir = path.join(MESSAGE_DIR, record.sessionId);
  const turns = [];
  let files;
  try {
    files = fs.readdirSync(msgDir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return turns;
  }

  for (const file of files) {
    let msg;
    try {
      msg = JSON.parse(fs.readFileSync(path.join(msgDir, file), 'utf8'));
    } catch {
      continue;
    }
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;

    const partDir = path.join(PART_DIR, msg.id);
    let partFiles;
    try {
      partFiles = fs.readdirSync(partDir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      continue;
    }

    const textParts = [];
    for (const partFile of partFiles) {
      let part;
      try {
        part = JSON.parse(fs.readFileSync(path.join(partDir, partFile), 'utf8'));
      } catch {
        continue;
      }
      if (part.type === 'text' && part.text && part.text.trim()) textParts.push(part.text.trim());
    }
    if (textParts.length) turns.push({ role: msg.role, text: trimForDisplay(textParts.join('\n\n')) });
  }

  return turns;
}

module.exports = {
  id: 'opencode',
  label: 'OpenCode',
  tag: 'OC',
  glyph: '■',
  scan,
  resumeArgs,
  firstMessage,
  lastMessage,
  fullConversation,
};
