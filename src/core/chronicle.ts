import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { loadMigrations, migrate, type Migration, unknownMigrations } from "./migrations.ts";
import { chronicleDir, migrationsDir, schemaDoc } from "./paths.ts";

const LOCK_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;

/** The database was migrated by a newer chronicler than the one running. */
export class OutdatedError extends Error {
	constructor(unknown: string[]) {
		super(
			`Chronicler was updated while this session was open, so nothing was written. ` +
				`Ask the user to run /reload, then try again. (Unknown migrations: ${unknown.join(", ")})`,
		);
		this.name = "OutdatedError";
	}
}

export class Chronicle {
	readonly db: DatabaseSync;
	readonly #migrations: Migration[];

	constructor(db: DatabaseSync, migrations: Migration[]) {
		this.db = db;
		this.#migrations = migrations;
	}

	/**
	 * Runs `work` in a transaction, and is the only way to write. Another
	 * session may migrate the database at any time, so every write checks,
	 * under the lock, that this code still knows the schema.
	 */
	write<T>(work: (db: DatabaseSync) => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const unknown = unknownMigrations(this.db, this.#migrations);
			if (unknown.length > 0) throw new OutdatedError(unknown);
			const result = work(this.db);
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			if (this.db.isTransaction) this.db.exec("ROLLBACK");
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}
}

export interface OpenOptions {
	dir?: string;
	migrations?: Migration[];
}

/** Opens the chronicle, creating or migrating it first if need be. */
export async function openChronicle(options: OpenOptions = {}): Promise<Chronicle> {
	const dir = options.dir ?? chronicleDir();
	const migrations = options.migrations ?? (await loadMigrations(migrationsDir));
	// The log can hold private work, so other users of the machine are kept out.
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

	const db = new DatabaseSync(path.join(dir, "chronicle.db"), { timeout: LOCK_TIMEOUT_MS });
	try {
		await useWriteAheadLog(db);
		migrate(db, migrations, { backup: () => backup(db, path.join(dir, "backups")) });
		if (unknownMigrations(db, migrations).length === 0) publishSchemaDoc(dir);
		return new Chronicle(db, migrations);
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * Lets sessions read while another writes. SQLite does not apply its lock
 * timeout to this switch, so sessions that start together on a new database
 * would fail at random without the retry.
 */
async function useWriteAheadLog(db: DatabaseSync): Promise<void> {
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	while (true) {
		try {
			db.exec("PRAGMA journal_mode = WAL");
			return;
		} catch (error) {
			const busy = (error as { errcode?: number }).errcode === SQLITE_BUSY;
			if (!busy || Date.now() > deadline) throw error;
			await sleep(20);
		}
	}
}

/** VACUUM INTO, because copying the file can miss what is still in the WAL. */
function backup(db: DatabaseSync, dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	const stamp = new Date().toISOString().replaceAll(":", "-");
	db.prepare("VACUUM INTO ?").run(path.join(dir, `${stamp}-${process.pid}.db`));
}

/** Keeps the SCHEMA.md beside the database in step with the schema. */
function publishSchemaDoc(dir: string): void {
	const target = path.join(dir, "SCHEMA.md");
	const text = fs.readFileSync(schemaDoc, "utf8");
	if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === text) return;
	const draft = `${target}.${process.pid}`;
	fs.writeFileSync(draft, text);
	fs.renameSync(draft, target);
}
