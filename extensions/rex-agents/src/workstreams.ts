/**
 * Workstreams: a long-running category of work.
 *
 * Each workstream is one lead tab in the hub Rex session, plus its own Rex session
 * where the lead's subagents open as tabs. Closing a workstream removes both.
 *
 * Rex is the only record: a workstream is a hub tab and a session that share a label.
 */

import * as fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { closeWindow, findSessionsByLabel, inRex, killSession, listWindows, newSession, newWindow, type RexSession, type RexWindow, showSessionInApp } from "./rex.ts";
import { readSettings } from "./settings.ts";

export interface WorkstreamOptions {
	devEntry?: string;
}

const USAGE = "Usage: /ws [list] | /ws open <name> [directory] | /ws close <name>";

/** Split on spaces, keeping double-quoted text together, so `open "Side Project" ~/code/side-project` works. */
function words(input: string): string[] {
	return [...input.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
}

function expand(path: string, cwd: string): string {
	if (path === "~") return homedir();
	return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path);
}

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

const LEAD_BRIEF = (name: string) =>
	[
		`You are the lead for the "${name}" workstream. The user talks to you in this tab of the Rex hub session.`,
		`Delegate self-contained work with the Agent tool. Each subagent opens as its own tab in the Rex session "${name}", where the user can watch it and type to it.`,
		"A subagent sees none of this conversation, so give it a complete brief. Its result returns to you as a <subagent-result> message.",
		"Keep this conversation for decisions, coordination, and reporting to the user; push investigation and implementation detail into subagents.",
	].join("\n");

// The lead finds its subagents' session from its tab label, which is the workstream's name.
function leadCommand(name: string, options: WorkstreamOptions): string[] {
	const command = options.devEntry ? ["env", `PI_REX_AGENTS_DEV=${options.devEntry}`] : [];
	command.push("pi", "--name", `${name} lead`, "--append-system-prompt", LEAD_BRIEF(name));
	if (options.devEntry) command.push("-e", options.devEntry);
	return command;
}

/** The hub session, or an explanation of why it cannot be identified. */
async function findHub(hubLabel: string): Promise<{ hub?: RexSession; problem?: string }> {
	const hubs = await findSessionsByLabel(hubLabel);
	if (hubs.length > 1) return { problem: `${hubs.length} Rex sessions are labelled "${hubLabel}". Keep one as the hub and rename the others.` };
	return { hub: hubs[0] };
}

async function leadTabs(hub: RexSession | undefined): Promise<RexWindow[]> {
	return hub ? await listWindows(hub.session_id).catch(() => []) : [];
}

async function open(name: string, directory: string | undefined, ctx: ExtensionCommandContext, options: WorkstreamOptions): Promise<void> {
	const { hubLabel } = readSettings();
	if (sameName(name, hubLabel)) {
		ctx.ui.notify(`"${name}" is the hub session's label; choose another workstream name.`, "error");
		return;
	}
	const cwd = directory ? expand(directory, ctx.cwd) : ctx.cwd;
	if (!fs.existsSync(cwd)) {
		ctx.ui.notify(`Directory does not exist: ${cwd}`, "error");
		return;
	}
	const { hub, problem } = await findHub(hubLabel);
	if (problem) {
		ctx.ui.notify(problem, "error");
		return;
	}
	if ((await leadTabs(hub)).some((tab) => sameName(tab.label, name))) {
		ctx.ui.notify(`Workstream "${name}" is already open: "${hubLabel}" has a tab with that label.`, "warning");
		return;
	}
	const existing = await findSessionsByLabel(name);
	if (existing.length > 1) {
		ctx.ui.notify(`${existing.length} Rex sessions are labelled "${name}". Rename the extras, then open the workstream.`, "error");
		return;
	}

	const adopted = existing[0];
	if (!adopted) await newSession(name, "shell", { cwd });
	const command = leadCommand(name, options);
	const lead = hub
		? { session_id: hub.session_id, ...(await newWindow(hub.session_id, name, { cwd, command, focus: true })) }
		: await newSession(hubLabel, name, { cwd, command });

	const shown = await showSessionInApp(lead.session_id, lead.window_id);
	const sessionNote = adopted ? `Subagents will open in the existing Rex session "${name}".` : `Created Rex session "${name}" for its subagents.`;
	const hubNote = shown ? "" : ` Switch to the "${hubLabel}" session to talk to the lead.`;
	ctx.ui.notify(`Opened workstream "${name}": lead tab in "${hubLabel}". ${sessionNote}${hubNote}`, "info");
}

async function close(name: string, ctx: ExtensionCommandContext): Promise<void> {
	const { hubLabel } = readSettings();
	const { hub, problem } = await findHub(hubLabel);
	if (problem) {
		ctx.ui.notify(problem, "error");
		return;
	}
	const tabs = await leadTabs(hub);
	const leadTab = tabs.find((tab) => sameName(tab.label, name));
	const sessions = (await findSessionsByLabel(name)).filter((session) => session.session_id !== hub?.session_id);
	if (sessions.length > 1) {
		ctx.ui.notify(`${sessions.length} Rex sessions are labelled "${name}", so it is unclear which to end. Rename the extras first.`, "error");
		return;
	}
	const session = sessions[0];
	// Only a lead tab makes something a workstream; a Rex session that merely has this label is left alone.
	if (!hub || !leadTab) {
		ctx.ui.notify(`No open workstream "${name}": "${hubLabel}" has no tab with that label. Run /ws to list them.`, "error");
		return;
	}

	const sessionTabs = session ? await listWindows(session.session_id).catch(() => []) : [];
	const parts = [`closes its lead tab in "${hubLabel}"`];
	if (session) parts.push(`ends the Rex session "${session.label}" with ${sessionTabs.length} tab(s), stopping every program in them`);
	const confirmed = await ctx.ui.confirm(`Close workstream "${name}"?`, `This ${parts.join(" and ")}.`);
	if (!confirmed) return;

	if (session) await killSession(session.session_id).catch(() => undefined);
	ctx.ui.notify(`Closed workstream "${name}".`, "info");
	// The lead tab goes last: it may be the tab running this command.
	// Rex keeps a session whose last tab closed, so the hub ends with its last lead.
	if (tabs.length === 1) await killSession(hub.session_id).catch(() => undefined);
	else await closeWindow(hub.session_id, leadTab.window_id).catch(() => undefined);
}

async function list(ctx: ExtensionCommandContext): Promise<void> {
	const { hubLabel } = readSettings();
	const { hub, problem } = await findHub(hubLabel);
	if (problem) {
		ctx.ui.notify(problem, "error");
		return;
	}
	const tabs = await leadTabs(hub);
	if (tabs.length === 0) {
		ctx.ui.notify(`No workstreams are open. ${USAGE}`, "info");
		return;
	}
	const lines: string[] = [];
	for (const tab of tabs) {
		const sessions = await findSessionsByLabel(tab.label);
		const subagentTabs = sessions.length === 1 ? await listWindows(sessions[0].session_id).catch(() => []) : [];
		const sessionNote = sessions.length === 1 ? `${subagentTabs.length} tab(s) in its session` : sessions.length === 0 ? "its Rex session is gone" : `${sessions.length} sessions share its label`;
		lines.push(`${tab.label} · ${sessionNote}`);
	}
	ctx.ui.notify(lines.join("\n"), "info");
}

export function setupWorkstreams(pi: ExtensionAPI, options: WorkstreamOptions): void {
	pi.registerCommand("ws", {
		description: "Workstreams: open, close, or list (a lead tab in the hub plus a Rex session for its subagents)",
		handler: async (args, ctx) => {
			if (!inRex()) {
				ctx.ui.notify("Workstreams need Rex: this pi is not running in a Rex terminal.", "error");
				return;
			}
			const [action = "list", name, directory] = words(args);
			try {
				if (action === "list") await list(ctx);
				else if (action === "open" && name) await open(name, directory, ctx, options);
				else if (action === "close" && name) await close(name, ctx);
				else ctx.ui.notify(USAGE, "warning");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
