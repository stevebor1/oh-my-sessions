'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { extractText, trimForDisplay, summarizeUserTexts } = require('./shared');

const SESSIONS_DIR = path.join(os.homedir(), '.grok', 'sessions');
const EXCERPT_LEN = 220;
const USER_QUERY_RE = /<user_query>([\s\S]*?)<\/user_query>/;

// Grok Build injects several synthetic "user"-role messages (<user_info>, <system-reminder>, ...)
// before the real prompts, which are wrapped in <user_query> tags - so we look for that tag
// specifically rather than trusting every user-role message. Single source of truth for "is
// this line a real user prompt," shared by the scan-time parser and the lazy fetchers below.
function extractUserMessageText(d) {
  if (d.type !== 'user') return null;
  const text = extractText(d.content).trim();
  const match = text.match(USER_QUERY_RE);
  return match && match[1].trim() ? match[1].trim() : null;
}

// Reads the whole file (no early exit) so every prompt in the session is captured.
async function extractUserMessages(chatHistoryPath) {
  const texts = [];
  let rl;
  try {
    rl = readline.createInterface({
      input: fs.createReadStream(chatHistoryPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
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

async function scan(cache, nextCache) {
  const records = [];

  let cwdDirs = [];
  try {
    cwdDirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return records;
  }

  for (const cwdDirName of cwdDirs) {
    const cwdDirPath = path.join(SESSIONS_DIR, cwdDirName);
    let sessionDirs = [];
    try {
      sessionDirs = fs.readdirSync(cwdDirPath, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }

    for (const sessionId of sessionDirs) {
      const sessionDirPath = path.join(cwdDirPath, sessionId);
      const summaryPath = path.join(sessionDirPath, 'summary.json');
      const chatHistoryPath = path.join(sessionDirPath, 'chat_history.jsonl');

      let summary;
      try {
        summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      } catch {
        continue; // not a real session directory, or unreadable
      }

      const cwd = summary.info && summary.info.cwd;
      if (!cwd) continue;

      let chatStat = null;
      try {
        chatStat = fs.statSync(chatHistoryPath);
      } catch {
        // no chat history file - index using summary.json alone
      }

      let firstMessage = '';
      let recentUserTexts = [];
      let allUserText = '';
      let link = null;
      if (chatStat) {
        const cacheKey = `grok:${chatHistoryPath}`;
        const cached = cache[cacheKey];
        if (cached && cached.mtimeMs === chatStat.mtimeMs && cached.size === chatStat.size) {
          firstMessage = cached.firstMessage;
          recentUserTexts = cached.recentUserTexts || [];
          allUserText = cached.allUserText;
          link = cached.link || null;
        } else {
          const texts = await extractUserMessages(chatHistoryPath);
          const summarized = summarizeUserTexts(texts, EXCERPT_LEN);
          firstMessage = summarized.firstMessage;
          recentUserTexts = summarized.recentUserTexts;
          allUserText = summarized.allUserText;
          link = summarized.link;
        }
        nextCache[cacheKey] = { mtimeMs: chatStat.mtimeMs, size: chatStat.size, firstMessage, recentUserTexts, allUserText, link };
      }

      const parsedTime = Date.parse(summary.last_active_at || summary.updated_at || '');
      const mtimeMs = Number.isFinite(parsedTime) ? parsedTime : Date.now();

      records.push({
        provider: 'grok',
        sessionId,
        cwd,
        gitBranch: null,
        aiTitle: summary.generated_title || summary.session_summary || null,
        firstMessage,
        recentUserTexts,
        allUserText,
        link,
        messageCount: summary.num_chat_messages || summary.num_messages || 0,
        mtimeMs,
        pathExists: fs.existsSync(cwd),
      });
    }
  }

  return records;
}

function resumeArgs(record) {
  return { command: 'grok', args: ['--resume', record.sessionId, '--cwd', record.cwd], cwd: record.cwd };
}

function orphanHint(record) {
  return [
    `grok --resume ${record.sessionId} --cwd "<path-to-where-you-actually-moved-it>"`,
    '(unverified: grok has an explicit --cwd flag, which may restore the session there directly without needing a placeholder directory - test on a low-stakes session first)',
  ];
}

// Lazy, uncached, full-file read - only called on demand for one specific session.
async function extractUserMessagesForRecord(record) {
  const chatHistoryPath = path.join(SESSIONS_DIR, encodeURIComponent(record.cwd), record.sessionId, 'chat_history.jsonl');
  return extractUserMessages(chatHistoryPath);
}

async function firstMessage(record) {
  const texts = await extractUserMessagesForRecord(record);
  return texts.length ? trimForDisplay(texts[0]) : '';
}

async function lastMessage(record) {
  const texts = await extractUserMessagesForRecord(record);
  return texts.length ? trimForDisplay(texts[texts.length - 1]) : '';
}

// Lazy, uncached, full-file read - both sides of the conversation this time. Assistant
// entries store their reply as a plain string in `content` (unlike the user's array-of-
// blocks shape) - extractText already handles both, so no separate parsing needed.
// Assistant turns that were pure tool calls have empty content and are skipped.
async function fullConversation(record) {
  const chatHistoryPath = path.join(SESSIONS_DIR, encodeURIComponent(record.cwd), record.sessionId, 'chat_history.jsonl');
  const turns = [];
  let rl;
  try {
    rl = readline.createInterface({
      input: fs.createReadStream(chatHistoryPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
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
    if (d.type === 'user') {
      const text = extractText(d.content).trim();
      const match = text.match(USER_QUERY_RE);
      if (match && match[1].trim()) turns.push({ role: 'user', text: trimForDisplay(match[1].trim()) });
    } else if (d.type === 'assistant') {
      const text = extractText(d.content).trim();
      if (text) turns.push({ role: 'assistant', text: trimForDisplay(text) });
    }
  }
  return turns;
}

module.exports = {
  id: 'grok',
  label: 'Grok Build',
  tag: 'GB',
  glyph: '◈',
  scan,
  resumeArgs,
  orphanHint,
  firstMessage,
  lastMessage,
  fullConversation,
};
