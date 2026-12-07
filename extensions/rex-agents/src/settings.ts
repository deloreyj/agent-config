/** Optional user settings in `~/.pi/agent/rex-agents.json`. The file is only ever read. */

import * as fs from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface Settings {
	/** Label of the Rex session that holds one lead tab per workstream. */
	hubLabel: string;
	/**
	 * Whether a subagent's conversation is saved as a normal pi session (resumable with /resume).
	 * False keeps it in memory only: nothing is written, and it is lost when the tab closes.
	 */
	saveSubagentSessions: boolean;
}

export function readSettings(): Settings {
	let saved: Partial<Settings> = {};
	try {
		saved = JSON.parse(fs.readFileSync(join(getAgentDir(), "rex-agents.json"), "utf8")) as Partial<Settings>;
	} catch {
		// No settings file, or an unreadable one: use the defaults.
	}
	return {
		hubLabel: typeof saved.hubLabel === "string" && saved.hubLabel ? saved.hubLabel : "Hub",
		saveSubagentSessions: saved.saveSubagentSessions !== false,
	};
}
