import type { DatabaseSync } from "node:sqlite";
import { searchEntries } from "../core/search.ts";
import { mergeableThreads, mergeThreads, type Thread } from "../core/threads.ts";
import { number, print, type Command } from "./command.ts";
import { confirmed, requireTerminal } from "./confirm.ts";
import { printable } from "./output.ts";
import { entryLine } from "./read.ts";

function preview(db: DatabaseSync, fromId: number, intoId: number): string {
	const { from, into } = printable(mergeableThreads(db, fromId, intoId));
	const { entries } = searchEntries(db, { threadId: fromId, limit: Number.MAX_SAFE_INTEGER });
	const tags = [...new Set([...into.tags, ...from.tags])].sort();
	return [
		`Thread ${from.id} will be removed, its title and summary with it:`,
		...describe(from),
		`Thread ${into.id} stays, tagged ${tags.join(", ") || "with nothing"}:`,
		...describe(into),
		`Entries that will move: ${entries.length}`,
		...printable(entries).map((entry) => `  ${entryLine(entry)}`),
	].join("\n");
}

function describe({ title, summary, tags }: Thread): string[] {
	return [`  ${title}`, ...(summary ? [`  ${summary}`] : []), ...(tags.length > 0 ? [`  tags: ${tags.join(", ")}`] : [])];
}

const merge: Command = {
	name: "thread merge",
	usage: "<from> <into>",
	summary: "Move the entries of one thread to another and remove the emptied one, after asking.",
	options: {},
	async run(call) {
		requireTerminal(call.io);
		const from = number(call.args[0]!, "The thread id");
		const into = number(call.args[1]!, "The thread id");
		const chronicle = await call.open();
		const shown = chronicle.read((db) => preview(db, from, into));
		print(call.io, shown);
		if (!(await confirmed(call.io, "Merge?"))) {
			print(call.io, "Nothing was changed.");
			return 1;
		}
		chronicle.write((db) => {
			if (preview(db, from, into) !== shown) {
				throw new Error("A thread changed while you were deciding, so nothing was merged. Run the command again.");
			}
			mergeThreads(db, from, into);
		});
		print(call.io, "Merged.");
	},
};

export const mergeCommands = [merge];
