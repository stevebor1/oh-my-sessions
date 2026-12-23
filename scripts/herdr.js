'use strict';

// Herdr integration: when the picker runs inside Herdr, resumed sessions can open in
// a new Herdr pane, tab or workspace instead of taking over this terminal. No Herdr
// plugin is needed. Two versions of Herdr are supported:
//   - the Herdr TUI (HERDR_ENV=1): everything goes through the `herdr` CLI;
//   - the Herdr App (HC_TERMINAL_ID set): terminals are listed with `hc`
//     (herdr-core), and the window is changed with `herdr-app do`. The App calls
//     workspaces "spaces".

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

// 'tui', 'app', or null when not running inside Herdr.
function herdrMode() {
  if (process.env.HERDR_ENV === '1') return 'tui';
  if (process.env.HC_TERMINAL_ID) return 'app';
  return null;
}

function isHerdr() {
  return herdrMode() !== null;
}

// What this version of Herdr calls a workspace, for the picker's labels.
function workspaceWord() {
  return herdrMode() === 'app' ? 'space' : 'workspace';
}

function herdrBin() {
  return process.env.HERDR_BIN_PATH || 'herdr';
}

function agentKindFor(record) {
  return AGENT_KINDS[record.provider] || null;
}

function herdr(args, timeoutMs = 15000) {
  return runJson(herdrBin(), args, timeoutMs);
}

// Runs a Herdr command that prints JSON. Errors come back as JSON too, on stderr
// (`herdr`) or stdout (`herdr-app do`), with a nonzero exit.
function runJson(bin, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      let parsed = null;
      try {
        parsed = stdout ? JSON.parse(stdout) : null;
      } catch {
        // not JSON - fall through
      }
      if (err || (parsed && typeof parsed.error === 'string')) {
        const detail = (parsed && typeof parsed.error === 'string' && parsed.error)
          || errorText(stderr) || (stdout || '').trim() || (err && err.message);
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
async function tuiContextFor(record) {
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
async function tuiOpenSession(record, resume, where, ctx) {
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

// ---- Herdr App ------------------------------------------------------------------

function hc(args, timeoutMs) {
  return runJson(process.env.HC_BIN_PATH || 'hc', args, timeoutMs);
}

function herdrApp(args, timeoutMs) {
  return runJson(process.env.HERDR_APP_BIN_PATH || 'herdr-app', args, timeoutMs);
}

// The App starts a program from an argv list rather than through a shell, so
// resolve the command to a file it can run: an .exe directly, an npm-style .cmd
// shim through cmd.exe, a .ps1 shim through PowerShell.
function resolveArgv(resume) {
  let found = null;
  try {
    found = require('child_process')
      .execFileSync('where.exe', [resume.command], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    // not on PATH as far as where.exe can tell - pass the bare name through
  }
  const pick = (re) => (found || []).find((f) => re.test(f));
  const exe = pick(/\.exe$/i);
  if (exe) return [exe, ...resume.args];
  const cmd = pick(/\.(cmd|bat)$/i);
  if (cmd) return ['cmd.exe', '/d', '/c', cmd, ...resume.args];
  const ps1 = pick(/\.ps1$/i);
  if (ps1) return ['pwsh', '-NoLogo', '-NoProfile', '-File', ps1, ...resume.args];
  return [resume.command, ...resume.args];
}

// The session a terminal is running: for Claude, from its foreground process in
// Claude Code's own registry; otherwise (or as a fallback) from a session ID on the
// foreground command line, such as `grok --resume <id>`.
function sessionInTerminal(info, sessionId) {
  const fg = info && info.foreground;
  if (!fg) return false;
  const want = String(sessionId).toLowerCase();
  if (fg.pid && String(claudeSessionForPid(fg.pid) || '').toLowerCase() === want) return true;
  return (fg.argv || []).some((a) => String(a).toLowerCase() === want);
}

async function appContextFor(record) {
  const self = process.env.HC_TERMINAL_ID;
  const [layout, listing, me] = await Promise.all([
    herdrApp(['ls']),
    hc(['ls', '--json']),
    hc(['get', self, '--json']).catch(() => null),
  ]);
  const spaces = (layout && layout.spaces) || [];
  const currentSpace = (me && me.labels && me.labels['herdr.space']) || null;

  // Terminal -> space, for terminals shown in the window.
  const spaceOf = new Map();
  for (const sp of spaces) {
    for (const tab of sp.tabs || []) {
      for (const t of tab.terminals || []) spaceOf.set(t.terminal, sp);
    }
  }

  // Is the session already running in one of the window's agent terminals?
  const agents = ((listing && listing.terminals) || [])
    .filter((t) => t.agent && t.address !== self && spaceOf.has(t.address));
  const infos = await Promise.all(agents.map((t) => hc(['get', t.address, '--json']).catch(() => null)));
  const open = agents.find((t, i) => sessionInTerminal(infos[i], record.sessionId)) || null;
  const openPane = open ? { pane_id: open.address, label: open.where || open.address } : null;

  // The space that holds this repo: its folder is the repo, or most of its
  // terminals work in it. Ties go to the space the picker is running in.
  const target = normPath(record.cwd);
  const score = new Map();
  for (const sp of spaces) {
    if (sp.folder && normPath(sp.folder) === target) score.set(sp.id, 10);
  }
  for (const t of (listing && listing.terminals) || []) {
    const sp = spaceOf.get(t.address);
    if (!sp || !t.cwd) continue;
    const cwd = normPath(t.cwd);
    const points = cwd === target ? 10 : cwd.startsWith(target + path.sep) ? 1 : 0;
    if (points) score.set(sp.id, (score.get(sp.id) || 0) + points);
  }
  let repoWorkspace = null;
  let best = 0;
  for (const sp of spaces) {
    let s = score.get(sp.id) || 0;
    if (s && sp.id === currentSpace) s += 0.5;
    if (s > best) {
      best = s;
      repoWorkspace = { workspace_id: sp.id, label: sp.name || path.basename(String(sp.folder || '').replace(/[\\/]+$/, '')) };
    }
  }

  return { openPane, repoWorkspace, currentWorkspace: currentSpace };
}

async function appOpenSession(record, resume, where, ctx) {
  const argv = JSON.stringify(resolveArgv(resume));
  if (where === 'pane') {
    // Splits the focused pane, which is the picker's while you're using it.
    await herdrApp(['do', 'terminal.open', '--argv', argv, '--folder', resume.cwd, '--place', 'right']);
    return { place: 'a new pane' };
  }
  if (where === 'tab') {
    const space = (ctx && ctx.repoWorkspace && ctx.repoWorkspace.workspace_id) || (ctx && ctx.currentWorkspace);
    const args = ['do', 'tab.new', '--name', tabLabelFor(record), '--folder', resume.cwd, '--argv', argv];
    if (space) args.push('--space', space);
    await herdrApp(args);
    const label = ctx && ctx.repoWorkspace ? `the "${ctx.repoWorkspace.label}" space` : 'this space';
    return { place: `a new tab in ${label}` };
  }
  const name = path.basename(resume.cwd);
  await herdrApp(['do', 'space.new', '--name', name, '--folder', resume.cwd, '--tab', tabLabelFor(record), '--argv', argv]);
  return { place: `a new space, "${name}"` };
}

// ---- Either version ---------------------------------------------------------------

// Everything the confirm screen needs, in one pass: the pane already running this
// session (openPane.pane_id is a pane ID in the TUI, a terminal ID in the App), and
// the workspace or space that already holds this repo (repoWorkspace.label).
function contextFor(record) {
  return herdrMode() === 'app' ? appContextFor(record) : tuiContextFor(record);
}

// Returns { place, name? }: where it opened, and the Herdr agent name (TUI only).
function openSession(record, resume, where, ctx) {
  return herdrMode() === 'app' ? appOpenSession(record, resume, where, ctx) : tuiOpenSession(record, resume, where, ctx);
}

async function focusPane(paneId) {
  if (herdrMode() === 'app') {
    await herdrApp(['do', 'agent.focus', '--terminal', paneId]);
    return;
  }
  // Focusing the agent by its pane switches workspace and tab as needed.
  await herdr(['agent', 'focus', paneId]);
}

module.exports = {
  isHerdr,
  herdrMode,
  workspaceWord,
  agentKindFor,
  contextFor,
  openSession,
  focusPane,
  agentNameFor,
};
