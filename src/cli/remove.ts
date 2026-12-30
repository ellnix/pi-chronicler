import type { DatabaseSync } from "node:sqlite";
import {
	findOrphanedFiles,
	getAsset,
	removeOrphanedFiles,
	retryPendingDeletions,
	writeWithAssets,
	type AssetActions,
	type AssetDeletionFailure,
} from "../core/assets.ts";
import { searchEntries } from "../core/search.ts";
import { assetLine, entryBlock, leftovers } from "../shared/format.ts";
import { number, print, type Call, type Command } from "./command.ts";
import { confirmed, requireTerminal } from "./confirm.ts";
import { printable } from "./output.ts";

/**
 * Shows what `describe` says will go, and deletes it on a yes if that is still
 * true. The lock is not held while waiting for the answer.
 */
async function remove(call: Call, describe: (db: DatabaseSync) => string, act: (actions: AssetActions) => void): Promise<number> {
	const chronicle = await call.open();
	const shown = chronicle.read(describe);
	print(call.io, `This will be deleted for good:\n${shown}`);
	if (!(await confirmed(call.io, "Delete?"))) {
		print(call.io, "Nothing was deleted.");
		return 1;
	}
	const { undeleted } = writeWithAssets(chronicle, (db, actions) => {
		if (describe(db) !== shown) throw new Error("It changed while you were deciding, so nothing was deleted. Run the command again.");
		act(actions);
	});
	print(call.io, "Deleted. The original files and any backup are untouched.");
	return warn(call, undeleted);
}

/** The exit code: 1 if files are left that should be gone. */
function warn(call: Call, undeleted: AssetDeletionFailure[]): number {
	if (undeleted.length === 0) return 0;
	call.io.error.write(`${leftovers(printable(undeleted))}\n`);
	return 1;
}

function entry(db: DatabaseSync, id: number) {
	const found = searchEntries(db, { entryId: id }).entries[0];
	if (!found) throw new Error(`There is no entry with id ${id}; nothing was deleted.`);
	return printable(found);
}

const deleteEntry: Command = {
	name: "delete entry",
	usage: "<id>",
	summary: "Delete an entry with its links and assets, after asking.",
	options: {},
	async run(call) {
		requireTerminal(call.io);
		const id = number(call.args[0]!, "The entry id");
		return remove(
			call,
			(db) => entryBlock(entry(db, id)),
			(actions) => actions.removeEntry(id),
		);
	},
};

const deleteAsset: Command = {
	name: "delete asset",
	usage: "<id>",
	summary: "Delete one asset and its file, after asking.",
	options: {},
	async run(call) {
		requireTerminal(call.io);
		const id = number(call.args[0]!, "The asset id");
		return remove(
			call,
			(db) => {
				const asset = printable(getAsset(db, id));
				return `${assetLine(asset)}\nfrom entry ${asset.entryId} "${entry(db, asset.entryId).headline}"`;
			},
			(actions) => actions.removeAsset(id),
		);
	},
};

const clean: Command = {
	name: "clean",
	usage: "",
	summary: "Delete files in assets/ that nothing refers to, after asking.",
	options: {},
	async run(call) {
		requireTerminal(call.io);
		const chronicle = await call.open();
		const code = warn(call, retryPendingDeletions(chronicle));
		// A write, so that a file another session is attaching is not listed.
		const orphans = chronicle.write(findOrphanedFiles);
		if (orphans.length === 0) {
			print(call.io, "Nothing to clean: no file in assets/ is unaccounted for.");
			return code;
		}
		print(call.io, "Nothing refers to these files:");
		for (const { file, bytes } of printable(orphans)) print(call.io, `${file}  (${bytes} bytes)`);
		if (!(await confirmed(call.io, `Delete ${orphans.length === 1 ? "this file" : `these ${orphans.length} files`}?`))) {
			print(call.io, "Nothing was deleted.");
			return 1;
		}
		const { removed, kept, undeleted } = removeOrphanedFiles(chronicle, orphans.map((orphan) => orphan.path));
		print(call.io, `Deleted ${removed.length} file${removed.length === 1 ? "" : "s"}.`);
		for (const stored of printable(kept)) print(call.io, `Left alone, as it is no longer an unused file: ${stored}`);
		return warn(call, undeleted) || code;
	},
};

export const removeCommands = [deleteEntry, deleteAsset, clean];
