/**
 * Thin wrapper over the `rex` CLI. Rex owns placement, liveness and each pane's
 * program status (pi reports working, blocked, done and error to it). It carries
 * no payloads between programs.
 */

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { join } from "node:path";

const REX_BIN = process.env.REX_BIN_DIR ? join(process.env.REX_BIN_DIR, "rex") : "rex";

export interface RexSession {
	session_id: string;
	label: string;
}

export interface RexWindow {
	window_id: string;
	label: string;
}

export interface RexBlock {
	block_id: string;
	label: string;
	window_id?: string;
}

export interface RexCreated {
	window_id: string;
	block_id: string;
}

export function inRex(): boolean {
	return Boolean(process.env.REX_SESSION);
}

export function rex(args: string[], timeoutMs = 15_000): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(REX_BIN, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				// Rex prints its usage text after the error; the first line is the reason.
				const detail = (stderr || error.message).trim().split("\n")[0].replace(/^Error:\s*/, "");
				reject(new Error(`rex ${args[0]} failed: ${detail}`));
				return;
			}
			resolve(stdout);
		});
	});
}

async function rexJson<T>(args: string[]): Promise<T> {
	return JSON.parse(await rex([...args, "--json"])) as T;
}

export async function listSessions(): Promise<RexSession[]> {
	return (await rexJson<{ sessions: RexSession[] }>(["ls"])).sessions;
}

export async function findSessionsByLabel(label: string): Promise<RexSession[]> {
	return (await listSessions()).filter((session) => session.label === label);
}

/** Label of the tab holding this process's pane, from Rex's `REX_SESSION` and `REX_BLOCK`. */
export async function currentTabLabel(): Promise<string | undefined> {
	const sessionId = process.env.REX_SESSION;
	const blockId = process.env.REX_BLOCK;
	if (!sessionId || !blockId) return undefined;
	const windowId = (await listBlocks(sessionId)).find((block) => block.block_id === blockId)?.window_id;
	if (!windowId) return undefined;
	return (await listWindows(sessionId)).find((window) => window.window_id === windowId)?.label;
}

export async function listWindows(sessionId: string): Promise<RexWindow[]> {
	return (await rexJson<{ windows: RexWindow[] }>(["window", "ls", "-s", sessionId])).windows;
}

export async function listBlocks(sessionId: string): Promise<RexBlock[]> {
	return (await rexJson<{ blocks: RexBlock[] }>(["block", "ls", "-s", sessionId])).blocks;
}

export interface LaunchOptions {
	cwd: string;
	/** Program and arguments, passed to Rex as separate words (no shell quoting needed). */
	command?: string[];
	focus?: boolean;
}

function launchFlags(options: LaunchOptions): string[] {
	const flags = ["-c", options.cwd, "--json"];
	// --interactive starts a command the way the user's own panes would (reads ~/.zshrc).
	// Rex accepts it only with a command; a bare shell tab is interactive already.
	if (options.command?.length) flags.push("--interactive");
	return flags;
}

/** Create a session whose first tab runs `command` (or a shell). */
export async function newSession(label: string, windowLabel: string, options: LaunchOptions): Promise<RexCreated & { session_id: string }> {
	const args = ["new", label, "--window", windowLabel, ...launchFlags(options)];
	if (options.command?.length) args.push("--", ...options.command);
	const created = JSON.parse(await rex(args)) as {
		session_id: string;
		initial_windows: Array<{ window_id: string; block_ids: string[] }>;
	};
	const first = created.initial_windows[0];
	return { session_id: created.session_id, window_id: first.window_id, block_id: first.block_ids[0] };
}

/** Open a tab in an existing session. */
export async function newWindow(sessionId: string, label: string, options: LaunchOptions): Promise<RexCreated> {
	const args = ["window", "new", "-s", sessionId, label, ...launchFlags(options), `--focus=${options.focus ?? false}`];
	if (options.command?.length) args.push("--", ...options.command);
	const created = JSON.parse(await rex(args)) as { window_id: string; block_ids: string[] };
	return { window_id: created.window_id, block_id: created.block_ids[0] };
}

export async function closeWindow(sessionId: string, windowId: string): Promise<void> {
	await rex(["window", "close", "-s", sessionId, windowId]);
}

export async function killSession(sessionId: string): Promise<void> {
	await rex(["kill", sessionId]);
}

export async function focusWindow(sessionId: string, windowId: string): Promise<void> {
	await rex(["focus", "-s", sessionId, windowId]);
}

/** Ask the Rex app to show a session. Needs Remote Control; failure is not an error for callers. */
export async function showSessionInApp(sessionId: string, windowId?: string): Promise<boolean> {
	const args = ["do", "session.select", `session_id=${sessionId}`];
	if (windowId) args.push(`window_id=${windowId}`);
	try {
		await rex(args, 5_000);
		return true;
	} catch {
		return false;
	}
}

/** Block IDs that still exist in a session; undefined when the session itself is gone. */
export async function liveBlockIds(sessionId: string): Promise<Set<string> | undefined> {
	try {
		return new Set((await listBlocks(sessionId)).map((block) => block.block_id));
	} catch {
		return undefined;
	}
}

/** What a program in a pane last told Rex about itself. Pi reports this on its own. */
export interface ProgramStatus {
	state: "idle" | "working" | "blocked" | "done" | "error";
	/** What a blocked program waits for: permission, question or auth. */
	kind?: string;
	/** One line from the program, such as a dialog's title or an error. */
	msg?: string;
}

/** The status pi last reported for a pane; undefined when it has reported none, or the pane is gone. */
export async function programStatus(sessionId: string, blockId: string): Promise<ProgramStatus | undefined> {
	try {
		const reply = JSON.parse(await rex(["block", "call", "-s", sessionId, "-b", blockId, "program_status"])) as { records: ProgramStatus[] };
		return reply.records[0];
	} catch {
		return undefined;
	}
}

export interface SessionWatcher {
	stop(): void;
}

export interface SessionEvents {
	/** A pane's program reported a new status. */
	status(blockId: string, status: ProgramStatus): void;
	/** A pane's program exited, or the pane was closed. */
	ended(blockId: string): void;
	/** The event stream was re-established; anything that happened meanwhile was missed. */
	resumed(): void;
}

const WATCH_RESTART_MS = 2_000;

/** Follow one Rex session's events until stopped. The stream is restarted if it drops. */
export function watchSession(sessionId: string, events: SessionEvents): SessionWatcher {
	let child: ChildProcess | undefined;
	let restartTimer: NodeJS.Timeout | undefined;
	let stopped = false;

	const handle = (line: string) => {
		let event: { type?: string; payload?: { block_id?: string; name?: string; payload?: { record?: ProgramStatus } } } | undefined;
		try {
			event = (JSON.parse(line) as { payload?: { event?: typeof event } }).payload?.event;
		} catch {
			return;
		}
		const blockId = event?.payload?.block_id;
		if (!event || !blockId) return;
		if (event.type === "block_closed") events.ended(blockId);
		else if (event.type !== "block_event") return;
		else if (event.payload?.name === "child_exited") events.ended(blockId);
		else if (event.payload?.name === "program_status_changed" && event.payload.payload?.record) events.status(blockId, event.payload.payload.record);
	};

	const start = (isRestart: boolean) => {
		if (stopped) return;
		const started = spawn(REX_BIN, ["events", "-s", sessionId, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
		child = started;
		// The stream must not keep pi alive on its own.
		started.unref();
		(started.stdout as unknown as { unref?: () => void }).unref?.();
		let buffered = "";
		started.stdout?.setEncoding("utf8");
		started.stdout?.on("data", (chunk: string) => {
			buffered += chunk;
			let newline = buffered.indexOf("\n");
			while (newline >= 0) {
				handle(buffered.slice(0, newline));
				buffered = buffered.slice(newline + 1);
				newline = buffered.indexOf("\n");
			}
		});
		started.on("error", () => undefined);
		started.on("exit", () => {
			if (stopped || child !== started) return;
			restartTimer = setTimeout(() => start(true), WATCH_RESTART_MS);
			restartTimer.unref();
		});
		if (isRestart) events.resumed();
	};

	start(false);
	return {
		stop() {
			stopped = true;
			if (restartTimer) clearTimeout(restartTimer);
			child?.kill();
		},
	};
}
