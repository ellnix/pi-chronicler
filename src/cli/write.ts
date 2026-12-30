import * as path from "node:path";
import { writeWithAssets } from "../core/assets.ts";
import { createEntry, type EntryStatus, type LinkKind } from "../core/entries.ts";
import { addAlias, removeAlias, updateProject, type AliasKind, type ProjectAlias } from "../core/projects.ts";
import { projectSummary, searchEntries, threadProject } from "../core/search.ts";
import { updateThread, type ThreadStatus } from "../core/threads.ts";
import { entryBlock, errorMessage } from "../shared/format.ts";
import { exposureWarning } from "../shared/privacy.ts";
import { list, number, optionalNumber, pair, print, text, warn, type Command } from "./command.ts";
import { json, printable } from "./output.ts";

const add: Command = {
	name: "add",
	usage: "<headline>",
	summary: "Log an entry as your own.",
	options: {
		why: { type: "string", value: "text", help: "Why it mattered." },
		detail: { type: "string", value: "text", help: "The longer story." },
		status: { type: "string", value: "status", help: "done (default), in_progress, abandoned or reverted." },
		day: { type: "string", value: "day", help: "The day worked, YYYY-MM-DD[THH:MM] (default now)." },
		thread: { type: "string", value: "id", help: "In this thread, and so in its project." },
		project: { type: "string", value: "id", help: "In this project." },
		private: { type: "boolean", help: "Ask before sharing." },
		file: { type: "string", multiple: true, value: "path", help: "Copy a file into the log. Repeatable." },
		link: { type: "string", multiple: true, value: "kind:target", help: "commit, pr, url or file. Repeatable." },
		json: { type: "boolean", help: "Print JSON." },
	},
	async run(call) {
		const input = {
			headline: call.args[0]!,
			why: text(call, "why"),
			detail: text(call, "detail"),
			status: text(call, "status") as EntryStatus | undefined,
			workedAt: text(call, "day"),
			threadId: optionalNumber(call, "thread"),
			projectId: optionalNumber(call, "project"),
			private: call.options.private === true,
			source: "user" as const,
			links: list(call, "link").map((given) => {
				const { kind, value } = pair(given, "link");
				return { kind: kind as LinkKind, target: value };
			}),
		};
		const { result: entry, undeleted } = writeWithAssets(await call.open(), (db, actions) => {
			const { id } = createEntry(db, input);
			for (const file of list(call, "file")) {
				try {
					actions.attach({ entryId: id, file: path.resolve(call.io.cwd, file) });
				} catch (error) {
					throw new Error(`${errorMessage(error)} The entry was not added either.`, { cause: error });
				}
			}
			return searchEntries(db, { entryId: id }).entries[0]!;
		});
		print(call.io, call.options.json ? json(entry) : `Added:\n${entryBlock(printable(entry))}`);
		warn(call.io, undeleted); // The entry is added all the same.
	},
};

function threadStatus(name: string, status: ThreadStatus, summary: string): Command {
	return {
		name,
		usage: "<id>",
		summary,
		options: {},
		async run(call) {
			const id = number(call.args[0]!, "The thread id");
			const thread = (await call.open()).write((db) => updateThread(db, id, { status }));
			print(call.io, `Thread ${thread.id} "${printable(thread.title)}" is now ${thread.status}.`);
		},
	};
}

// Does not ask, as it can be moved back.
const moveThread: Command = {
	name: "thread move",
	usage: "<id> <project>",
	summary: "Move a thread and its entries to another project.",
	options: {},
	async run(call) {
		const id = number(call.args[0]!, "The thread id");
		const projectId = number(call.args[1]!, "The project id");
		const lines = (await call.open()).write((db) => {
			const from = threadProject(db, id);
			const thread = updateThread(db, id, { projectId });
			const { total } = searchEntries(db, { threadId: id, limit: 1 });
			const to = printable(projectSummary(db, projectId).name);
			const warning = exposureWarning(db, from!, projectId);
			return [
				`Thread ${id} "${printable(thread.title)}" moved from project ${from} to project ${projectId} "${to}", with ${total} ${total === 1 ? "entry" : "entries"}.`,
				...(warning ? [warning] : []),
			];
		});
		print(call.io, lines.join("\n"));
	},
};

const editProject: Command = {
	name: "project edit",
	usage: "<id>",
	summary: "Change a project and its aliases.",
	options: {
		name: { type: "string", value: "name", help: "Rename it." },
		description: { type: "string", value: "text", help: "Its new one-line description." },
		private: { type: "boolean", help: "Make everything in it private; --no-private undoes that." },
		"add-alias": { type: "string", multiple: true, value: "kind:value", help: "remote, path or name. Repeatable." },
		"remove-alias": { type: "string", multiple: true, value: "kind:value", help: "Repeatable; done before adding." },
	},
	async run(call) {
		const id = number(call.args[0]!, "The project id");
		if (Object.keys(call.options).length === 0) throw new Error("Nothing to change: give at least one option.");
		const aliases = (option: string) =>
			list(call, option).map((given): ProjectAlias => {
				const { kind, value } = pair(given, option);
				return { kind: kind as AliasKind, value };
			});
		const added = aliases("add-alias");
		const removed = aliases("remove-alias");
		const changes = {
			name: text(call, "name"),
			description: text(call, "description"),
			private: call.options.private as boolean | undefined,
		};
		const lines = (await call.open()).write((db) => {
			const gone = removed.map((alias) => removeAlias(db, id, alias));
			const project = updateProject(db, id, changes);
			const made = added.map((alias) => addAlias(db, id, alias));
			const { name, description, private: hidden } = printable(project);
			return [
				`Project ${id} "${name}"${hidden ? " (private)" : ""}`,
				...(description ? [`    ${description}`] : []),
				...printable(gone).map((alias) => `    removed ${alias.kind}: ${alias.value}`),
				...printable(made).map((alias) => `    added ${alias.kind}: ${alias.value}`),
			];
		});
		print(call.io, lines.join("\n"));
	},
};

export const writeCommands = [
	add,
	threadStatus("thread archive", "archived", "Archive a thread: no entry can be added to it or changed."),
	threadStatus("thread reopen", "open", "Reopen an archived thread."),
	moveThread,
	editProject,
];
