'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { collapse, appendUserText } = require('./shared');

const STORAGE_DIR = path.join(os.homedir(), '.local', 'share', 'opencode', 'storage');
const SESSION_DIR = path.join(STORAGE_DIR, 'session');
const MESSAGE_DIR = path.join(STORAGE_DIR, 'message');
const PART_DIR = path.join(STORAGE_DIR, 'part');
const EXCERPT_LEN = 220;
const DEFAULT_TITLE_RE = /^New session -/;

// message/part ids look like sortable (ULID/cuid2-style) ids, so an ascending filename
// sort approximates chronological order without needing timestamps. Reads every user
// message's parts (no early exit) so every prompt in the session is captured.
function inspectMessages(sessionId) {
  const msgDir = path.join(MESSAGE_DIR, sessionId);
  let files;
  try {
    files = fs.readdirSync(msgDir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return { count: 0, firstMessage: '', allUserText: '' };
  }

  let firstMessage = '';
  let allUserText = '';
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
        const collapsed = collapse(part.text.trim(), EXCERPT_LEN);
        if (!firstMessage) firstMessage = collapsed;
        allUserText = appendUserText(allUserText, collapsed);
        break; // one text part per message is enough - move to the next message
      }
    }
  }

  return { count: files.length, firstMessage, allUserText };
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
      let inspected;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        session = cached.session;
        inspected = cached.inspected;
      } else {
        try {
          session = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch {
          continue;
        }
        inspected = inspectMessages(session.id);
      }
      nextCache[cacheKey] = { mtimeMs: stat.mtimeMs, size: stat.size, session, inspected };

      if (!session || !session.directory) continue;

      records.push({
        provider: 'opencode',
        sessionId: session.id,
        cwd: session.directory,
        gitBranch: null,
        aiTitle: session.title && !DEFAULT_TITLE_RE.test(session.title) ? session.title : null,
        firstMessage: inspected.firstMessage,
        allUserText: inspected.allUserText,
        messageCount: inspected.count,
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

// Lazy, uncached, reverse-order scan (unlike inspectMessages's forward early-exit) - only
// called once, on demand, when a session's confirm screen is opened.
function lastMessage(record) {
  const msgDir = path.join(MESSAGE_DIR, record.sessionId);
  let files;
  try {
    files = fs.readdirSync(msgDir).filter((f) => f.endsWith('.json')).sort().reverse();
  } catch {
    return '';
  }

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
        return collapse(part.text.trim(), EXCERPT_LEN);
      }
    }
  }
  return '';
}

module.exports = {
  id: 'opencode',
  label: 'OpenCode',
  tag: 'OC',
  glyph: '■',
  scan,
  resumeArgs,
  lastMessage,
};
