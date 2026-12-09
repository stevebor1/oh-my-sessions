'use strict';

// Herdr integration: when the picker runs inside a Herdr-managed pane, resumed
// sessions can open in a new Herdr pane, tab or workspace instead of taking over
// this terminal. Everything goes through the `herdr` CLI, which talks to the
// current session over its socket; no Herdr plugin is needed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// Herdr agent kinds for each picker provider. A provider missing here falls back
// to Windows Terminal / same-terminal resume.
const AGENT_KINDS = { claude: 'claude', grok: 'grok', opencode: 'opencode' };

// A fresh pane needs a moment before its shell is at a prompt, and `agent start`
// refuses a pane that isn't. Retry briefly rather than failing the launch.
const START_ATTEMPTS = 5;
const START_RETRY_MS = 800;
const START_TIMEOUT_MS = 45000;

function isHerdr() {
  return process.env.HERDR_ENV === '1';
}

function herdrBin() {
  return process.env.HERDR_BIN_PATH || 'herdr';
}

function agentKindFor(record) {
  return AGENT_KINDS[record.provider] || null;
}

function herdr(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(herdrBin(), args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      let parsed = null;
      try {
        parsed = stdout ? JSON.parse(stdout) : null;
      } catch {
        // not JSON - fall through
      }
      if (err) {
        const detail = errorText(stderr) || (stdout || '').trim() || err.message;
        reject(new Error(detail));
        return;
      }
      resolve(parsed);
    });
  });
}

// Herdr reports server errors as JSON on stderr; pull out the readable part.
function errorText(stderr) {
  const text = (stderr || '').trim();
  if (!text) return '';
  try {
    const j = JSON.parse(text);
    const e = j.error || j;
    return [e.code, e.message].filter(Boolean).join(': ') || text;
  } catch {
    return text;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function normPath(p) {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

async function listPanes() {
  const res = await herdr(['pane', 'list']);
  return (res && res.result && res.result.panes) || [];
}

// Herdr's agent_session can be stale: it keeps the first session a pane hosted even
// after another session takes the pane over (for example `claude --resume` in the same
// pane). For Claude panes, ask Herdr for the pane's live foreground process and look it
// up in Claude Code's own registry, ~/.claude/sessions/<pid>.json, which always holds
// that process's current session ID. Falls back to agent_session when that fails.
const CLAUDE_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

function claudeSessionForPid(pid) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CLAUDE_SESSIONS_DIR, `${pid}.json`), 'utf8'));
    return j.sessionId || null;
  } catch {
    return null;
  }
}

async function liveSessionId(pane) {
  const fallback = (pane.agent_session && pane.agent_session.value) || null;
  if (pane.agent !== 'claude') return fallback;
  try {
    const res = await herdr(['pane', 'process-info', '--pane', pane.pane_id]);
    const info = res && res.result && res.result.process_info;
    const procs = (info && info.foreground_processes) || [];
    for (const p of procs) {
      const id = claudeSessionForPid(p.pid);
      if (id) return id;
    }
  } catch {
    // fall through
  }
  return fallback;
}

async function listWorkspaces() {
  const res = await herdr(['workspace', 'list']);
  return (res && res.result && res.result.workspaces) || [];
}

// Everything the confirm screen needs, in one pass: the pane already running this
// session (if any), and the workspace that already holds this repo (if any).
async function contextFor(record) {
  const [panes, workspaces] = await Promise.all([listPanes(), listWorkspaces()]);
  const currentWorkspace = process.env.HERDR_WORKSPACE_ID || null;

  const agentPanes = panes.filter((p) => p.agent);
  const liveIds = await Promise.all(agentPanes.map(liveSessionId));
  const want = String(record.sessionId).toLowerCase();
  const openPane = agentPanes.find((p, i) => liveIds[i] && liveIds[i].toLowerCase() === want) || null;

  // Most panes sit at or under the repo they belong to. Pick the workspace with the
  // most panes in exactly this folder, falling back to panes inside it (worktrees,
  // subfolders). Ties go to the workspace the picker is running in.
  const target = normPath(record.cwd);
  const score = new Map();
  for (const p of panes) {
    if (!p.cwd) continue;
    const cwd = normPath(p.cwd);
    let points = 0;
    if (cwd === target) points = 10;
    else if (cwd.startsWith(target + path.sep)) points = 1;
    if (!points) continue;
    score.set(p.workspace_id, (score.get(p.workspace_id) || 0) + points);
  }
  let repoWorkspace = null;
  let best = 0;
  for (const ws of workspaces) {
    let s = score.get(ws.workspace_id) || 0;
    if (s && ws.workspace_id === currentWorkspace) s += 0.5;
    if (s > best) {
      best = s;
      repoWorkspace = ws;
    }
  }

  return { openPane, repoWorkspace, currentWorkspace };
}

// Agent names must match [a-z][a-z0-9_-]{0,31} and be unique among live agents.
// Use the session title for readability plus a slice of the session ID so two
// sessions with similar titles don't collide.
function agentNameFor(record) {
  const slug = String(record.aiTitle || path.basename(record.cwd) || 'session')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, 22)
    .replace(/-+$/, '');
  const suffix = String(record.sessionId).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
  return `${slug || 's'}-${suffix}`.slice(0, 32);
}

function tabLabelFor(record) {
  const title = record.aiTitle || path.basename(record.cwd);
  return title.length > 30 ? `${title.slice(0, 29)}…` : title;
}

async function startAgent(record, resume, paneId) {
  const name = agentNameFor(record);
  const args = ['agent', 'start', name, '--kind', agentKindFor(record), '--pane', paneId, '--timeout', String(START_TIMEOUT_MS), '--', ...resume.args];
  let lastErr;
  for (let i = 0; i < START_ATTEMPTS; i++) {
    try {
      await herdr(args, START_TIMEOUT_MS + 5000);
      return name;
    } catch (err) {
      lastErr = err;
      // Only a not-yet-ready shell is worth retrying; anything else is a real failure.
      if (!/not.?available|not.?ready|shell|prompt/i.test(err.message) || /agent_not_ready/.test(err.message)) break;
      await sleep(START_RETRY_MS);
    }
  }
  throw lastErr;
}

// where: 'pane' (split beside the picker, picker keeps focus), 'tab' (new tab in
// the target workspace), 'workspace' (new workspace for the repo).
async function openSession(record, resume, where, ctx) {
  let paneId;
  let place;

  if (where === 'pane') {
    const res = await herdr(['pane', 'split', '--current', '--direction', 'right', '--cwd', resume.cwd, '--no-focus']);
    paneId = res.result.pane.pane_id;
    place = `pane ${paneId}`;
  } else if (where === 'tab') {
    const workspaceId = (ctx && ctx.repoWorkspace && ctx.repoWorkspace.workspace_id) || ctx.currentWorkspace;
    const args = ['tab', 'create', '--cwd', resume.cwd, '--label', tabLabelFor(record), '--focus'];
    if (workspaceId) args.splice(2, 0, '--workspace', workspaceId);
    const res = await herdr(args);
    paneId = res.result.root_pane.pane_id;
    place = `new tab in ${workspaceId || 'this workspace'}`;
  } else {
    const res = await herdr(['workspace', 'create', '--cwd', resume.cwd, '--label', path.basename(resume.cwd), '--focus']);
    paneId = res.result.root_pane.pane_id;
    place = `new workspace ${res.result.workspace.workspace_id}`;
  }

  const name = await startAgent(record, resume, paneId);
  return { paneId, name, place };
}

async function focusPane(paneId) {
  // Focusing the agent by its pane switches workspace and tab as needed.
  await herdr(['agent', 'focus', paneId]);
}

module.exports = {
  isHerdr,
  agentKindFor,
  contextFor,
  openSession,
  focusPane,
  agentNameFor,
};
