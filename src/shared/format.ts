/** How the extension's answers and the command line describe what is stored. */
import type { AssetDeletionFailure } from "../core/assets.ts";
import type { FoundEntry } from "../core/search.ts";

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

/** Everything about an entry: an update replaces fields, so the old ones have to be seen. */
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

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
