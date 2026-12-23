# oh-my-sessions

A terminal session finder/resumer for AI coding CLIs. Scans each tool's local session
storage, lets you fuzzy-search across every prompt in every session (not just the
title or first message), and resumes directly from an interactive picker.

![oh-my-sessions: browsing, folding worker sessions, searching, and opening a session](docs/demo.svg)

<sub>All sessions in these images are made-up demo data.</sub>

If this is useful to you, consider [buying me a coffee](https://www.buymeacoffee.com/stevebor1).

## Providers

| Provider | Storage | Resume |
|---|---|---|
| Claude Code | `~/.claude/projects` | `claude --resume <id>` |
| Grok Build | `~/.grok/sessions` | `grok --resume <id> --cwd <path>` |
| OpenCode | `~/.local/share/opencode/storage` | search only - resume invocation not yet confirmed |

## Requirements

- Windows with PowerShell (uses `$PROFILE`, and `wt.exe` for the "open in a new
  terminal" action - that part degrades to a plain PowerShell window if Windows
  Terminal isn't installed)
- [Node.js](https://nodejs.org/) 18+ on `PATH` (no other dependencies - the whole
  tool is built on Node's standard library)
- Any combination of Claude Code, Grok Build, or OpenCode actually installed and
  used - a provider with no session history simply won't appear

## Setup

### Option A: npm from GitHub (recommended)

oh-my-sessions isn't published to the npm registry yet, so install it straight from
GitHub:

```powershell
npm install -g github:stevebor1/oh-my-sessions
```

This puts an `oh-my-sessions` command directly on `PATH` - no `$PROFILE` editing
needed. Open a new terminal and run `oh-my-sessions`. To update later, run the same
command again.

(Prefer a shorter name? Add the `sessions` function from Option B, step 3, to
`$PROFILE`, with the `node "...\picker.js" @args` line replaced by
`oh-my-sessions @args`. It also lets "Resume in this terminal" hand the console over
cleanly.)

### Option B: from source

1. Clone this repo:

   ```powershell
   git clone https://github.com/stevebor1/oh-my-sessions.git "$HOME\source\oh-my-sessions"
   ```

2. Find your PowerShell profile path (creates the file if it doesn't exist yet):

   ```powershell
   if (-not (Test-Path $PROFILE)) { New-Item -ItemType File -Path $PROFILE -Force }
   notepad $PROFILE
   ```

3. Add this function, with the path adjusted to wherever you cloned the repo:

   ```powershell
   function sessions {
       $resumeFile = Join-Path ([IO.Path]::GetTempPath()) "oh-my-sessions-resume-$PID.json"
       Remove-Item -LiteralPath $resumeFile -ErrorAction SilentlyContinue
       $env:OMS_RESUME_FILE = $resumeFile
       try {
           node "$HOME\source\oh-my-sessions\scripts\picker.js" @args
       } finally {
           Remove-Item Env:OMS_RESUME_FILE -ErrorAction SilentlyContinue
       }
       if (Test-Path -LiteralPath $resumeFile) {
           $resume = Get-Content -LiteralPath $resumeFile -Raw | ConvertFrom-Json
           Remove-Item -LiteralPath $resumeFile
           Push-Location -LiteralPath $resume.cwd
           try { & $resume.command @($resume.args) } finally { Pop-Location }
       }
   }
   ```

   When you pick "Resume in this terminal", the picker exits and this function
   starts the session itself, so the resumed tool has the console to itself.
   Without the wrapper (for example via the npm `oh-my-sessions` command), the
   picker falls back to launching the session as a child process.

4. Save, then **open a new terminal window** - profile changes only apply to new
   sessions, not the one you edited it from.
5. Run `sessions`. You should see a list of recent sessions from whichever
   providers you have installed. If the list is empty, check the paths in the
   table above actually exist on your machine.

### Troubleshooting

- **Command not recognized** - if installed via npm, confirm npm's global bin
  directory is on `PATH` (`npm config get prefix`); if running from source, the
  new terminal likely didn't pick up `$PROFILE`, or the function wasn't saved -
  run `notepad $PROFILE` again to check its contents.
- **Garbled characters instead of glyphs (`✻`/`◈`/`■`)** - your terminal isn't
  rendering UTF-8 correctly. Works reliably in Windows Terminal; legacy
  `cmd.exe`/`conhost` can mis-render Unicode.
- **First run feels slow** - the initial scan reads every session's full
  transcript to build a search index and caches the result (`.cache/index.json`,
  gitignored). Subsequent runs only re-read files that changed, and are near
  instant.

## Usage

- Type to fuzzy-filter (matches path, title - including titles a session has since been
  renamed away from - and, depending on search mode, either the first message plus a
  depth-adjustable window of recent messages, or every prompt in the session)
- `↑`/`↓` move, `Enter` select
- `→` filters the list to the highlighted session's path; press again to select
- `←` / `Esc` back out a level
- `Tab` cycles sort mode: recency → path → message count
- `Ctrl+F` toggles search mode between fast (title + recent messages) and expanded
  (every prompt in the session); `Ctrl+↑`/`Ctrl+↓` adjusts how many recent messages
  "fast" mode considers
- On the confirm screen: resume in this terminal, open in a new terminal, view the full
  conversation, or browse the session's scratchpad (`.md`/`.txt` files only)

  ![Session screen with its scratchpad files, resume options and workers](docs/screens/session.svg)

- Inside the full conversation view: `↑`/`↓` scroll one turn, `PageUp`/`PageDown` jump
  five, type to search within the conversation (hides non-matching turns and highlights
  the match in each one shown), `Esc`/`←` back out. A single turn too long for one
  screen is truncated with a marker.
- `Ctrl+G` shows or folds worker sessions (see below).
- The picker draws in the terminal's alternate screen, so it leaves nothing in your
  scrollback and your terminal history is back as it was when it exits.

### Worker sessions

A worker session is one started by another session (the lead), for example a brief
handoff or a dev-team role pane. Workers are hidden from the default list, including
ones whose lead can't be found. A lead's row shows `[+N]`, and `Ctrl+G` lists every
worker as its own row.

- **Search still finds workers.** A matching worker is listed indented (`↳`) directly
  under its lead, and the lead is listed even if only the worker matched.

  ![Searching for "review" finds a folded worker and lists it under its lead](docs/screens/search.svg)

- **Worker screen:** shows who started it, with `[7] Go to lead session` and
  `[3] View full conversation` first. Resume options are still there, below.
- **Lead screen:** lists the workers it started (newest first); select one to open it.
  `Esc` steps back through screens you jumped between.

A session counts as a worker when its first message contains one of these:

| Signal | Example | Links to lead? |
|---|---|---|
| Lead tag | `[lead-session: 15f63a5c-b08d-43fd-b5dd-47e74214adea]` | Yes |
| Brief in a Claude Code scratchpad | `...\Temp\claude\<hash>\<lead session id>\scratchpad\brief-x.md` | Yes |
| Brief in a numbered scratchpad (newer Claude Code) | `...\Temp\claude\s\798902982666\scratchpad\brief-x.md` | Yes, to the session that wrote files there |
| dev-team role file | `<repo>/.git/dev-gate/roles/reviewer.md` | No, unless tagged |
| Any other `*brief*.md` | `docs/brief-ag-5366.md` | No |

A worker whose lead can't be found is still listed by search and `Ctrl+G`. Claude Code records
prompts sent from another session (for example through Herdr) exactly like typed ones,
so the first message is the only signal. To link reliably, have the lead add the tag
to every prompt it sends to a worker, including after a `/clear`, which starts a new
session. Inside Herdr, a session's own ID is `agent_session.value` in
`herdr pane current --current`.

### Removed worktrees

Sessions that ran in a git worktree that was later removed (usually after its branch
merged) are marked `~` instead of `⚠`. The picker works out the main repo from the
folder layout, and the resume options on their screen run there: `claude --resume`
works from any folder, keeps the same session ID, and carries on in the new folder.

Recognized layouts, in order:

| Layout | Example | Main repo |
|---|---|---|
| `<repo>-worktrees\<name>` | `C:\source\fons-worktrees\FONS-110` | `C:\source\fons` |
| `.claude\worktrees\<name>` (`claude --worktree`) | `C:\source\fons\.claude\worktrees\x` | `C:\source\fons` |
| `<repo>-<TICKET>` sibling | `C:\source\fons-FONS-122` | `C:\source\fons` |
| Worker of a lead session | any | the lead's folder |

![A session from a removed worktree, with resume options in the main repo](docs/screens/worktree.svg)

A session resumed from the main repo is no longer shown as orphaned. `⚠` is left for
sessions whose folder is gone with no known repo, such as a repo that was moved.

### Inside Herdr

When `sessions` runs inside [Herdr](https://herdr.dev/), either the Herdr App or the
Herdr TUI, the confirm screen adds Herdr options for Claude Code, Grok and OpenCode
sessions. The App calls workspaces "spaces", and the labels follow suit.

- `[0]` **Switch to it in Herdr**: shown when the session is already running in Herdr,
  in any workspace. It's highlighted by default, so `Enter` jumps straight there
  instead of opening a duplicate.
- `[4]` **New Herdr pane** beside the picker.
- `[5]` **New Herdr tab** in the workspace that already holds that repo (matched by its
  folder and the folders of its terminals), or the current workspace if none does.
- `[6]` **New Herdr workspace**, named after the repo folder.

No Herdr plugin is required.

| | Herdr App | Herdr TUI |
|---|---|---|
| Detected by | `HC_TERMINAL_ID` | `HERDR_ENV=1` |
| Commands used | `hc` to list terminals, `herdr-app do` to open panes, tabs and spaces | `herdr` |
| New pane | Opens beside the picker | Opens beside the picker, which keeps focus |
| Naming | New tabs are named after the session, new spaces after the repo folder | Each session is a named Herdr agent (its title plus part of its ID) |

## Architecture

- `scripts/providers/*.js` - one adapter per CLI tool, each exporting `{ id, label, tag,
  glyph, scan, resumeArgs, orphanHint?, listScratchpad?, firstMessage?, lastMessage?,
  fullConversation? }`
- `scripts/lib.js` - aggregates every provider's `scan()`, handles search/sort/caching
- `scripts/picker.js` - the interactive terminal UI
- `scripts/herdr.js` - Herdr integration for the App and the TUI (open, switch to, and locate sessions via
  `hc` and `herdr-app`, or the `herdr` CLI)

Adding support for another CLI means writing one new file in `scripts/providers/` -
the picker itself doesn't need to change.

### README images

The images in `docs/` are drawn by the real picker running on made-up sessions. After
a UI change, rebuild them on Windows with `node docs/demo/build.js`. It writes the demo
data to a temporary folder, plays a scripted set of key presses
(`docs/demo/harness.js`), and renders each screen to SVG.

## Caveats

- Orphan recovery (a session whose project folder was renamed/moved) is
  provider-specific and, where implemented, unverified - test on a low-stakes
  session before relying on it.
- Session data is read directly from each tool's on-disk storage format, which is
  undocumented and can change between versions.

## Contact

things@borgelt.xyz
