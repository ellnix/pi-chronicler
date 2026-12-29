import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { openChronicle, OutdatedError } from "../src/core/chronicle.ts";
import { loadMigrations } from "../src/core/migrations.ts";
import { chronicleDir, migrationsDir } from "../src/core/paths.ts";
import { memoryChronicle, temporaryDir } from "./helpers/databases.ts";
import { createProject } from "./helpers/factories.ts";

const later = { name: "2099_01_01_000000_later", up: (db: DatabaseSync) => db.exec("ALTER TABLE projects ADD COLUMN colour TEXT") };

test("write keeps nothing when it fails", async () => {
	const chronicle = await memoryChronicle();
	expect(() =>
		chronicle.write((db) => {
			createProject(db);
			throw new Error("stop");
		}),
	).toThrow("stop");
	expect(chronicle.db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 0 });
});

test("what is written is there after reopening", async () => {
	const dir = temporaryDir();
	const first = await openChronicle({ dir });
	const project = first.write((db) => createProject(db));
	first.close();
	const again = await openChronicle({ dir });
	expect(again.db.prepare("SELECT * FROM projects").all()).toEqual([project]);
	again.close();
});

test("an update backs up first, and stops sessions still on the old code from writing", async () => {
	const dir = temporaryDir();
	const old = await openChronicle({ dir });
	const project = old.write((db) => createProject(db));

	const updated = await openChronicle({ dir, migrations: [...(await loadMigrations(migrationsDir)), later] });
	expect(() => old.write((db) => createProject(db))).toThrow(OutdatedError);
	expect(old.db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 1 });
	updated.write((db) => createProject(db, { colour: "red" }));
	old.close();
	updated.close();

	const backups = fs.readdirSync(path.join(dir, "backups"));
	expect(backups).toHaveLength(1);
	const backup = new DatabaseSync(path.join(dir, "backups", String(backups[0])), { readOnly: true });
	expect(backup.prepare("SELECT * FROM projects").all()).toEqual([project]);
	backup.close();
});

test("sessions starting at the same moment share one new database", async () => {
	const dir = temporaryDir();
	const script = fileURLToPath(new URL("helpers/open-and-write.ts", import.meta.url));
	const names = Array.from({ length: 8 }, (_, i) => `project ${i}`);
	await Promise.all(names.map((name) => promisify(execFile)(process.execPath, [script, dir, name])));

	const chronicle = await openChronicle({ dir });
	expect(chronicle.db.prepare("SELECT name FROM projects ORDER BY name").all().map((row) => row.name)).toEqual(names);
	chronicle.close();
}, 30_000);

test("SCHEMA.md is put beside the database, and replaced when it differs", async () => {
	const dir = temporaryDir();
	const target = path.join(dir, "SCHEMA.md");
	(await openChronicle({ dir })).close();
	const text = fs.readFileSync(target, "utf8");
	fs.writeFileSync(target, "old");
	(await openChronicle({ dir })).close();
	expect(fs.readFileSync(target, "utf8")).toBe(text);
});

test("the location follows CHRONICLER_DIR, then an absolute XDG_DATA_HOME", () => {
	expect(chronicleDir({ CHRONICLER_DIR: "/a", XDG_DATA_HOME: "/b" })).toBe("/a");
	expect(chronicleDir({ XDG_DATA_HOME: "/b" })).toBe("/b/chronicler");
	expect(chronicleDir({ XDG_DATA_HOME: "b" })).toBe(chronicleDir({}));
	expect(chronicleDir({})).toMatch(/\.local\/share\/chronicler$/);
});
