import * as path from "node:path";
import { writeWithAssets } from "../core/assets.ts";
import { createEntry, type EntryStatus, type LinkKind } from "../core/entries.ts";
import { searchEntries } from "../core/search.ts";
import { entryBlock, errorMessage } from "../shared/format.ts";
import { list, optionalNumber, pair, print, text, type Command } from "./command.ts";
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
		const { result: entry } = writeWithAssets(await call.open(), (db, actions) => {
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
	},
};

export const writeCommands = [add];
