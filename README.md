# Terminal Viewer

View the output of running (or finished) terminals in a modal window for
[pi](https://github.com/earendil-works/pi-coding-agent) — the same idea as the
sub-agent output viewer: press **Ctrl+Y** (or run `/terminals`), pick a
terminal with the arrow keys, press Enter, and read its output in a modal.

## Features

- Lists running and finished terminals (agent `bash` tool calls + your `!`/`!!` commands)
- Running terminals stream their output **live** into the viewer (auto-follows the bottom)
- Scroll the output with `↑↓` / `PgUp` / `PgDn` / `Home` / `End`, `g` re-follows
- Status per terminal: running / exit code, elapsed time, output size, cwd
- Type to filter the list; keeps the last 100 sessions

## Installation

```bash
git clone https://github.com/PhilSad/terminal-viewer ~/.pi/agent/extensions/terminal-viewer
```

Then, inside pi, run `/reload` (or restart pi). The extension is picked up
automatically from `~/.pi/agent/extensions/`.

## Usage

| Key / command | Action |
|---|---|
| `Ctrl+Y` or `/terminals` (alias `/term`) | Open the terminal list |
| `↑` / `↓` in the list | Move selection |
| `Enter` in the list | Open the output viewer modal |
| `Esc` in the list | Close |
| `↑↓` / `PgUp` / `PgDn` / `Home` / `End` in the viewer | Scroll output |
| `g` in the viewer | Follow live output (jump to bottom) |
| `Esc` / `q` in the viewer | Close |

To change the shortcut, remove the `pi.registerShortcut("ctrl+y", …)` block —
the `/terminals` command keeps working.

## What it tracks

- **Agent `bash` tool calls** — created on `tool_execution_start`, updated from
  the streaming `tool_execution_update` events, finalized on `tool_execution_end`.
- **User `!` / `!!` commands** — intercepted via `user_bash` and run through a
  wrapping bash backend so output chunks are captured while still streaming to
  the chat normally.

Interactive commands (`vim`, `less`, `htop`, `ssh`, `fzf`, `lazygit`,
`git rebase -i`, …) are left untouched so extensions like
[interactive-shell](https://github.com/earendil-works/pi-coding-agent/tree/main/examples/extensions/interactive-shell.ts)
can take them over.

## Security

Extensions run with your full permissions — install only from sources you
trust.

## License

[MIT](LICENSE)
