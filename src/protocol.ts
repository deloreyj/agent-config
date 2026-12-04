/**
 * Wire protocol between a parent pi and the worker pis it started.
 *
 * Rex already tells the parent each worker's state (pi reports it per pane), so the
 * socket carries only what Rex cannot: a run's final answer, and follow-up messages.
 * The parent listens on one Unix socket per pi session; each worker connects to it.
 *
 * Nothing is written outside pi's own sessions. The task travels in the worker's
 * launch command, each side records what it must remember in its own pi session,
 * and the worker sends its latest answer again whenever it reconnects.
 *
 * Messages are JSON, one per line.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the parent tells a worker about itself, passed in the PI_REX_AGENT variable. */
export interface AgentIdentity {
	id: string;
	/** Name the parent and the user address the agent by; also the Rex tab label. */
	handle: string;
	description: string;
	workstream?: string;
	parentSocket: string;
}

export interface RunResult {
	/** Counts the worker's settled runs, starting at 1. */
	run: number;
	text: string;
	aborted: boolean;
	/** Set when the run ended because the model request failed. */
	error?: string;
	/** False when the run was started by someone typing in the worker's own tab. */
	requestedByParent: boolean;
}

export type WorkerMessage = { type: "hello"; id: string; latest?: RunResult } | { type: "result"; result: RunResult };

export type ParentMessage = { type: "message"; text: string };

export function socketDir(): string {
	return join(tmpdir(), "pi-rex");
}

/** Socket path for a pi session. Stable across restarts of that session, so workers can reconnect. */
export function socketPath(piSessionId: string): string {
	// Unix socket paths are limited to about 100 bytes, so the name is a short digest.
	return join(socketDir(), `${createHash("sha1").update(piSessionId).digest("hex").slice(0, 16)}.sock`);
}

export function send(socket: net.Socket, message: WorkerMessage | ParentMessage): void {
	if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

/** Call `handle` for each complete JSON line the socket receives. */
export function onMessages<T>(socket: net.Socket, handle: (message: T) => void): void {
	let buffered = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffered += chunk;
		let newline = buffered.indexOf("\n");
		while (newline >= 0) {
			const line = buffered.slice(0, newline);
			buffered = buffered.slice(newline + 1);
			if (line.trim()) {
				try {
					handle(JSON.parse(line) as T);
				} catch {
					// A malformed line is dropped; the connection stays usable.
				}
			}
			newline = buffered.indexOf("\n");
		}
	});
}

/** Whether something is accepting connections on a socket path. */
export function isListening(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = net.connect(path);
		const finish = (listening: boolean) => {
			probe.destroy();
			resolve(listening);
		};
		probe.setTimeout(500, () => finish(false));
		probe.once("connect", () => finish(true));
		probe.once("error", () => finish(false));
	});
}

/** Remove socket files left by pi processes that died without closing them. */
export async function sweepStaleSockets(keep: string): Promise<void> {
	let names: string[];
	try {
		names = fs.readdirSync(socketDir()).filter((name) => name.endsWith(".sock"));
	} catch {
		return;
	}
	for (const name of names) {
		const path = join(socketDir(), name);
		if (path === keep || (await isListening(path))) continue;
		fs.rmSync(path, { force: true });
	}
}
