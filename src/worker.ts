/**
 * Worker role: this pi was started by a parent, in its own Rex tab, to do one task.
 * It sends each run's final answer to the parent's socket and takes follow-up
 * messages from it. Its state is reported to Rex by pi itself.
 */

import * as net from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AgentIdentity, onMessages, type ParentMessage, type RunResult, send } from "./protocol.ts";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 5_000;
/** Custom entry in the worker's own pi session recording each settled run. */
const RUN_ENTRY = "rex-agents-run";

/** How the run ended: the last assistant text, and the model error if the final request failed. */
function runEnding(ctx: ExtensionContext): { text: string; error?: string } {
	const branch = ctx.sessionManager.getBranch();
	let error: string | undefined;
	let sawFinalMessage = false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (!sawFinalMessage) {
			sawFinalMessage = true;
			if (entry.message.stopReason === "error") error = entry.message.errorMessage?.split("\n")[0] || "The model request failed.";
		}
		const text = entry.message.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		if (text) return { text, error };
	}
	return { text: "", error };
}

/** The most recent run this session recorded, if any. */
function latestRun(ctx: ExtensionContext): RunResult | undefined {
	let latest: RunResult | undefined;
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === RUN_ENTRY) latest = entry.data as RunResult;
	}
	return latest;
}

export function setupWorker(pi: ExtensionAPI, identity: AgentIdentity): void {
	let context: ExtensionContext | undefined;
	let socket: net.Socket | undefined;
	let reconnectTimer: NodeJS.Timeout | undefined;
	let reconnectDelay = RECONNECT_MIN_MS;
	let connecting = false;
	let stopped = false;
	let latest: RunResult | undefined;
	// The first run is the parent's task; later runs are the parent's when one of its messages starts them.
	let runRequestedByParent = true;

	const deliver = (text: string) => {
		if (!context) return;
		runRequestedByParent = true;
		try {
			if (context.isIdle()) pi.sendUserMessage(text);
			else pi.sendUserMessage(text, { deliverAs: "steer" });
		} catch {
			// A run began between the idle check and the send.
			pi.sendUserMessage(text, { deliverAs: "steer" });
		}
	};

	const connect = () => {
		if (stopped || socket || connecting) return;
		connecting = true;
		const attempt = net.connect(identity.parentSocket);
		// The connection must not keep pi alive after the user quits it.
		attempt.unref();
		let lost = false;
		const onLost = () => {
			if (lost) return;
			lost = true;
			connecting = false;
			if (socket === attempt) socket = undefined;
			attempt.destroy();
			if (stopped) return;
			// The parent is restarting, or gone. Keep trying: a resumed parent listens on the same path.
			reconnectTimer = setTimeout(connect, reconnectDelay);
			reconnectTimer.unref();
			reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
		};
		attempt.once("connect", () => {
			connecting = false;
			socket = attempt;
			reconnectDelay = RECONNECT_MIN_MS;
			// The latest answer goes with every connection; the parent knows which runs it has already reported.
			send(attempt, { type: "hello", id: identity.id, latest });
		});
		onMessages<ParentMessage>(attempt, (message) => {
			if (message.type === "message") deliver(message.text);
		});
		attempt.once("error", onLost);
		attempt.once("close", onLost);
	};

	pi.on("session_start", async (_event, ctx) => {
		context = ctx;
		latest = latestRun(ctx);
		connect();
	});

	pi.on("agent_settled", async (event, ctx) => {
		context = ctx;
		const { text, error } = runEnding(ctx);
		let answer = text || "(The agent produced no text.)";
		// After an abort or a failed request the last text is not a final answer, and may predate this run.
		let interruption: string | undefined;
		if (error) interruption = `(The run ended with a model error, not a final answer: ${error})`;
		else if (event.aborted) interruption = "(The run was aborted before a final answer: it was interrupted in its tab, or the tab was closed.)";
		if (interruption) answer = text ? `${interruption}\n\nLast message before that:\n${text}` : interruption;

		latest = { run: (latest?.run ?? 0) + 1, text: answer, aborted: event.aborted, error, requestedByParent: runRequestedByParent };
		runRequestedByParent = false;
		// Recorded in this pi session so the answer survives a reload and can be sent again.
		pi.appendEntry(RUN_ENTRY, latest);
		if (socket) send(socket, { type: "result", result: latest });
	});

	pi.on("session_shutdown", async () => {
		stopped = true;
		if (reconnectTimer) clearTimeout(reconnectTimer);
		socket?.end();
		socket = undefined;
	});
}
