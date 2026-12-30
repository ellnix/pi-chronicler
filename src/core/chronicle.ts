import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { loadMigrations, migrate, type Migration, unknownMigrations } from "./migrations.ts";
import { chronicleDir, migrationsDir, schemaDoc } from "./paths.ts";
import { isBusy, transaction } from "./sqlite.ts";

const LOCK_TIMEOUT_MS = 5000;

/**
 * Loaded along with this code, not when a chronicle is opened. An update
 * replaces the files on disk under a running session, whose old code would
 * otherwise take the new migrations for its own.
 */
const shippedMigrations = loadMigrations(migrationsDir);
shippedMigrations.catch(() => {}); // Reported by openChronicle, instead of ending the process.

/** The database was migrated by a chronicler that is not the one running. */
export class OutdatedError extends Error {
	constructor(unknown: string[]) {
		super(
			`Chronicler was updated while this session was open, so nothing was read or written. ` +
				`Ask the user to run /reload, then try again. If that does not help, this copy of chronicler is ` +
				`older than the one that last updated the database. (Unknown migrations: ${unknown.join(", ")})`,
		);
		this.name = "OutdatedError";
	}
}

/** Work done in a transaction, which cannot be async. */
type Work<T> = (db: DatabaseSync) => T extends PromiseLike<unknown> ? never : T;

/**
 * The database is reachable only through `read` and `write`. Another session
 * may migrate it at any time, so both first check that this code still knows
 * the schema. Finish any iterator inside them; one left open keeps this session
 * on old data and unable to write.
 */
export class Chronicle {
	readonly #db: DatabaseSync;
	readonly #migrations: Migration[];

	constructor(db: DatabaseSync, migrations: Migration[]) {
		this.#db = db;
		this.#migrations = migrations;
	}

	/** Everything `work` reads is from the same moment. It cannot write. */
	read<T>(work: Work<T>): T {
		return this.#run("BEGIN", (db) => {
			db.exec("PRAGMA query_only = ON");
			try {
				return work(db);
			} finally {
				db.exec("PRAGMA query_only = OFF");
			}
		});
	}

	/** All that `work` writes is kept, or none if it throws. */
	write<T>(work: Work<T>): T {
		return this.#run("BEGIN IMMEDIATE", work);
	}

	#run<T>(begin: "BEGIN" | "BEGIN IMMEDIATE", work: Work<T>): T {
		return explainBusy(() =>
			transaction(this.#db, begin, () => {
				const unknown = unknownMigrations(this.#db, this.#migrations);
				if (unknown.length > 0) throw new OutdatedError(unknown);
				return work(this.#db) as T;
			}),
		);
	}

	close(): void {
		this.#db.close();
	}
}

export interface OpenOptions {
	dir?: string;
	migrations?: Migration[];
}

/** Opens the chronicle, creating or migrating it first if need be. */
export async function openChronicle(options: OpenOptions = {}): Promise<Chronicle> {
	const dir = options.dir ?? chronicleDir();
	const migrations = options.migrations ?? (await shippedMigrations);
	const file = path.join(dir, "chronicle.db");
	// The log can hold private work, so other users of the machine are kept
	// out, even of a folder that was there before and is open to them.
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	createPrivateFile(file);

	const db = new DatabaseSync(file, { timeout: LOCK_TIMEOUT_MS });
	try {
		db.exec("PRAGMA secure_delete = ON");
		await useWriteAheadLog(db);
		explainBusy(() => migrate(db, migrations, { backup: (firstPending) => backup(file, firstPending) }));
		if (unknownMigrations(db, migrations).length === 0) publishSchemaDoc(dir);
		return new Chronicle(db, migrations);
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * Creates the file empty, for SQLite to fill. Its -wal and -shm files take on
 * the same mode.
 *
 * Never opens a file that exists. Closing it would drop every lock this
 * process has on it (POSIX), including those SQLite holds for a chronicle that
 * is already open, and another session could then delete the log that one is
 * still writing to. Changing the mode opens nothing.
 */
function createPrivateFile(file: string): void {
	try {
		fs.closeSync(fs.openSync(file, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		for (const end of ["", "-wal", "-shm"]) closeToOthers(file + end);
	}
}

function closeToOthers(file: string): void {
	const stat = fs.statSync(file, { throwIfNoEntry: false });
	if (!stat || !(stat.mode & 0o077) || stat.uid !== process.getuid?.()) return;
	try {
		fs.chmodSync(file, stat.mode & 0o700);
	} catch (error) {
		// The last session to close removes the -wal and -shm, maybe just now.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function explainBusy<T>(work: () => T): T {
	try {
		return work();
	} catch (error) {
		if (!isBusy(error)) throw error;
		throw new Error("Another session is busy writing to the chronicle. Nothing was changed; try again in a moment.", { cause: error });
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
			if (!isBusy(error) || Date.now() > deadline) throw error;
			await sleep(20);
		}
	}
}

/**
 * Copies the database through a connection of its own, as the one that holds
 * the lock is in a transaction, where VACUUM is not allowed. The copy gets its
 * name only once complete.
 *
 * The first copy made for an update is never replaced: the database may have
 * been lost and started anew since. Later ones replace only each other.
 */
function backup(file: string, firstPending: string): void {
	const dir = path.join(path.dirname(file), "backups");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const first = path.join(dir, `before_${firstPending}.db`);
	const target = fs.existsSync(first) ? path.join(dir, `before_${firstPending}.latest.db`) : first;
	const partial = `${target}.partial`;
	fs.rmSync(partial, { force: true });
	const source = new DatabaseSync(file, { readOnly: true });
	try {
		createPrivateFile(partial);
		source.prepare("VACUUM INTO ?").run(partial);
		fs.renameSync(partial, target);
	} finally {
		source.close();
		fs.rmSync(partial, { force: true });
	}
}

/**
 * Keeps the SCHEMA.md beside the database in step with the schema. Failing to
 * is no reason to keep anyone from their log.
 */
function publishSchemaDoc(dir: string): void {
	const target = path.join(dir, "SCHEMA.md");
	const draft = `${target}.${process.pid}`;
	try {
		const text = fs.readFileSync(schemaDoc, "utf8");
		if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === text) return;
		fs.writeFileSync(draft, text);
		fs.renameSync(draft, target);
	} catch {
		fs.rmSync(draft, { force: true });
	}
}
