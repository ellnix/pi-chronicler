import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { onTestFinished } from "vitest";
import { Chronicle } from "../../src/core/chronicle.ts";
import { loadMigrations, migrate } from "../../src/core/migrations.ts";
import { migrationsDir } from "../../src/core/paths.ts";

export function memoryDatabase(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	onTestFinished(() => db.close());
	return db;
}

/** A migrated chronicle in memory: what most tests want. */
export async function memoryChronicle(): Promise<Chronicle> {
	const db = memoryDatabase();
	const migrations = await loadMigrations(migrationsDir);
	migrate(db, migrations);
	return new Chronicle(db, migrations);
}

/** For what memory cannot do: several connections, reopening, backups. */
export function temporaryDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chronicler-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}
