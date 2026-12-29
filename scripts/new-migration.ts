/** npm run migration:new add_thread_colour */

import * as fs from "node:fs";
import * as path from "node:path";
import { migrationsDir } from "../src/core/paths.ts";

const name = process.argv[2] ?? "";
if (!/^[a-z0-9]+(_[a-z0-9]+)*$/.test(name)) {
	console.error("Usage: npm run migration:new <name_in_snake_case>");
	process.exit(1);
}
const stamp = new Date().toISOString().slice(0, 19).replace(/[-T]/g, "_").replaceAll(":", "");
const file = path.join(migrationsDir, `${stamp}_${name}.js`);
fs.writeFileSync(
	file,
	`/**
 * Runs in a transaction, so no BEGIN or COMMIT, and nothing async. Once
 * released, never edit it, and do not import from src/: that code will change.
 * Update SCHEMA.md if this changes what readers see.
 *
 * Changing a constraint means rebuilding the table: create the new one, copy
 * the rows, drop the old one, rename. Drop views that use it first and create
 * them again after, along with its indexes and triggers, which go with it.
 * Its AUTOINCREMENT counter goes too: carry over its row in sqlite_sequence.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function up(db) {
}
`,
	{ flag: "wx" },
);
console.log(path.relative(process.cwd(), file));
