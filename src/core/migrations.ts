/**
 * Laravel-style migrations: every file whose name is not in the `migrations`
 * table is run, whether or not later ones already have been.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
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
	/** Called before the first change to a database that already has data. */
	backup?: () => void;
}

/**
 * Runs what is missing and returns the names of what it ran. Leaves a database
 * alone that newer code has migrated: this code cannot tell what fits it.
 */
export function migrate(db: DatabaseSync, migrations: Migration[], options: MigrateOptions = {}): string[] {
	db.exec("CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, ran_at TEXT NOT NULL) STRICT");
	if (unknownMigrations(db, migrations).length > 0) return [];

	const before = ranMigrations(db);
	const pending = migrations.filter((migration) => !before.has(migration.name));
	if (pending.length === 0) return [];
	if (before.size > 0) options.backup?.();

	// Rebuilding a table means dropping one that others refer to. This pragma
	// does nothing inside a transaction, so it is set around them, and each
	// migration's references are checked before it is committed.
	db.exec("PRAGMA foreign_keys = OFF");
	try {
		return pending.filter((migration) => runOne(db, migration)).map((migration) => migration.name);
	} finally {
		db.exec("PRAGMA foreign_keys = ON");
	}
}

/** False when another session ran it while this one waited for the lock. */
function runOne(db: DatabaseSync, { name, up }: Migration): boolean {
	db.exec("BEGIN IMMEDIATE");
	try {
		if (ranMigrations(db).has(name)) {
			db.exec("ROLLBACK");
			return false;
		}
		const result: unknown = up(db);
		if (result instanceof Promise) {
			result.catch(() => {}); // It fails too, once the transaction is gone.
			throw new Error("it is async, so it would outlive the transaction it runs in");
		}
		if (!db.isTransaction) throw new Error("it ended the transaction it runs in; remove its COMMIT or ROLLBACK");
		const broken = db.prepare("PRAGMA foreign_key_check").all();
		if (broken.length > 0) throw new Error(`it leaves ${broken.length} broken references, first in "${broken[0]?.table}"`);
		db.prepare("INSERT INTO migrations (name, ran_at) VALUES (?, ?)").run(name, utcTimestamp());
		db.exec("COMMIT");
		return true;
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw new Error(`Migration ${name} failed: ${error instanceof Error ? error.message : error}`, { cause: error });
	}
}
