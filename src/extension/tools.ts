import * as os from "node:os";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { writeWithAssets, type AssetActions, type WriteResult } from "../core/assets.ts";
import type { Chronicle } from "../core/chronicle.ts";
import { createEntry, updateEntry, type EntryChanges } from "../core/entries.ts";
import { addAlias, createProject } from "../core/projects.ts";
import {
	openThreadTitled,
	projectSummary,
	searchEntries,
	searchProjects,
	searchThreads,
	threadProject,
	type FoundEntry,
} from "../core/search.ts";
import { createThread, updateThread } from "../core/threads.ts";
import { localDay } from "../core/time.ts";
import { assetLine, days, entryBlock, errorMessage, leftovers, place } from "../shared/format.ts";
import { inToolTerms, notify, today, weekday } from "./format.ts";

const object = <T extends Record<string, TSchema>>(properties: T, description?: string) =>
	Type.Object(properties, { additionalProperties: false, ...(description && { description }) });
const text = (description?: string) => Type.String(description ? { description } : {});
const id = (description: string) => Type.Integer({ description });
const flag = (description: string) => Type.Boolean({ description });
// Wrapped for the types: outside pi, StringEnum's are not ones TypeBox can read.
const oneOf = <T extends string>(values: readonly T[], description?: string) =>
	Type.Unsafe<T>(StringEnum(values, description ? { description } : {}));
const { Optional, Array: List } = Type;

const searchSchema = object({
	find: oneOf(["entries", "threads", "projects"], "What to find."),
	query: Optional(text("Words to look for. Entries must contain every word in headline, why or detail; threads and projects may match any.")),
	thread: Optional(id("Entries only: in this thread.")),
	project: Optional(id("Entries or threads only: in this project.")),
	from: Optional(text("Entries only: work that overlapped from..to, YYYY-MM-DD, inclusive. For one day, give it as both.")),
	to: Optional(text("See from.")),
	limit: Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Default 10." })),
});

const newThread = object(
	{ title: text(), summary: Optional(text("One line.")), tags: Optional(List(text())) },
	"A new thread.",
);
const newProject = object(
	{
		name: text(),
		description: Optional(text()),
		private: Optional(flag("Everything in it is private.")),
		aliases: Optional(
			List(object({ kind: oneOf(["remote", "path", "name"]), value: text() }), {
				description: "So later sessions recognise it: give its repository's git remote URL if it has one, else its folder (absolute or ~).",
			}),
		),
	},
	"A new project.",
);

const logSchema = object({
	entry: Optional(id("The entry to update. Leave out to add a new one.")),
	headline: Optional(text("One line: what was done. Required when adding.")),
	why: Optional(text("Why it mattered.")),
	detail: Optional(text("The longer story.")),
	status: Optional(oneOf(["done", "in_progress", "abandoned", "reverted"], "done if left out when adding.")),
	private: Optional(flag("Ask the user before showing it to others.")),
	thread: Optional(
		Type.Union([Type.Integer(), oneOf(["none"]), newThread], {
			description:
				'Required when adding: a thread id (a number, not a title), "none" for one-off work, or an object (not a JSON string) for a new thread.',
		}),
	),
	project: Optional(
		Type.Union([Type.Integer(), oneOf(["none"]), newProject], {
			description:
				'Required without a thread or with a new one; an existing thread has its own. A project id (a number, not a name), "none", or an object (not a JSON string) for a new project.',
		}),
	),
	day: Optional(text("The last day worked, YYYY-MM-DD. Leave out for work done today. Count from today's date; do not guess it.")),
	started: Optional(text("The day the work began, if it spanned days. Only when adding or with change=correct_dates.")),
	change: Optional(
		oneOf(
			["more_work", "edit", "correct_dates"],
			"Required when updating. more_work: more was done, including finishing it (dates move to today, or to day). " +
				"edit: only the record changes (dates stay). correct_dates: the recorded dates are wrong (give day, started or both).",
		),
	),
	assets: Optional(
		List(object({ file: text(), caption: Optional(text()), role: Optional(oneOf(["before", "after"])) }), {
			description: "Files to copy into the log, such as screenshots. Paths may be relative to the working directory or start with ~.",
		}),
	),
	links: Optional(
		List(object({ kind: oneOf(["commit", "pr", "url", "file"]), target: text() }), { description: "References to the work." }),
	),
});

const threadSchema = object({
	thread: id("The thread to change."),
	status: Optional(oneOf(["open", "archived"], "archived archives it; open reopens it.")),
	title: Optional(text("Its new title.")),
	summary: Optional(text("Its new one-line summary.")),
	tags: Optional(List(text(), { description: "Its whole new set of tags; [] clears them." })),
	project: Optional(id("Move the thread and its entries to this project.")),
});

const deleteSchema = object({
	what: oneOf(["entry", "asset"], "Delete the whole entry, or just one of its assets."),
	entry: id("The entry. Always required."),
	asset: Optional(id("The asset to delete. Required with what=asset, refused with what=entry.")),
});

const MAX_ANSWER_BYTES = 45_000;

type LogParams = Static<typeof logSchema>;

export function registerTools(pi: ExtensionAPI, open: () => Promise<Chronicle>): void {
	// Calls of one message may run in parallel. That is safe: once the chronicle
	// is open, each does its work in one synchronous transaction.
	function register<T extends TSchema>(
		name: string,
		label: string,
		description: string,
		parameters: T,
		run: (chronicle: Chronicle, params: Static<T>, ctx: ExtensionContext) => string,
	): void {
		pi.registerTool({
			name,
			label,
			description,
			parameters,
			async execute(_callId, params, _signal, _onUpdate, ctx) {
				try {
					const answer = run(await open(), params as Static<T>, ctx);
					return { content: [{ type: "text", text: answer }], details: undefined };
				} catch (error) {
					throw new Error(inToolTerms(errorMessage(error)), { cause: error });
				}
			},
		});
	}

	register(
		"chronicle_search",
		"Search chronicle",
		"Find logged work: entries, threads or projects, newest or best first, with the ids needed to act on them.",
		searchSchema,
		search,
	);
	register(
		"chronicle_log",
		"Log work",
		"Log work as an entry, or update one. One entry is one goal: update it rather than add another. " +
			"On update, a field given replaces the old value, but links and assets are added. One call does everything or nothing.",
		logSchema,
		log,
	);
	register("chronicle_thread", "Change thread", "Archive, reopen, rename, retag or move a thread.", threadSchema, changeThread);
	register(
		"chronicle_delete",
		"Delete from chronicle",
		"Delete for good an entry, or one of its assets, if this same session logged the entry. " +
			"Work that was undone is not deleted: mark it reverted with chronicle_log.",
		deleteSchema,
		remove,
	);
}

function search(chronicle: Chronicle, params: Static<typeof searchSchema>): string {
	const { find, query, thread, project, from, to, limit = 10 } = params;
	const refused = { entries: [], threads: ["thread", "from", "to"], projects: ["thread", "project", "from", "to"] }[find];
	const given = refused.filter((name) => params[name as keyof typeof params] !== undefined);
	if (given.length > 0) throw new Error(`find=${find} cannot be narrowed by ${given.join(", ")}. Leave ${given.length > 1 ? "them" : "it"} out.`);

	const lines = chronicle.read((db): string[] => {
		if (find === "entries") {
			const { entries, total } = searchEntries(db, { query, threadId: thread, projectId: project, from, to, limit });
			return [
				`${entries.length} entries${total > entries.length ? ` (${total - entries.length} more exist)` : ""}.`,
				...fit(entries),
			];
		}
		const active = (day: string | null) => (day ? `last activity ${day}` : "no entries");
		const secret = (isPrivate: boolean) => (isPrivate ? " | private" : "");
		const rows =
			find === "threads"
				? searchThreads(db, { query, projectId: project, limit: limit + 1 }).map(
						(t) =>
							`- ${t.id} | ${t.title} | project ${t.projectId} ${t.project} | ${t.status}${secret(t.private)} | ${active(t.lastActivity)}` +
							`${t.tags.length > 0 ? ` | tags ${t.tags.join(", ")}` : ""}${t.summary ? `\n  ${t.summary}` : ""}`,
					)
				: searchProjects(db, { query, limit: limit + 1 }).map(
						(p) =>
							`- ${p.id} | ${p.name}${secret(p.private)} | ${active(p.lastActivity)}` +
							`${p.description ? `\n  ${p.description}` : ""}` +
							`${p.aliases.length > 0 ? `\n  aliases: ${p.aliases.map((a) => `${a.kind} ${a.value}`).join(", ")}` : ""}`,
					);
		const shown = rows.slice(0, limit);
		return [`${shown.length} ${find}${rows.length > limit ? " (more exist)" : ""}.`, ...shown];
	});
	return [...lines, `Today is ${today()}.`].join("\n");
}

/**
 * pi wants a tool's answer under 50 KB. Entries are left out whole, and by
 * name, as an agent that saw half a detail might replace it with that half.
 */
function fit(entries: FoundEntry[]): string[] {
	const shown: string[] = [];
	const omitted: number[] = [];
	let size = 0;
	for (const entry of entries) {
		const block = entryBlock(entry);
		const grown = size + Buffer.byteLength(block);
		if (shown.length === 0 || grown <= MAX_ANSWER_BYTES) {
			shown.push(block);
			size = grown;
		} else omitted.push(entry.id);
	}
	if (omitted.length > 0) shown.push(`Too long to show: entries ${omitted.join(", ")}. Narrow the search to see them.`);
	return shown;
}

function log(chronicle: Chronicle, params: LogParams, ctx: ExtensionContext): string {
	const adding = params.entry === undefined;
	checkLog(params);
	const { result, undeleted } = writeWithAssets(chronicle, (db, actions) => {
		const created: string[] = [];
		let projectId = typeof params.project === "number" ? params.project : params.project === "none" ? null : undefined;
		if (typeof params.project === "object") {
			const { aliases = [], ...input } = params.project;
			const project = createProject(db, input);
			projectId = project.id;
			const stored = aliases.map((alias) => addAlias(db, project.id, alias));
			const list = stored.map((alias) => `${alias.kind} ${alias.value}`).join(", ");
			created.push(`project ${project.id} "${project.name}" (${list ? `aliases: ${list}` : "no aliases"})`);
		}
		let threadId = typeof params.thread === "number" ? params.thread : params.thread === "none" ? null : undefined;
		if (typeof params.thread === "object") {
			// Two calls of one message would otherwise each make it, and no tool merges threads.
			const same = openThreadTitled(db, projectId as number, params.thread.title);
			if (same) {
				const active = same.lastActivity ? `last activity ${same.lastActivity}` : "no entries";
				throw new Error(
					`The project already has an open thread with that title: thread ${same.id} (${active}). ` +
						`If this is the same effort, give thread: ${same.id}. If it is a new one, archive thread ${same.id} or pick another title. ` +
						`Nothing was written.`,
				);
			}
			const thread = createThread(db, { ...params.thread, projectId: projectId as number });
			threadId = thread.id;
			created.push(`thread ${thread.id} "${thread.title}"`);
		}

		const { headline, why, detail, status, links } = params;
		const fields = { headline, why, detail, status, private: params.private, links, threadId, projectId };
		let entryId: number;
		let before: FoundEntry | undefined;
		let notMoved = false;
		if (params.entry === undefined) {
			const sessionId = ctx.sessionManager.getSessionId();
			const input = { ...fields, headline: headline as string, workedAt: params.day, startedOn: params.started, sessionId };
			entryId = createEntry(db, input).id;
		} else {
			entryId = params.entry;
			before = searchEntries(db, { entryId }).entries[0];
			const changes: EntryChanges = { ...fields, attaching: (params.assets?.length ?? 0) > 0 };
			if (params.change === "more_work") changes.workedAt = params.day ?? localDay(new Date());
			if (params.change === "correct_dates") changes.correctDates = { workedAt: params.day, startedOn: params.started };
			notMoved = updateEntry(db, entryId, changes).notice !== undefined;
		}
		const added = attach(actions, entryId, params, ctx.cwd);
		const entry = searchEntries(db, { entryId }).entries[0] as FoundEntry;
		return { entry, before, notMoved, added, created };
	});

	const { entry, before, notMoved, added, created } = result;
	const files = entry.assets.filter((asset) => added.includes(asset.id));
	let dates = `${days(entry, weekday)}.`;
	if (before) {
		if (notMoved) {
			dates = `Dates NOT moved, still ${days(entry, weekday)}: that is not later work. If the work was done today, repeat with change=more_work and no day. If the recorded date is wrong, use change=correct_dates.`;
		} else if (days(before) !== days(entry)) dates = `Dates moved: now ${days(entry, weekday)}, was ${days(before, weekday)}.`;
		else dates = `Dates still ${days(entry, weekday)}.`;
	}
	const count = files.length > 0 ? `, ${files.length} file${files.length > 1 ? "s" : ""}` : "";
	const made = created.length > 0 ? `; created ${created.join(" and ")}` : "";
	const where = [entry.project && `project ${entry.project}`, entry.thread && `thread ${entry.thread}`].filter(Boolean).join(", ");
	notify(ctx, `${adding ? "Logged" : "Updated"} "${entry.headline}"${where ? ` in ${where}` : ""}${count}${made}`, "info");
	return [
		`${adding ? "Logged" : "Updated"} entry ${entry.id} "${entry.headline}": ${entry.status}${entry.private ? ", private" : ""}. ${dates}`,
		`${place(entry)}.`,
		...(created.length > 0 ? [`Created ${created.join(" and ")}.`] : []),
		...files.map(assetLine),
		...(before ? replaced(before, entry) : []),
		...warn(undeleted, ctx),
		`Today is ${today()}.`,
	].join("\n");
}

/** Nothing keeps the old text, so this answer is the last chance to put it back. */
function replaced(before: FoundEntry, after: FoundEntry): string[] {
	let size = 0;
	return (["headline", "why", "detail"] as const).flatMap((name) => {
		const old = before[name];
		if (!old || old === after[name]) return [];
		size += Buffer.byteLength(old);
		if (size <= MAX_ANSWER_BYTES) return [`Replaced ${name}, which was: ${old}`];
		size -= Buffer.byteLength(old);
		return [`Replaced ${name}; the old text is too long to show here, and is gone.`];
	});
}

/** What the core cannot check, because only the tool has these parameters. */
function checkLog({ entry, headline, thread, project, day, started, change }: LogParams): void {
	const refuse = (message: string) => {
		throw new Error(`${message} Nothing was written.`);
	};
	if (entry === undefined) {
		if (change !== undefined) refuse("change is only for updating: give entry too, or leave change out.");
		if (headline === undefined) refuse("headline is required when adding.");
		if (thread === undefined) refuse('thread is required when adding: a thread id, "none", or a new thread.');
		if (typeof thread !== "number" && project === undefined) {
			refuse('project is required without a thread: a project id, "none", or a new project.');
		}
	} else {
		if (change === undefined) refuse("change is required when updating: more_work, edit or correct_dates.");
		if (change === "edit" && day !== undefined) refuse("change=edit keeps the dates: leave day out, or use more_work or correct_dates.");
		if (change !== "correct_dates" && started !== undefined) refuse("started goes only with change=correct_dates when updating.");
		if (change === "correct_dates" && day === undefined && started === undefined) refuse("change=correct_dates needs day, started or both.");
	}
	if (typeof thread === "object") {
		if (project === undefined) refuse("a new thread needs project: a project id or a new project.");
		if (project === "none") refuse('a thread must belong to a project, not "none".');
	}
	if (typeof thread === "number" && typeof project === "object") refuse("an existing thread has its project already: leave project out.");
}

/** The ids of the assets added. A file that fails takes the whole call with it. */
function attach(actions: AssetActions, entryId: number, { assets = [] }: LogParams, cwd: string): number[] {
	return assets.map((asset) => {
		const given = asset.file.replace(/^@/, "");
		const file = path.resolve(cwd, given === "~" || given.startsWith("~/") ? os.homedir() + given.slice(1) : given);
		try {
			return actions.attach({ ...asset, entryId, file }).id;
		} catch (error) {
			const message = `${errorMessage(error)} Nothing at all was written by this call; fix that file and repeat the whole call.`;
			throw new Error(message, { cause: error });
		}
	});
}

function changeThread(chronicle: Chronicle, { thread, project, ...changes }: Static<typeof threadSchema>): string {
	return chronicle.write((db) => {
		const from = threadProject(db, thread);
		const after = updateThread(db, thread, { ...changes, projectId: project });
		const to = projectSummary(db, after.projectId);
		const where = `project ${after.projectId} ${to.name}`;
		const moved = from !== after.projectId;
		const { total } = searchEntries(db, { threadId: thread, limit: 1 });
		const exposed = moved && !to.private && projectSummary(db, from as number).private;
		const warning = exposed ? " It left a private project: its entries are no longer private unless marked so themselves." : "";
		const tags = after.tags.length > 0 ? `, tags ${after.tags.join(", ")}` : "";
		return (
			`Thread ${after.id} "${after.title}" is ${after.status}${tags}. ` +
			(moved ? `It moved to ${where}, with ${total} entries.` : `It is in ${where}.`) +
			warning
		);
	});
}

function remove(chronicle: Chronicle, { what, entry, asset }: Static<typeof deleteSchema>, ctx: ExtensionContext): string {
	if (what === "asset" && asset === undefined) throw new Error("what=asset needs asset, the id of the asset. Nothing was deleted.");
	if (what === "entry" && asset !== undefined) {
		throw new Error("what=entry deletes the whole entry, so it takes no asset. To delete one asset use what=asset. Nothing was deleted.");
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const { result, undeleted } = writeWithAssets(chronicle, (db, actions) => {
		const found = searchEntries(db, { entryId: entry }).entries[0];
		if (!found) throw new Error(`There is no entry with id ${entry}; nothing was deleted.`);
		if (found.sessionId !== sessionId) {
			throw new Error(
				`Entry ${entry} was logged by another session, so nothing was deleted. ` +
					`If that work was undone, mark the entry reverted. Otherwise leave it: only the user may delete it, with the chronicler CLI, ` +
					`so do not delete it any other way.`,
			);
		}
		const about = `entry ${entry} "${found.headline}"`;
		if (asset === undefined) {
			actions.removeEntry(entry);
			const count = found.assets.length;
			return `Deleted ${about}${count > 0 ? ` and its ${count} asset${count > 1 ? "s" : ""}` : ""}.`;
		}
		const gone = found.assets.find((candidate) => candidate.id === asset);
		if (!gone) throw new Error(`Entry ${entry} has no asset with id ${asset}; nothing was deleted.`);
		actions.removeAsset(asset);
		return `Deleted ${assetLine(gone)} from ${about}.`;
	});
	return [result, "The original files and any backup are untouched.", ...warn(undeleted, ctx)].join("\n");
}

/** Files left behind are shown to the user as well: one may be the very file that had to go. */
function warn(undeleted: WriteResult<unknown>["undeleted"], ctx: ExtensionContext): string[] {
	if (undeleted.length === 0) return [];
	const message = leftovers(undeleted);
	notify(ctx, message, "warning");
	return [message];
}
