/**
 * pi-rex-agents: subagents that run as real pi sessions in Rex tabs.
 *
 * One extension, two roles:
 *   worker  started with PI_REX_AGENT set: do one task and send the answer to the parent's socket.
 *   parent  otherwise: can start workers and manage workstreams.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setupParent } from "./parent.ts";
import type { AgentIdentity } from "./protocol.ts";
import { setupWorker } from "./worker.ts";
import { setupWorkstreams } from "./workstreams.ts";

/** A worker's identity is kept on the process so an extension reload picks it up again. */
const IDENTITY = Symbol.for("pi-rex-agents.identity");
const shared = globalThis as { [IDENTITY]?: AgentIdentity };

function claimWorkerRole(): AgentIdentity | undefined {
	if (shared[IDENTITY]) return shared[IDENTITY];
	const raw = process.env.PI_REX_AGENT;
	if (!raw) return undefined;
	// Remove the variable so a pi started from inside this one (by its bash tool, say)
	// does not inherit it and report as the same agent.
	delete process.env.PI_REX_AGENT;
	try {
		shared[IDENTITY] = JSON.parse(raw) as AgentIdentity;
	} catch {
		return undefined;
	}
	return shared[IDENTITY];
}

export default function (pi: ExtensionAPI) {
	const identity = claimWorkerRole();
	if (identity) {
		setupWorker(pi, identity);
		return;
	}
	// Set while developing: the tabs this pi opens load the extension from this path.
	const devEntry = process.env.PI_REX_AGENTS_DEV || undefined;
	setupParent(pi, { devEntry });
	setupWorkstreams(pi, { devEntry });
}
