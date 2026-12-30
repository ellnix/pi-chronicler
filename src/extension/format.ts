import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { localDay } from "../core/time.ts";

export function weekday(day: string): string {
	const name = new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
	return `${day} (${name})`;
}

export function today(): string {
	return weekday(localDay(new Date()));
}

/** Never throws: an error answer after a write has committed would have the agent repeat it. */
export function notify(ctx: ExtensionContext, message: string, level: "info" | "warning"): void {
	if (!ctx.hasUI) return;
	try {
		ctx.ui.notify(message, level);
	} catch {
		// The answer to the agent still says what happened.
	}
}

// The core's messages speak of its functions and fields; an agent only knows the tools.
const WORDING: [RegExp, string][] = [
	[/Reopen it in the same call with updateThread\(db, \d+, \{[^}]*\}\)/g, 'Give status "open" in the same chronicle_thread call'],
	[/updateThread\(db, (\d+), \{ status: "open" \}\)/g, 'chronicle_thread (thread $1, status "open")'],
	[/move the thread with updateThread/g, "move the thread with chronicle_thread"],
	[/Use updateProject to change it/g, "Use its id"],
	[/Remove that alias first, or choose another name/g, "Use that project's id, or choose another name"],
	[/Remove it from that project first, or choose another alias/g, "Use that project's id, or leave this alias out"],
	[/correctDates\.startedOn|startedOn|started_on/g, "started"],
	[/correctDates\.workedAt|workedAt/g, "day"],
	[/projectId/g, "project"],
	[/later work after \S+ on/g, "later work than"],
];

export function inToolTerms(message: string): string {
	return WORDING.reduce((text, [from, to]) => text.replace(from, to), message);
}
