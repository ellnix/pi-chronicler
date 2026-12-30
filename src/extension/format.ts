import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssetDeletionFailure } from "../core/assets.ts";
import type { FoundEntry } from "../core/search.ts";
import { localDay } from "../core/time.ts";

export function weekday(day: string): string {
	const name = new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
	return `${day} (${name})`;
}

export function today(): string {
	return weekday(localDay(new Date()));
}

export function days(entry: { startedOn: string; localDate: string }, show: (day: string) => string = (day) => day): string {
	return entry.startedOn === entry.localDate ? show(entry.localDate) : `${show(entry.startedOn)} to ${show(entry.localDate)}`;
}

export function place(entry: FoundEntry): string {
	const project = entry.projectId === null ? "no project" : `project ${entry.projectId} ${entry.project}`;
	const archived = entry.threadStatus === "archived" ? " (archived)" : "";
	const thread = entry.threadId === null ? "no thread" : `thread ${entry.threadId} ${entry.thread}${archived}`;
	return `${project} | ${thread}`;
}

export function assetLine(asset: FoundEntry["assets"][number]): string {
	const about = [asset.type, asset.role, asset.caption].filter(Boolean).join(" | ");
	return `asset ${asset.id} | ${about} | ${asset.file}`;
}

/** Everything about an entry: an update replaces fields, so the agent has to see the old ones. */
export function entryBlock(entry: FoundEntry): string {
	const head = [entry.id, entry.headline, place(entry), days(entry), entry.status, ...(entry.private ? ["private"] : [])];
	const text = (name: string, value: string | null) => (value ? [`  ${name}: ${value.replaceAll("\n", "\n    ")}`] : []);
	return [
		`- ${head.join(" | ")}`,
		...text("why", entry.why),
		...text("detail", entry.detail),
		...entry.links.map((link) => `  ${link.kind}: ${link.target}`),
		...entry.assets.map((asset) => `  ${assetLine(asset)}`),
	].join("\n");
}

export function leftovers(undeleted: AssetDeletionFailure[]): string {
	const files = undeleted.map((left) => `${left.file ?? left.path ?? "a file"}: ${left.reason}`);
	return `Chronicler could not delete these files, so delete them by hand:\n${files.join("\n")}`;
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

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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
