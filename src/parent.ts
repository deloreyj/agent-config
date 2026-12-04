/**
 * Parent role: tools for starting subagents in Rex tabs.
 *
 * Rex is the source of truth for each subagent's state and for whether its tab still
 * exists. A socket carries final answers in and follow-up messages out. What this
 * session must remember across a restart is recorded in its own pi session.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type AgentIdentity, isListening, onMessages, type RunResult, send, socketDir, socketPath, sweepStaleSockets, type WorkerMessage } from "./protocol.ts";
import {
	closeWindow,
	currentTabLabel,
	findSessionsByLabel,
	focusWindow,
	inRex,
	type LaunchOptions,
	liveBlockIds,
	newSession,
	newWindow,
	type ProgramStatus,
	programStatus,
	type RexCreated,
	type SessionWatcher,
	showSessionInApp,
	watchSession,
} from "./rex.ts";
import { readSettings } from "./settings.ts";

/** Completions that land close together are reported in one message. */
const NOTICE_BATCH_MS = 250;
const MAX_RESULT_CHARS = 30_000;
/** Custom entry in this pi session: the log of subagents it started, reported on, and closed. */
const LOG_ENTRY = "rex-agents";

/** What this session records about a subagent, enough to find it again after a restart. */
interface AgentRecord {
	id: string;
	handle: string;
	description: string;
	rexSessionId: string;
	rexWindowId: string;
	rexBlockId: string;
	/** Where the user finds it, such as `Rex session "Backend", tab "auth-audit"`. */
	where: string;
}

type LogEntry = { event: "started"; agent: AgentRecord } | { event: "reported"; id: string; run: number } | { event: "closed"; id: string };

type RunOutcome = { kind: "settled"; result: RunResult } | { kind: "exited"; reason: string } | { kind: "blocked"; waitingOn: string };

interface Waiter {
	run: number;
	resolve: (outcome: RunOutcome) => void;
	/** Shows progress on the tool call that is waiting, such as the worker needing the user. */
	progress?: (text: string) => void;
}

interface Agent extends AgentRecord {
	/** Status pi last reported to Rex for the worker's pane; undefined until it reports one. */
	status?: ProgramStatus;
	latest?: RunResult;
	/** Highest run already reported to this session's model. */
	reportedRun: number;
	socket?: net.Socket;
	/** Messages sent while the worker was not connected. */
	outbox: string[];
	waiters: Waiter[];
}

interface Notice {
	text: string;
	needsTurn: boolean;
}

export interface ParentOptions {
	/** Set while developing: workers load the extension from this path. */
	devEntry?: string;
}

function slug(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32)
			.replace(/-+$/, "") || "agent"
	);
}

function truncate(text: string): string {
	if (text.length <= MAX_RESULT_CHARS) return text;
	return `${text.slice(0, MAX_RESULT_CHARS)}\n\n[Truncated at ${MAX_RESULT_CHARS} characters. The full answer is in the subagent's Rex tab.]`;
}

function waitingOn(status: ProgramStatus): string {
	return [status.kind, status.msg ? `"${status.msg}"` : ""].filter(Boolean).join(": ") || "a prompt";
}

function stateLine(agent: Agent): string {
	const state = agent.status?.state;
	if (!state) return "starting";
	if (state === "working") return "working";
	if (state === "blocked" && agent.status) return `waiting for you (${waitingOn(agent.status)})`;
	if (!agent.latest) return state;
	if (agent.latest.error) return "finished (model error)";
	return agent.latest.aborted ? "finished (run aborted)" : "finished";
}

/** A value passed as a command-line argument must not look like a flag or a file attachment. */
function asArgument(text: string): string {
	return /^[-@]/.test(text) ? `Task:\n${text}` : text;
}

const BRIDGE = (identity: AgentIdentity) =>
	[
		`You are a subagent named "${identity.handle}", started by another pi session${identity.workstream ? ` leading the "${identity.workstream}" workstream` : ""}.`,
		"You run in your own Rex tab. The user can watch you there and may type to you directly.",
		"",
		"The final message of each run is returned to the session that started you, and it is all that session sees of your work.",
		"Make it complete and self-contained: what you did or found, file paths (with line numbers where they help), commit SHAs if you committed,",
		"what you verified and how, and anything left undone. The parent cannot answer questions mid-task; if you are blocked, say exactly what you need in your final message.",
	].join("\n");

export function setupParent(pi: ExtensionAPI, options: ParentOptions): void {
	const agents = new Map<string, Agent>();
	const watchers = new Map<string, SessionWatcher>();
	let context: ExtensionContext | undefined;
	let piSessionId = "";
	let server: net.Server | undefined;
	let listenPath = "";
	let widgetText = "";
	let pendingNotices: Notice[] = [];
	let noticeTimer: NodeJS.Timeout | undefined;

	const log = (entry: LogEntry) => pi.appendEntry(LOG_ENTRY, entry);

	/** Placement runs one at a time, so parallel Agent calls cannot each create the same session. */
	let placing: Promise<unknown> = Promise.resolve();

	/**
	 * Open a subagent's tab in the Rex session labelled `label`, creating the session first if
	 * there is none. The subagent is then the new session's first tab.
	 */
	const openSubagentTab = (label: string, handle: string, launch: LaunchOptions): Promise<RexCreated & { session_id: string; createdSession: boolean }> => {
		const place = async () => {
			const sessions = await findSessionsByLabel(label);
			if (sessions.length > 1) {
				throw new Error(`${sessions.length} Rex sessions are labelled "${label}", so it is unclear which should hold this subagent. Rename the extras.`);
			}
			const existing = sessions[0];
			if (existing) return { session_id: existing.session_id, ...(await newWindow(existing.session_id, handle, launch)), createdSession: false };
			return { ...(await newSession(label, handle, launch)), createdSession: true };
		};
		const placed = placing.then(place, place);
		placing = placed.catch(() => undefined);
		return placed;
	};

	const find = (idOrHandle: string): Agent | undefined => {
		const wanted = idOrHandle.trim().replace(/^@/, "").toLowerCase();
		for (const agent of agents.values()) {
			if (agent.id === wanted || agent.handle.toLowerCase() === wanted) return agent;
		}
		return undefined;
	};

	const agentInPane = (blockId: string): Agent | undefined => [...agents.values()].find((agent) => agent.rexBlockId === blockId);

	const uniqueHandle = (base: string): string => {
		const taken = new Set([...agents.values()].map((agent) => agent.handle));
		if (!taken.has(base)) return base;
		for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
	};

	const refreshWidget = () => {
		if (!context?.hasUI) return;
		const lines = [...agents.values()].map((agent) => `  ${agent.handle} · ${stateLine(agent)} · ${agent.description}`);
		const text = lines.length ? ["Subagents (Rex tabs)", ...lines].join("\n") : "";
		if (text === widgetText) return;
		widgetText = text;
		context.ui.setWidget("rex-agents", text ? text.split("\n") : undefined);
	};

	const notify = (notice: Notice) => {
		pendingNotices.push(notice);
		if (noticeTimer) return;
		noticeTimer = setTimeout(() => {
			const notices = pendingNotices;
			pendingNotices = [];
			noticeTimer = undefined;
			pi.sendMessage(
				{ customType: "rex-agents", content: notices.map((entry) => entry.text).join("\n\n"), display: true },
				{ triggerTurn: notices.some((entry) => entry.needsTurn), deliverAs: "steer" },
			);
		}, NOTICE_BATCH_MS);
	};

	const completionText = (agent: Agent, result: RunResult): string => {
		const status = result.error ? "error" : result.aborted ? "aborted" : "completed";
		const lines = [`<subagent-result agent="${agent.handle}" id="${agent.id}" run="${result.run}" status="${status}">`, `Task: ${agent.description}`];
		if (!result.requestedByParent) lines.push("This run was started by the user typing in the subagent's tab, not by you.");
		lines.push("", truncate(result.text), "</subagent-result>");
		return lines.join("\n");
	};

	/** Keep the process alive while a tool call waits on a worker; a headless parent has nothing else holding it open. */
	const holdProcessWhileWaiting = () => {
		const waiting = [...agents.values()].some((agent) => agent.waiters.length > 0);
		if (waiting) server?.ref();
		else server?.unref();
	};

	/** Follow exactly the Rex sessions that hold this session's subagents. */
	const syncWatchers = () => {
		const needed = new Set([...agents.values()].map((agent) => agent.rexSessionId));
		for (const [sessionId, watcher] of watchers) {
			if (needed.has(sessionId)) continue;
			watcher.stop();
			watchers.delete(sessionId);
		}
		for (const sessionId of needed) {
			if (watchers.has(sessionId)) continue;
			watchers.set(
				sessionId,
				watchSession(sessionId, {
					status: (blockId, status) => {
						const agent = agentInPane(blockId);
						if (agent) setStatus(agent, status);
					},
					ended: (blockId) => {
						const agent = agentInPane(blockId);
						if (agent) forget(agent, "Its tab closed, or its pi exited, before the run finished.");
					},
					resumed: () => void reconcile(sessionId),
				}),
			);
		}
	};

	/** Stop tracking an agent whose tab is gone, releasing anything waiting on it. */
	const forget = (agent: Agent, reason: string, closedByUs = false) => {
		if (agents.get(agent.id) !== agent) return;
		agents.delete(agent.id);
		log({ event: "closed", id: agent.id });
		agent.socket?.destroy();
		const waiting = agent.waiters.splice(0);
		for (const waiter of waiting) waiter.resolve({ kind: "exited", reason });
		holdProcessWhileWaiting();
		syncWatchers();
		// Unfinished means its current run never produced an answer.
		const unfinished = agent.status?.state === "working" || agent.status?.state === "blocked" || (!agent.status && !agent.latest);
		if (unfinished && waiting.length === 0 && !closedByUs) {
			notify({
				text: `<subagent-exited agent="${agent.handle}" id="${agent.id}">${reason} No result was produced for: ${agent.description}</subagent-exited>`,
				needsTurn: true,
			});
		}
		refreshWidget();
	};

	/** Apply a status pi reported to Rex, and say so when the worker starts waiting on the user. */
	const setStatus = (agent: Agent, status: ProgramStatus) => {
		const wasBlocked = agent.status?.state === "blocked";
		agent.status = status;
		refreshWidget();
		if (status.state !== "blocked" || wasBlocked) return;
		const what = waitingOn(status);
		if (agent.waiters.length === 0) {
			notify({
				text: `<subagent-blocked agent="${agent.handle}" id="${agent.id}">Waiting for the user in ${agent.where}: ${what}. It cannot continue until the user answers there. Tell the user; you cannot answer for them.</subagent-blocked>`,
				needsTurn: true,
			});
			return;
		}
		// A tool call is waiting on this agent, so the model cannot act until the user answers.
		if (context?.hasUI) {
			for (const waiter of agent.waiters) waiter.progress?.(`Subagent ${agent.handle} is waiting for you in ${agent.where}: ${what}`);
			return;
		}
		// A headless parent has no one to show that to; end the wait so its model can report it.
		for (const waiter of agent.waiters.splice(0)) waiter.resolve({ kind: "blocked", waitingOn: what });
		holdProcessWhileWaiting();
	};

	/** Catch up with Rex after starting to follow a session, or after its event stream dropped. */
	const reconcile = async (sessionId: string) => {
		const blocks = await liveBlockIds(sessionId);
		for (const agent of [...agents.values()].filter((entry) => entry.rexSessionId === sessionId)) {
			if (!blocks?.has(agent.rexBlockId)) {
				forget(agent, "Its tab is gone.");
				continue;
			}
			const status = await programStatus(sessionId, agent.rexBlockId);
			if (status && agents.get(agent.id) === agent) setStatus(agent, status);
		}
	};

	const receiveResult = (agent: Agent, result: RunResult) => {
		if (!agent.latest || result.run >= agent.latest.run) agent.latest = result;
		refreshWidget();
		// Already reported: the worker sends its latest answer again each time it connects.
		if (result.run <= agent.reportedRun) return;
		agent.reportedRun = result.run;
		log({ event: "reported", id: agent.id, run: result.run });
		const ready = agent.waiters.filter((waiter) => waiter.run <= result.run);
		if (ready.length > 0) {
			agent.waiters = agent.waiters.filter((waiter) => waiter.run > result.run);
			for (const waiter of ready) waiter.resolve({ kind: "settled", result });
			holdProcessWhileWaiting();
		} else {
			notify({ text: completionText(agent, result), needsTurn: result.requestedByParent });
		}
	};

	const onConnection = (socket: net.Socket) => {
		socket.unref();
		let agent: Agent | undefined;
		onMessages<WorkerMessage>(socket, (message) => {
			if (message.type === "hello") {
				agent = agents.get(message.id);
				if (!agent) {
					// Not one of this session's subagents.
					socket.destroy();
					return;
				}
				agent.socket?.destroy();
				agent.socket = socket;
				for (const text of agent.outbox.splice(0)) send(socket, { type: "message", text });
				if (message.latest) receiveResult(agent, message.latest);
			} else if (agent && agent.socket === socket && message.type === "result") {
				receiveResult(agent, message.result);
			}
		});
		socket.on("error", () => undefined);
		socket.on("close", () => {
			// The worker may be reloading; Rex, not this connection, says whether it is gone.
			if (agent?.socket === socket) agent.socket = undefined;
		});
	};

	const ensureServer = async (): Promise<string> => {
		if (server) return listenPath;
		const path = socketPath(piSessionId);
		fs.mkdirSync(socketDir(), { recursive: true, mode: 0o700 });
		if (fs.existsSync(path)) {
			if (await isListening(path)) throw new Error("Another pi process is already managing subagents for this session.");
			fs.rmSync(path, { force: true });
		}
		const created = net.createServer(onConnection);
		await new Promise<void>((resolve, reject) => {
			created.once("error", reject);
			created.listen(path, () => {
				created.off("error", reject);
				resolve();
			});
		});
		created.unref();
		server = created;
		listenPath = path;
		void sweepStaleSockets(path);
		return path;
	};

	const waitForRun = async (
		agent: Agent,
		run: number,
		signal: AbortSignal | undefined,
		progress?: (text: string) => void,
	): Promise<RunOutcome | "cancelled"> => {
		try {
			return await new Promise<RunOutcome | "cancelled">((resolve) => {
				const waiter: Waiter = { run, resolve, progress };
				agent.waiters.push(waiter);
				holdProcessWhileWaiting();
				signal?.addEventListener(
					"abort",
					() => {
						agent.waiters = agent.waiters.filter((candidate) => candidate !== waiter);
						resolve("cancelled");
					},
					{ once: true },
				);
			});
		} finally {
			holdProcessWhileWaiting();
		}
	};

	const describeOutcome = (agent: Agent, outcome: RunOutcome | "cancelled"): string => {
		const who = `${agent.handle} (${agent.id})`;
		if (outcome === "cancelled") return `Stopped waiting. ${who} keeps running in its Rex tab; its result will arrive as a <subagent-result> message.`;
		if (outcome.kind === "exited") return `${who} produced no result. ${outcome.reason}`;
		if (outcome.kind === "blocked") return `${who} has not finished: it is waiting for the user in ${agent.where} (${outcome.waitingOn}). It continues once the user answers there.`;
		return completionText(agent, outcome.result);
	};

	interface Launch {
		prompt: string;
		model?: string;
		thinking?: string;
		tools?: string;
		excludeTools?: string;
	}

	/** The worker is a standard pi; everything here is one of pi's own launch flags. */
	const workerCommand = (identity: AgentIdentity, launch: Launch): string[] => {
		const command = ["env", `PI_REX_AGENT=${JSON.stringify(identity)}`];
		if (options.devEntry) command.push(`PI_REX_AGENTS_DEV=${options.devEntry}`);
		command.push("pi", "--name", `${identity.handle}: ${identity.description}`);
		if (options.devEntry) command.push("-e", options.devEntry);
		if (!readSettings().saveSubagentSessions) command.push("--no-session");
		if (launch.model) command.push("--model", launch.model);
		if (launch.thinking) command.push("--thinking", launch.thinking);
		if (launch.tools) command.push("--tools", launch.tools);
		if (launch.excludeTools) command.push("--exclude-tools", launch.excludeTools);
		command.push("--append-system-prompt", BRIDGE(identity), asArgument(launch.prompt));
		return command;
	};

	pi.registerTool({
		name: "Agent",
		label: "Agent",
		description: [
			"Start a subagent: a separate pi session in its own Rex tab, with its own context window.",
			"The subagent does not see this conversation, so the prompt must be a complete brief: goal, relevant paths, constraints, and what to report back.",
			"By default it runs in the background: the call returns at once and the result arrives later as a <subagent-result> message. Set run_in_background to false to wait for the result.",
			"The user can open the tab to watch or type to the subagent.",
		].join("\n"),
		promptSnippet: "Start a subagent in its own Rex tab (separate pi session, separate context)",
		promptGuidelines: [
			"Use Agent for self-contained work that would otherwise fill this conversation's context, and to run independent tasks in parallel; do small lookups yourself.",
			"After Agent starts a background subagent, do not poll it: its <subagent-result> arrives on its own. Use steer_subagent to redirect or continue it, and close_subagent when its tab is no longer needed.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "The complete task brief for the subagent" }),
			description: Type.String({ description: "3-6 word summary, shown in the tab and status list" }),
			name: Type.Optional(Type.String({ description: "Short handle for this agent, such as auth-audit. Becomes the Rex tab label" })),
			run_in_background: Type.Optional(Type.Boolean({ description: "Defaults to true. False waits and returns the result inline" })),
			model: Type.Optional(Type.String({ description: "Model as provider/id. Defaults to this session's model" })),
			thinking: Type.Optional(Type.String({ description: "Thinking level: off, minimal, low, medium, high, xhigh, max. Defaults to this session's" })),
			cwd: Type.Optional(Type.String({ description: "Working directory. Defaults to this session's" })),
			exclude_tools: Type.Optional(
				Type.String({ description: 'Comma-separated tools the subagent must not have, such as "edit,write" for read-only work. Patterns with * are allowed' }),
			),
			tools: Type.Optional(Type.String({ description: "Comma-separated allowlist of tools for the subagent. Omit to give it the standard set" })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (!inRex()) throw new Error("Agent needs Rex: this pi is not running in a Rex terminal.");
			// Subagents open in the Rex session named after this pi's tab, so a tab's subagents are always in one place.
			const tabLabel = await currentTabLabel();
			if (!tabLabel) throw new Error("Agent could not find this pi's tab in Rex, so it cannot tell which session should hold the subagent.");

			const parentSocket = await ensureServer();
			const handle = uniqueHandle(slug(params.name ?? params.description));
			const identity: AgentIdentity = {
				id: randomBytes(4).toString("hex"),
				handle,
				description: params.description,
				workstream: tabLabel,
				parentSocket,
			};
			const created = await openSubagentTab(tabLabel, handle, {
				cwd: params.cwd ?? ctx.cwd,
				command: workerCommand(identity, {
					prompt: params.prompt,
					model: params.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
					thinking: params.thinking ?? ctx.thinkingLevel,
					tools: params.tools,
					excludeTools: params.exclude_tools,
				}),
			});
			const record: AgentRecord = {
				id: identity.id,
				handle,
				description: params.description,
				rexSessionId: created.session_id,
				rexWindowId: created.window_id,
				rexBlockId: created.block_id,
				where: `Rex session "${tabLabel}", tab "${handle}"`,
			};
			const agent: Agent = { ...record, reportedRun: 0, outbox: [], waiters: [] };
			agents.set(agent.id, agent);
			log({ event: "started", agent: record });
			syncWatchers();
			refreshWidget();

			const details = { id: agent.id, handle };
			const sessionNote = created.createdSession ? ` Created Rex session "${tabLabel}" for this tab's subagents.` : "";
			if (params.run_in_background ?? true) {
				return {
					content: [
						{ type: "text", text: `Started ${handle} (id ${agent.id}) in ${agent.where}.${sessionNote} Its result will arrive as a <subagent-result> message; do not poll.` },
					],
					details,
				};
			}
			const outcome = await waitForRun(agent, 1, signal, (text) => onUpdate?.({ content: [{ type: "text", text }], details }));
			return { content: [{ type: "text", text: describeOutcome(agent, outcome) }], details };
		},
	});

	pi.registerTool({
		name: "get_subagent_result",
		label: "Subagent result",
		description: "Get a subagent's current status and its latest result. Results normally arrive on their own; use this to re-read one, or with wait to block until the current run finishes.",
		parameters: Type.Object({
			agent_id: Type.String({ description: "Agent id or handle" }),
			wait: Type.Optional(Type.Boolean({ description: "Wait for the current run to finish" })),
		}),
		async execute(_toolCallId, params, signal) {
			const agent = find(params.agent_id);
			if (!agent) throw new Error(`No running subagent "${params.agent_id}". It may have been closed.`);
			const running = !agent.status || agent.status.state === "working" || agent.status.state === "blocked";
			if (params.wait && running) {
				const outcome = await waitForRun(agent, (agent.latest?.run ?? 0) + 1, signal);
				return { content: [{ type: "text", text: describeOutcome(agent, outcome) }], details: undefined };
			}
			const result = agent.latest ? `\n\n${completionText(agent, agent.latest)}` : "";
			return {
				content: [{ type: "text", text: `${agent.handle} (${agent.id}) is ${stateLine(agent)}; ${agent.latest?.run ?? 0} run(s) finished.${result}` }],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "steer_subagent",
		label: "Steer subagent",
		description:
			"Send a message to a subagent. A running subagent receives it after its current tool calls; a finished one starts a new run with its earlier context intact, and that run's result arrives as a new <subagent-result>.",
		parameters: Type.Object({
			agent_id: Type.String({ description: "Agent id or handle" }),
			message: Type.String({ description: "The message to send" }),
		}),
		async execute(_toolCallId, params) {
			const agent = find(params.agent_id);
			if (!agent) throw new Error(`No running subagent "${params.agent_id}". It may have been closed.`);
			let effect = agent.status?.state === "working" ? "It will see the message after its current tool calls." : "It was not running, so this starts a new run.";
			if (agent.socket) send(agent.socket, { type: "message", text: params.message });
			else {
				agent.outbox.push(params.message);
				effect = "It is not connected right now; the message will be delivered when it connects.";
			}
			return { content: [{ type: "text", text: `Sent to ${agent.handle}. ${effect}` }], details: undefined };
		},
	});

	pi.registerTool({
		name: "close_subagent",
		label: "Close subagent",
		description: "Close a subagent's Rex tab, ending its pi session. Use when its work is finished and the tab is no longer needed, or to stop a run.",
		parameters: Type.Object({ agent_id: Type.String({ description: "Agent id or handle" }) }),
		async execute(_toolCallId, params) {
			const agent = find(params.agent_id);
			if (!agent) throw new Error(`No running subagent "${params.agent_id}". It may already be closed.`);
			forget(agent, "Its tab was closed.", true);
			await closeWindow(agent.rexSessionId, agent.rexWindowId).catch(() => undefined);
			return { content: [{ type: "text", text: `Closed ${agent.handle} (${agent.id}).` }], details: undefined };
		},
	});

	pi.registerCommand("agents", {
		description: "List this session's subagents and jump to one's Rex tab",
		handler: async (_args, ctx) => {
			const entries = [...agents.values()];
			if (entries.length === 0) {
				ctx.ui.notify("No subagents are running for this session.", "info");
				return;
			}
			const labels = entries.map((agent) => `${agent.handle} · ${stateLine(agent)} · ${agent.description}`);
			const choice = await ctx.ui.select("Subagents: choose one to show its tab", labels);
			const chosen = entries[labels.indexOf(choice ?? "")];
			if (!chosen) return;
			await focusWindow(chosen.rexSessionId, chosen.rexWindowId).catch(() => undefined);
			const shown = await showSessionInApp(chosen.rexSessionId, chosen.rexWindowId);
			if (!shown) ctx.ui.notify(`Selected its tab in ${chosen.where}. Switch to that Rex session to see it.`, "info");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		context = ctx;
		piSessionId = ctx.sessionManager.getSessionId();
		// Rebuild the subagents this session started before a restart from its own log.
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== LOG_ENTRY) continue;
			const logged = entry.data as LogEntry;
			if (logged.event === "started") agents.set(logged.agent.id, { ...logged.agent, reportedRun: 0, outbox: [], waiters: [] });
			else if (logged.event === "closed") agents.delete(logged.id);
			else {
				const agent = agents.get(logged.id);
				if (agent) agent.reportedRun = Math.max(agent.reportedRun, logged.run);
			}
		}
		if (agents.size === 0 || !inRex()) {
			agents.clear();
			return;
		}
		// Listen again so they can reconnect, then ask Rex which still exist and what state they are in.
		await ensureServer().catch(() => undefined);
		syncWatchers();
		for (const sessionId of new Set([...agents.values()].map((agent) => agent.rexSessionId))) await reconcile(sessionId);
		refreshWidget();
	});

	pi.on("session_shutdown", async () => {
		if (noticeTimer) clearTimeout(noticeTimer);
		for (const watcher of watchers.values()) watcher.stop();
		watchers.clear();
		for (const agent of agents.values()) {
			for (const waiter of agent.waiters.splice(0)) waiter.resolve({ kind: "exited", reason: "This session shut down while waiting." });
			agent.socket?.destroy();
		}
		agents.clear();
		server?.close();
		server = undefined;
		// Node removes the socket file on close; make sure nothing is left if it could not.
		if (listenPath) fs.rmSync(listenPath, { force: true });
	});
}
