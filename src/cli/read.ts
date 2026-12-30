import { searchEntries, searchProjects, searchThreads, type FoundEntry } from "../core/search.ts";
import { localDay } from "../core/time.ts";
import { days, entryBlock } from "../shared/format.ts";
import { number, optionalNumber, print, text, type Command, type Option } from "./command.ts";
import { json, printable } from "./output.ts";

// More than the core's default: a person can scroll.
const DEFAULT_LIMIT = 50;

const jsonOption: Option = { type: "boolean", help: "Print JSON." };
const limitOption: Option = { type: "string", value: "n", help: `Show at most n (default ${DEFAULT_LIMIT}).` };

const entries: Command = {
	name: "entries",
	usage: "[words...]",
	summary: "List entries, today's by default. Every word must occur.",
	options: {
		day: { type: "string", value: "day", help: "Work on this day, YYYY-MM-DD." },
		from: { type: "string", value: "day", help: "Work on or after this day." },
		to: { type: "string", value: "day", help: "Work on or before this day." },
		all: { type: "boolean", help: "Work on any day." },
		project: { type: "string", value: "id", help: "In this project." },
		thread: { type: "string", value: "id", help: "In this thread." },
		limit: limitOption,
		json: jsonOption,
	},
	async run(call) {
		const day = text(call, "day");
		let from = text(call, "from");
		let to = text(call, "to");
		const ranged = from !== undefined || to !== undefined;
		if ([day !== undefined, ranged, call.options.all === true].filter(Boolean).length > 1) {
			throw new Error("Give only one of --day, --from and --to, or --all.");
		}
		const today = !ranged && !call.options.all && day === undefined;
		if (!ranged && !call.options.all) from = to = day ?? localDay(new Date());
		const search = {
			query: call.args.join(" "),
			from,
			to,
			projectId: optionalNumber(call, "project"),
			threadId: optionalNumber(call, "thread"),
			limit: optionalNumber(call, "limit") ?? DEFAULT_LIMIT,
		};
		const found = (await call.open()).read((db) => searchEntries(db, search));
		if (call.options.json) return print(call.io, json(found));
		if (found.total === 0) return print(call.io, today ? "No entries today. --all searches every day." : "No entries found.");
		for (const entry of printable(found.entries)) print(call.io, entryLine(entry));
		const more = found.total - found.entries.length;
		if (more > 0) print(call.io, `${more} more; raise --limit to see them.`);
	},
};

export function entryLine(entry: FoundEntry): string {
	const where = [entry.project, entry.thread].filter(Boolean).join(" / ");
	const marks = [entry.status === "done" ? "" : entry.status, entry.private ? "private" : ""].filter(Boolean);
	const tail = [where && `(${where})`, ...marks.map((mark) => `[${mark}]`)].filter(Boolean);
	return [entry.id, days(entry), entry.headline, ...tail].join("  ");
}

const threads: Command = {
	name: "threads",
	usage: "[words...]",
	summary: "List threads, best match or latest activity first.",
	options: { project: { type: "string", value: "id", help: "In this project." }, limit: limitOption, json: jsonOption },
	async run(call) {
		const search = {
			query: call.args.join(" "),
			projectId: optionalNumber(call, "project"),
			limit: optionalNumber(call, "limit") ?? DEFAULT_LIMIT,
		};
		const found = (await call.open()).read((db) => searchThreads(db, search));
		if (call.options.json) return print(call.io, json(found));
		if (found.length === 0) return print(call.io, "No threads found.");
		for (const thread of printable(found)) {
			const marks = [thread.status === "archived" ? "[archived]" : "", thread.private ? "[private]" : ""].filter(Boolean);
			print(call.io, [thread.id, thread.title, `(${thread.project})`, activity(thread.lastActivity), ...marks].join("  "));
			if (thread.summary) print(call.io, `    ${thread.summary}`);
			if (thread.tags.length > 0) print(call.io, `    tags: ${thread.tags.join(", ")}`);
		}
	},
};

const projects: Command = {
	name: "projects",
	usage: "[words...]",
	summary: "List projects, best match or latest activity first.",
	options: { limit: limitOption, json: jsonOption },
	async run(call) {
		const search = { query: call.args.join(" "), limit: optionalNumber(call, "limit") ?? DEFAULT_LIMIT };
		const found = (await call.open()).read((db) => searchProjects(db, search));
		if (call.options.json) return print(call.io, json(found));
		if (found.length === 0) return print(call.io, "No projects found.");
		for (const project of printable(found)) {
			const marks = project.private ? ["[private]"] : [];
			print(call.io, [project.id, project.name, activity(project.lastActivity), ...marks].join("  "));
			if (project.description) print(call.io, `    ${project.description}`);
			for (const alias of project.aliases) print(call.io, `    ${alias.kind}: ${alias.value}`);
		}
	},
};

function activity(day: string | null): string {
	return day ? `last activity ${day}` : "no entries";
}

const show: Command = {
	name: "show",
	usage: "<entry>",
	summary: "Show one entry in full, with its links and asset files.",
	options: { json: jsonOption },
	async run(call) {
		const id = number(call.args[0]!, "The entry id");
		const entry = (await call.open()).read((db) => searchEntries(db, { entryId: id })).entries[0];
		if (!entry) throw new Error(`There is no entry with id ${id}.`);
		print(call.io, call.options.json ? json(entry) : entryBlock(printable(entry)));
	},
};

export const readCommands = [entries, threads, projects, show];
