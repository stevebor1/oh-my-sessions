# oh-my-sessions

A terminal session finder/resumer for AI coding CLIs. Scans each tool's local session
storage, lets you fuzzy-search across every prompt in every session (not just the
title or first message), and resumes directly from an interactive picker.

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

### Option A: npm (recommended)

```powershell
npm install -g oh-my-sessions
```

This puts an `oh-my-sessions` command directly on `PATH` - no `$PROFILE` editing
needed. Open a new terminal and run `oh-my-sessions`.

(Prefer a shorter name? Add a one-line alias to `$PROFILE`:
`function sessions { oh-my-sessions @args }`.)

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
       node "$HOME\source\oh-my-sessions\scripts\picker.js" @args
   }
   ```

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
- Inside the full conversation view: `↑`/`↓` scroll one turn, `PageUp`/`PageDown` jump
  five, type to search within the conversation (hides non-matching turns and highlights
  the match in each one shown), `Esc`/`←` back out. A single turn too long for one
  screen is truncated with a marker - see your terminal's scrollback for the rest.

## Architecture

- `scripts/providers/*.js` - one adapter per CLI tool, each exporting `{ id, label, tag,
  glyph, scan, resumeArgs, orphanHint?, listScratchpad?, firstMessage?, lastMessage?,
  fullConversation? }`
- `scripts/lib.js` - aggregates every provider's `scan()`, handles search/sort/caching
- `scripts/picker.js` - the interactive terminal UI

Adding support for another CLI means writing one new file in `scripts/providers/` -
the picker itself doesn't need to change.

## Caveats

- Orphan recovery (a session whose project folder was renamed/moved) is
  provider-specific and, where implemented, unverified - test on a low-stakes
  session before relying on it.
- Session data is read directly from each tool's on-disk storage format, which is
  undocumented and can change between versions.

## Contact

things@borgelt.xyz
