# oh-my-sessions

A terminal session finder/resumer for AI coding CLIs. Scans each tool's local session
storage, lets you fuzzy-search across every prompt in every session (not just the
title or first message), and resumes directly from an interactive picker.

## Providers

| Provider | Storage | Resume |
|---|---|---|
| Claude Code | `~/.claude/projects` | `claude --resume <id>` |
| Grok Build | `~/.grok/sessions` | `grok --resume <id> --cwd <path>` |
| OpenCode | `~/.local/share/opencode/storage` | search only - resume invocation not yet confirmed |

## Setup

1. Clone this repo, e.g. to `~/source/oh-my-sessions`.
2. Add a PowerShell function to your `$PROFILE` pointing at `scripts/picker.js`:

   ```powershell
   function sessions {
       node "C:\path\to\oh-my-sessions\scripts\picker.js" @args
   }
   ```

3. Open a new terminal and run `sessions`.

## Usage

- Type to fuzzy-filter (matches path, every user prompt, title, and provider name)
- `↑`/`↓` move, `Enter` select
- `→` filters the list to the highlighted session's path; press again to select
- `←` / `Esc` back out a level
- `Tab` cycles sort mode: recency → path → message count
- On the confirm screen: resume in this terminal, open in a new terminal, or browse
  the session's scratchpad (`.md`/`.txt` files only)

## Architecture

- `scripts/providers/*.js` - one adapter per CLI tool, each exporting `{ id, label,
  tag, glyph, scan, resumeArgs, orphanHint?, listScratchpad?, lastMessage? }`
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
