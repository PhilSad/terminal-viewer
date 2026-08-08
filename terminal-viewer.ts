/**
 * Terminal Viewer Extension
 *
 * View the output of running (or finished) terminals in a modal window —
 * the same idea as the sub-agent output viewer: press Ctrl+Y (or run
 * /terminals), pick a terminal with the arrow keys, press Enter, and read
 * its output in a modal.
 *
 *   Ctrl+Y  /  /terminals  (alias /term)  — list terminals
 *
 *   List:    ↑↓ select · Enter view output · Esc close · type to filter
 *   Viewer:  ↑↓ / PgUp / PgDn / Home / End scroll · g follow-live · Esc/q close
 *
 * Tracks:
 *   - agent `bash` tool calls (live output via tool_execution_update)
 *   - user `!` / `!!` bash commands (via a wrapping bash backend)
 *
 * Interactive commands (vim, less, htop, ssh, fzf, lazygit, ...) are left
 * alone so other extensions (e.g. interactive-shell) can take them over.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { Key, SelectList, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { SelectItem } from "@earendil-works/pi-tui";

// --------------------------------------------------------------------------
// Terminal session tracking
// --------------------------------------------------------------------------

type TerminalStatus = "running" | "done" | "error";

interface TerminalSession {
	id: string;
	kind: "agent" | "user";
	command: string;
	cwd: string;
	startedAt: number;
	finishedAt?: number;
	exitCode?: number;
	status: TerminalStatus;
	output: string;
}

const MAX_OUTPUT_BYTES = 300 * 1024;
const MAX_SESSIONS = 100;

function formatBytes(text: string): string {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function capOutput(text: string): string {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= MAX_OUTPUT_BYTES) return text;
	let truncated = text.slice(0, MAX_OUTPUT_BYTES);
	while (Buffer.byteLength(truncated, "utf8") > MAX_OUTPUT_BYTES) truncated = truncated.slice(0, -1);
	return `${truncated}\n\n[… output truncated at ${formatBytes(text)} …]`;
}

class TerminalStore {
	private sessions = new Map<string, TerminalSession>();
	private order: string[] = []; // insertion order, most recent first
	private listeners = new Set<() => void>();
	private nextUserSeq = 1;

	/** Bumped when the session set or a session status changes (drives list rebuild). */
	listVersion = 0;

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	private notify(): void {
		for (const fn of [...this.listeners]) fn();
	}

	createAgentSession(toolCallId: string, command: string): void {
		this.add({
			id: toolCallId,
			kind: "agent",
			command,
			cwd: "",
			startedAt: Date.now(),
			status: "running",
			output: "",
		});
	}

	createUserSession(command: string, cwd: string): string {
		const id = `user-${this.nextUserSeq++}`;
		this.add({
			id,
			kind: "user",
			command,
			cwd,
			startedAt: Date.now(),
			status: "running",
			output: "",
		});
		return id;
	}

	private add(session: TerminalSession): void {
		this.sessions.set(session.id, session);
		this.order.unshift(session.id);
		// Prune oldest finished sessions; never prune a running one.
		while (this.order.length > MAX_SESSIONS) {
			const oldestId = this.order.pop()!;
			const oldest = this.sessions.get(oldestId);
			if (oldest && oldest.status === "running") {
				this.order.push(oldestId);
				break;
			}
			this.sessions.delete(oldestId);
		}
		this.listVersion++;
		this.notify();
	}

	get(id: string): TerminalSession | undefined {
		return this.sessions.get(id);
	}

	has(id: string): boolean {
		return this.sessions.has(id);
	}

	setOutput(id: string, output: string): void {
		const session = this.sessions.get(id);
		if (!session) return;
		session.output = capOutput(stripTerminalSequences(output));
		this.notify();
	}

	appendOutput(id: string, chunk: string): void {
		const session = this.sessions.get(id);
		if (!session) return;
		session.output = capOutput(stripTerminalSequences(session.output + chunk));
		this.notify();
	}

	finish(id: string, exitCode: number | undefined, isError?: boolean): void {
		const session = this.sessions.get(id);
		if (!session || session.status !== "running") return;
		session.status = exitCode === 0 && !isError ? "done" : "error";
		session.exitCode = exitCode;
		session.finishedAt = Date.now();
		this.listVersion++;
		this.notify();
	}

	/** Sessions for display: running first (newest first), then finished. */
	list(): TerminalSession[] {
		return this.order
			.map((id) => this.sessions.get(id))
			.filter((s): s is TerminalSession => s !== undefined)
			.sort((a, b) => {
				if (a.status === "running" && b.status !== "running") return -1;
				if (b.status === "running" && a.status !== "running") return 1;
				return b.startedAt - a.startedAt;
			});
	}
}

const store = new TerminalStore();

// --------------------------------------------------------------------------
// Display helpers
// --------------------------------------------------------------------------

function formatElapsed(session: TerminalSession): string {
	const end = session.finishedAt ?? Date.now();
	const secs = Math.max(0, Math.round((end - session.startedAt) / 1000));
	if (secs < 60) return `${secs}s`;
	const m = Math.floor(secs / 60);
	const r = secs % 60;
	return r > 0 ? `${m}m${r}s` : `${m}m`;
}

function oneLine(text: string): string {
	return text.replace(/\r/g, "").replace(/\n/g, " ");
}

function padToWidth(text: string, width: number): string {
	const w = visibleWidth(text);
	return w >= width ? text : text + " ".repeat(width - w);
}

function statusGlyph(session: TerminalSession, theme: Theme): string {
	if (session.status === "running") return theme.fg("warning", "●");
	if (session.status === "error") return theme.fg("error", "✗");
	return theme.fg("success", "✓");
}

function selectListTheme(theme: Theme) {
	return {
		selectedPrefix: (t: string) => theme.fg("accent", t),
		selectedText: (t: string) => theme.fg("accent", t),
		description: (t: string) => theme.fg("muted", t),
		scrollInfo: (t: string) => theme.fg("dim", t),
		noMatch: (t: string) => theme.fg("warning", t),
	};
}

function buildItems(theme: Theme): SelectItem[] {
	return store.list().map((s) => {
		const glyph = statusGlyph(s, theme);
		const label = `${glyph} ${truncateToWidth(oneLine(s.command).trim() || "(empty command)", 60)}`;
		const kind = s.kind === "agent" ? "agent bash" : "user !";
		const status =
			s.status === "running" ? `running ${formatElapsed(s)}` : `exit ${s.exitCode ?? "?"} · ${formatElapsed(s)}`;
		const description = `${kind} · ${status} · ${formatBytes(s.output)} · ${truncateToWidth(s.cwd || "?", 50)}`;
		return { value: s.id, label, description };
	});
}

function extractText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
		) {
			parts.push((part as { text: string }).text);
		}
	}
	return parts.join("");
}

// --------------------------------------------------------------------------
// Terminal list modal (arrow keys + Enter to pick a terminal)
// --------------------------------------------------------------------------

class TerminalListModal {
	private tui: TUI;
	private theme: Theme;
	private done: (id: string | null) => void;
	private list?: SelectList;
	private listVersion = -1;
	private disposed = false;
	private unsub: () => void;

	constructor(tui: TUI, theme: Theme, done: (id: string | null) => void) {
		this.tui = tui;
		this.theme = theme;
		this.done = done;
		this.unsub = store.subscribe(() => {
			if (this.disposed) return;
			if (store.listVersion !== this.listVersion) this.rebuild();
			else this.tui.requestRender();
		});
		this.rebuild();
	}

	private rebuild(): void {
		const selectedValue = this.list?.getSelectedItem()?.value;
		const items = buildItems(this.theme);
		const maxVisible = Math.max(3, Math.min(12, Math.floor((this.tui.terminal.rows * 70) / 100) - 4));
		const list = new SelectList(items, Math.max(1, maxVisible), selectListTheme(this.theme));
		list.onSelect = (item) => this.done(item.value);
		list.onCancel = () => this.done(null);
		if (selectedValue) {
			const idx = items.findIndex((i) => i.value === selectedValue);
			if (idx >= 0) list.setSelectedIndex(idx);
		}
		this.list = list;
		this.listVersion = store.listVersion;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		this.list?.handleInput(data);
		this.tui.requestRender();
	}

	invalidate(): void {
		this.list?.invalidate();
	}

	render(width: number): string[] {
		const th = this.theme;
		const innerW = Math.max(1, width - 2);
		const border = (s: string) => th.fg("accent", s);
		const lines: string[] = [];

		const running = store.list().filter((s) => s.status === "running").length;
		const title = truncateToWidth(` Terminals — ${running} running `, innerW);
		const titleW = visibleWidth(title);
		const left = "─".repeat(Math.max(0, Math.floor((innerW - titleW) / 2)));
		const right = "─".repeat(Math.max(0, innerW - titleW - left.length));
		lines.push(border(`╭${left}`) + th.fg("accent", title) + border(`${right}╮`));

		if (store.list().length === 0) {
			lines.push(
				border("│") +
					th.fg("dim", padToWidth(" No terminals yet — run a bash command (agent or !command).", innerW)) +
					border("│"),
			);
		} else {
			for (const line of this.list!.render(innerW)) {
				lines.push(border("│") + padToWidth(line, innerW) + border("│"));
			}
		}

		lines.push(border(`╰${"─".repeat(innerW)}╯`));
		lines.push(th.fg("dim", " ↑↓ select · Enter view output · Esc close · type to filter "));
		return lines;
	}

	dispose(): void {
		this.disposed = true;
		this.unsub();
	}
}

// --------------------------------------------------------------------------
// Terminal output viewer modal (scrollable, live while running)
// --------------------------------------------------------------------------

class TerminalViewerModal {
	private tui: TUI;
	private theme: Theme;
	private sessionId: string;
	private done: () => void;
	private scrollOffset = 0;
	private follow = true;
	private disposed = false;
	private unsub: () => void;

	constructor(tui: TUI, theme: Theme, sessionId: string, done: () => void) {
		this.tui = tui;
		this.theme = theme;
		this.sessionId = sessionId;
		this.done = done;
		// If the terminal is already running when the viewer opens, start at
		// the bottom and follow new output (don't land at the top of the buffer).
		const session = store.get(sessionId);
		if (session && session.status === "running") {
			this.scrollOffset = Number.MAX_SAFE_INTEGER;
		}
		this.unsub = store.subscribe(() => {
			if (this.disposed) return;
			const session = store.get(sessionId);
			// Auto-follow new output while the terminal is running.
			if (session && session.status === "running" && this.follow) this.scrollOffset = Number.MAX_SAFE_INTEGER;
			this.tui.requestRender();
		});
	}

	private get viewHeight(): number {
		// Keep the modal within the overlay's maxHeight (75%) including borders.
		return Math.max(5, Math.min(30, Math.floor((this.tui.terminal.rows * 75) / 100) - 4));
	}

	private outputLines(): string[] {
		const session = store.get(this.sessionId);
		if (!session) return [];
		return session.output.split("\n");
	}

	handleInput(data: string): void {
		const total = this.outputLines().length;
		const viewH = this.viewHeight;
		const maxScroll = Math.max(0, total - viewH);

		if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
			this.done();
			return;
		}
		// Clamp to the current maximum before any manual scroll, so a single
		// ↑ press moves up even when auto-following the bottom of the output.
		if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;

		if (matchesKey(data, Key.up)) {
			this.follow = false;
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
		} else if (matchesKey(data, Key.down)) {
			this.follow = false;
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
		} else if (matchesKey(data, Key.pageUp)) {
			this.follow = false;
			this.scrollOffset = Math.max(0, this.scrollOffset - viewH);
		} else if (matchesKey(data, Key.pageDown)) {
			this.follow = false;
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewH);
		} else if (matchesKey(data, Key.home)) {
			this.follow = false;
			this.scrollOffset = 0;
		} else if (matchesKey(data, Key.end) || matchesKey(data, "g")) {
			this.follow = true;
			this.scrollOffset = Number.MAX_SAFE_INTEGER;
		}
		this.tui.requestRender();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const th = this.theme;
		const session = store.get(this.sessionId);
		if (!session) return [th.fg("dim", "(terminal session no longer exists)")];

		const innerW = Math.max(1, width - 2);
		const border = (s: string) => th.fg("border", s);
		const accent = (s: string) => th.fg("accent", s);
		const lines: string[] = [];

		const all = this.outputLines();
		const viewH = this.viewHeight;
		const maxScroll = Math.max(0, all.length - viewH);
		let offset = this.scrollOffset;
		if (!Number.isFinite(offset)) offset = maxScroll;
		offset = Math.max(0, Math.min(maxScroll, offset));
		const visible = all.slice(offset, offset + viewH);

		// Title
		const cmd = oneLine(session.command).trim() || "(empty command)";
		const title = truncateToWidth(` ${session.kind === "agent" ? "$" : "!"} ${cmd} `, innerW);
		const titleW = visibleWidth(title);
		const tLeft = "─".repeat(Math.max(0, Math.floor((innerW - titleW) / 2)));
		const tRight = "─".repeat(Math.max(0, innerW - titleW - tLeft.length));
		lines.push(border("╭") + tLeft + accent(title) + tRight + border("╮"));

		// Status line
		let status: string;
		if (session.status === "running") {
			status = th.fg("warning", "● running") + th.fg("dim", ` · ${formatElapsed(session)} · ${formatBytes(session.output)}`);
		} else if (session.status === "error") {
			status = th.fg("error", `✗ exit ${session.exitCode ?? "?"}`) + th.fg("dim", ` · ${formatElapsed(session)}`);
		} else {
			status = th.fg("success", `✓ exit ${session.exitCode ?? 0}`) + th.fg("dim", ` · ${formatElapsed(session)}`);
		}
		if (session.cwd) status += th.fg("dim", ` · cwd ${session.cwd}`);
		lines.push(border("│") + padToWidth(truncateToWidth(status, innerW), innerW) + border("│"));

		// Output window
		if (all.length === 0) {
			lines.push(border("│") + th.fg("dim", padToWidth(session.status === "running" ? " (no output yet…)" : " (no output)", innerW)) + border("│"));
		} else {
			for (const line of visible) {
				const text = line.length === 0 ? " " : line;
				lines.push(border("│") + padToWidth(truncateToWidth(text, innerW, "…"), innerW) + border("│"));
			}
		}
		// Pad to a stable height while running so the box doesn't jump.
		for (let i = visible.length; i < viewH; i++) {
			lines.push(border("│") + " ".repeat(innerW) + border("│"));
		}

		// Footer
		const scrollInfo =
			all.length > viewH
				? th.fg("dim", ` ↑${offset} · ↓${all.length - offset - viewH} `)
				: th.fg("dim", "");
		const hint =
			session.status === "running"
				? `${th.fg("dim", " ● live")} ${scrollInfo}${th.fg("dim", "↑↓ scroll · g follow · Esc close ")}`
				: `${scrollInfo}${th.fg("dim", "↑↓ scroll · Esc close ")}`;
		lines.push(border("│") + padToWidth(truncateToWidth(hint, innerW), innerW) + border("│"));

		lines.push(border("╰") + "─".repeat(innerW) + border("╯"));
		return lines;
	}

	dispose(): void {
		this.disposed = true;
		this.unsub();
	}
}

// --------------------------------------------------------------------------
// Interactive-command guard for user_bash (leave those to other extensions)
// --------------------------------------------------------------------------

const INTERACTIVE_COMMANDS = [
	// Editors
	"vim", "nvim", "vi", "nano", "emacs", "micro", "helix", "hx", "kak",
	// Pagers
	"less", "more", "most",
	// System monitors
	"htop", "top", "btop", "glances",
	// File managers
	"ranger", "nnn", "lf", "mc", "vifm",
	// Git TUIs / fuzzers
	"tig", "lazygit", "gitui", "fzf", "sk",
	// Remote / db clients
	"ssh", "telnet", "mosh", "psql", "mysql", "mongosh", "redis-cli", "sqlite3",
	// Other TUIs
	"tmux", "screen", "ncdu",
];

function isInteractiveCommand(command: string): boolean {
	const trimmed = command.trim().toLowerCase();
	for (const cmd of INTERACTIVE_COMMANDS) {
		if (trimmed === cmd || trimmed.startsWith(`${cmd} `) || trimmed.startsWith(`${cmd}\t`)) return true;
	}
	if (/^git\s/.test(trimmed) && /(\s-i\b|--interactive|\srebase\s|\smerge\s|add -p|difftool|mergetool)/.test(trimmed)) {
		return true;
	}
	const pipeIdx = trimmed.lastIndexOf("|");
	if (pipeIdx !== -1) {
		const after = trimmed.slice(pipeIdx + 1).trim();
		if (INTERACTIVE_COMMANDS.some((cmd) => after === cmd || after.startsWith(`${cmd} `))) return true;
	}
	return false;
}

// --------------------------------------------------------------------------
// Entry point
// --------------------------------------------------------------------------

async function openTerminalList(ctx: ExtensionContext): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("Terminal viewer requires the TUI", "info");
		return;
	}

	const id = await ctx.ui.custom<string | null>(
		(tui, theme, _kb, done) => new TerminalListModal(tui, theme, done),
		{ overlay: true, overlayOptions: { anchor: "center", width: "75%", maxHeight: "70%" } },
	);

	if (!id) return;

	await ctx.ui.custom<void>(
		(tui, theme, _kb, done) => new TerminalViewerModal(tui, theme, id, done),
		{ overlay: true, overlayOptions: { anchor: "center", width: "85%", maxHeight: "75%" } },
	);
}

export default function (pi: ExtensionAPI) {
	// --- Track agent bash tool calls --------------------------------------
	pi.on("tool_execution_start", (event) => {
		if (event.toolName !== "bash") return;
		const command = typeof (event.args as { command?: unknown })?.command === "string"
			? (event.args as { command: string }).command
			: "";
		store.createAgentSession(event.toolCallId, command);
	});

	pi.on("tool_execution_update", (event) => {
		if (event.toolName !== "bash" || !store.has(event.toolCallId)) return;
		const text = extractText((event.partialResult as { content?: unknown })?.content);
		if (text) store.setOutput(event.toolCallId, text);
	});

	pi.on("tool_execution_end", (event) => {
		if (event.toolName !== "bash" || !store.has(event.toolCallId)) return;
		const text = extractText((event.result as { content?: unknown })?.content);
		if (text) store.setOutput(event.toolCallId, text);
		store.finish(event.toolCallId, event.isError ? 1 : 0, event.isError);
	});

	// --- Track user `!` / `!!` bash commands ------------------------------
	pi.on("user_bash", (event) => {
		if (isInteractiveCommand(event.command)) return;
		const local = createLocalBashOperations();
		const id = store.createUserSession(event.command, event.cwd);
		return {
			operations: {
				exec: async (command: string, cwd: string, options: { onData: (data: Buffer) => void }) => {
					const result = await local.exec(command, cwd, {
						...options,
						onData: (data: Buffer) => {
							store.appendOutput(id, data.toString());
							options.onData(data);
						},
					});
					store.finish(id, result.exitCode ?? undefined);
					return result;
				},
			},
		};
	});

	// --- Commands + shortcut ----------------------------------------------
	pi.registerCommand("terminals", {
		description: "List running/finished terminals and view their output in a modal",
		handler: async (_args, ctx) => openTerminalList(ctx),
	});

	pi.registerCommand("term", {
		description: "Alias for /terminals — list terminals and view output",
		handler: async (_args, ctx) => openTerminalList(ctx),
	});

	pi.registerShortcut("ctrl+y", {
		description: "Open terminal viewer",
		handler: (ctx) => openTerminalList(ctx),
	});
}
