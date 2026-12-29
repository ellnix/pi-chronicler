/**
 * Laravel-style migrations: every file whose name is not in the `migrations`
 * table is run, whether or not later ones already have been.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { refuseAsync, transaction } from "./sqlite.ts";
import { utcTimestamp } from "./time.ts";

export interface Migration {
	name: string;
	/** Synchronous, because it runs inside a transaction. */
	up: (db: DatabaseSync) => void;
}

const FILE_NAME = /^\d{4}_\d{2}_\d{2}_\d{6}_[a-z0-9_]+\.js$/;

export async function loadMigrations(dir: string): Promise<Migration[]> {
	const files = fs.readdirSync(dir).filter((file) => file.endsWith(".js")).sort();
	return Promise.all(
		files.map(async (file) => {
			if (!FILE_NAME.test(file)) throw new Error(`Badly named migration "${file}". Create them with npm run migration:new.`);
			const { up } = await import(pathToFileURL(path.join(dir, file)).href);
			if (typeof up !== "function") throw new Error(`Migration "${file}" does not export an "up" function.`);
			return { name: file.slice(0, -".js".length), up };
		}),
	);
}

function ranMigrations(db: DatabaseSync): Set<string> {
	const rows = db.prepare("SELECT name FROM migrations").all();
	return new Set(rows.map((row) => String(row.name)));
}

/** Migrations the database has had that this code does not know of. */
export function unknownMigrations(db: DatabaseSync, known: Migration[]): string[] {
	const names = new Set(known.map((migration) => migration.name));
	return [...ranMigrations(db)].filter((name) => !names.has(name)).sort();
}

export interface MigrateOptions {
	/**
	 * Called before the first change to a database that already has data, with
	 * the write lock held, so nothing can be written that the backup misses.
	 */
	backup?: (firstPending: string) => void;
}

/**
 * Runs what is missing and returns the names of what it ran. All of it happens
 * or none of it does, so a failed update leaves a database the previous
 * version still works with.
 *
 * Leaves a database alone that newer code has migrated: this code cannot tell
 * what fits it.
 */
export function migrate(db: DatabaseSync, migrations: Migration[], options: MigrateOptions = {}): string[] {
	db.exec("CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, ran_at TEXT NOT NULL) STRICT");
	if (pendingMigrations(db, migrations).length === 0) return [];

	// Rebuilding a table means dropping one that others refer to. This pragma
	// does nothing inside a transaction, so it is set around it, and each
	// migration's references are checked instead.
	db.exec("PRAGMA foreign_keys = OFF");
	try {
		return transaction(db, "BEGIN IMMEDIATE", () => {
			// Asked again, as another session may have migrated during the wait for the lock.
			const pending = pendingMigrations(db, migrations);
			if (pending[0] && ranMigrations(db).size > 0) options.backup?.(pending[0].name);
			for (const migration of pending) runOne(db, migration);
			return pending.map(({ name }) => name);
		});
	} finally {
		db.exec("PRAGMA foreign_keys = ON");
	}
}

function pendingMigrations(db: DatabaseSync, migrations: Migration[]): Migration[] {
	if (unknownMigrations(db, migrations).length > 0) return [];
	const ran = ranMigrations(db);
	return migrations.filter(({ name }) => !ran.has(name));
}

function runOne(db: DatabaseSync, { name, up }: Migration): void {
	try {
		// Other SQLite clients do not enforce references by default, so some may
		// be broken already. That is no reason to refuse every update.
		const before = brokenReferences(db);
		refuseAsync(up(db));
		if (!db.isTransaction) throw new Error("it ended the transaction it runs in; remove its COMMIT or ROLLBACK");
		for (const [reference, count] of brokenReferences(db)) {
			const added = count - (before.get(reference) ?? 0);
			if (added > 0) throw new Error(`it breaks ${added} references from ${reference}`);
		}
		db.prepare("INSERT INTO migrations (name, ran_at) VALUES (?, ?)").run(name, utcTimestamp());
	} catch (error) {
		throw new Error(`Migration ${name} failed: ${error instanceof Error ? error.message : error}`, { cause: error });
	}
}

/** How many there are per pair of tables. Not which rows, as rebuilding a table may renumber them. */
function brokenReferences(db: DatabaseSync): Map<string, number> {
	const counts = new Map<string, number>();
	for (const row of db.prepare("PRAGMA foreign_key_check").all()) {
		const reference = `${row.table} to ${row.parent}`;
		counts.set(reference, (counts.get(reference) ?? 0) + 1);
	}
	return counts;
}
