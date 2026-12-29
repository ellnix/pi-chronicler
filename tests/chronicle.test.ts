import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { type Chronicle, openChronicle, OutdatedError } from "../src/core/chronicle.ts";
import { loadMigrations } from "../src/core/migrations.ts";
import { chronicleDir, migrationsDir } from "../src/core/paths.ts";
import { connect, memoryChronicle, temporaryDir } from "./helpers/databases.ts";
import { createProject } from "./helpers/factories.ts";

const later = {
	name: "2099_01_01_000000_later",
	up: (db: DatabaseSync) => db.exec("ALTER TABLE projects ADD COLUMN colour TEXT"),
};
const withLater = async () => [...(await loadMigrations(migrationsDir)), later];

const projects = (chronicle: Chronicle) => chronicle.read((db) => db.prepare("SELECT * FROM projects ORDER BY name").all());
const mode = (file: string) => fs.statSync(file).mode & 0o777;

describe("write", () => {
	test("keeps nothing when it fails", async () => {
		const { chronicle } = await memoryChronicle();
		const work = (db: DatabaseSync) => {
			createProject(db);
			throw new Error("stop");
		};
		expect(() => chronicle.write(work)).toThrow("stop");
		expect(projects(chronicle)).toEqual([]);
	});

	test("refuses async work, and undoes what it did", async () => {
		const { chronicle } = await memoryChronicle();
		const work = async (db: DatabaseSync) => {
			createProject(db);
		};
		// @ts-expect-error The types refuse it too.
		expect(() => chronicle.write(work)).toThrow("it is async");
		expect(projects(chronicle)).toEqual([]);
	});

	test("cannot be nested, and the outer one survives trying", async () => {
		const { chronicle } = await memoryChronicle();
		chronicle.write((db) => {
			createProject(db);
			expect(() => chronicle.write(() => {})).toThrow("already under way");
		});
		expect(projects(chronicle)).toHaveLength(1);
	});
});

describe("openChronicle", () => {
	test("finds what was written before", async () => {
		const dir = temporaryDir();
		const first = await openChronicle({ dir });
		const project = first.write((db) => createProject(db));
		first.close();
		const again = await openChronicle({ dir });
		expect(projects(again)).toEqual([project]);
		expect(again.read((db) => db.prepare("PRAGMA journal_mode").get())).toEqual({ journal_mode: "wal" });
		again.close();
	});

	test("keeps other users out, even of a folder open to them", async () => {
		const dir = path.join(temporaryDir(), "new");
		(await openChronicle({ dir })).close();
		expect(mode(dir)).toBe(0o700);

		fs.chmodSync(dir, 0o755);
		const chronicle = await openChronicle({ dir, migrations: await withLater() });
		chronicle.write((db) => createProject(db));
		for (const file of ["chronicle.db", "chronicle.db-wal", "chronicle.db-shm"]) expect(mode(path.join(dir, file))).toBe(0o600);
		const backups = path.join(dir, "backups");
		expect(mode(backups)).toBe(0o700);
		expect(mode(path.join(backups, `before_${later.name}.db`))).toBe(0o600);
		chronicle.close();
	});

	test("explains when another session keeps the chronicle locked", async () => {
		const dir = temporaryDir();
		const chronicle = await openChronicle({ dir });
		const other = connect(path.join(dir, "chronicle.db"));
		other.exec("BEGIN IMMEDIATE");
		expect(() => chronicle.write(() => {})).toThrow("Another session is busy");
		chronicle.close();
	}, 15_000);
});

describe("an update", () => {
	test("stops sessions still on the old code, which reopening does not get around", async () => {
		const dir = temporaryDir();
		const old = await openChronicle({ dir });
		const updated = await openChronicle({ dir, migrations: await withLater() });
		expect(() => old.write((db) => createProject(db))).toThrow(OutdatedError);
		expect(() => projects(old)).toThrow(OutdatedError);
		old.close();
		const reopened = await openChronicle({ dir });
		expect(() => reopened.write((db) => createProject(db))).toThrow(OutdatedError);
		reopened.close();
		updated.write((db) => createProject(db, { colour: "red" }));
		expect(projects(updated)).toHaveLength(1);
		updated.close();
	});

	test("does not lend its migrations to code loaded before it", async () => {
		const dir = temporaryDir();
		const copy = path.join(temporaryDir(), "package");
		for (const part of ["src", "migrations", "SCHEMA.md", "package.json"]) {
			fs.cpSync(fileURLToPath(new URL(`../${part}`, import.meta.url)), path.join(copy, part), { recursive: true });
		}
		const script = `
			import * as fs from "node:fs";
			const { openChronicle } = await import("./src/core/chronicle.ts");
			fs.writeFileSync("migrations/${later.name}.js", "export function up(db) { db.exec('CREATE TABLE later (id)') }");
			const chronicle = await openChronicle({ dir: process.argv[1] });
			console.log(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM migrations").get().n));
			chronicle.close();`;
		const run = promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dir], { cwd: copy });
		expect(Number((await run).stdout)).toBe((await loadMigrations(migrationsDir)).length);
	});

	test("backs up first, and once however often it fails", async () => {
		const dir = temporaryDir();
		const old = await openChronicle({ dir });
		const project = old.write((db) => createProject(db));
		const failing = { ...later, up: (db: DatabaseSync) => db.exec("DELETE FROM projects; SELECT nonsense") };
		const migrations = [...(await loadMigrations(migrationsDir)), failing];
		for (let attempt = 0; attempt < 2; attempt++) await expect(openChronicle({ dir, migrations })).rejects.toThrow("nonsense");

		expect(projects(old)).toEqual([project]);
		old.close();
		expect(fs.readdirSync(path.join(dir, "backups"))).toEqual([`before_${later.name}.db`]);
		const backup = connect(path.join(dir, "backups", `before_${later.name}.db`), { readOnly: true });
		expect(backup.prepare("SELECT * FROM projects").all()).toEqual([project]);
	});

	test("does not run without a backup, nor leave half of one", async () => {
		const dir = temporaryDir();
		(await openChronicle({ dir })).close();
		const backups = path.join(dir, "backups");
		// A folder by the name the backup needs makes the last step of it fail.
		fs.mkdirSync(path.join(backups, `before_${later.name}.db`, "in the way"), { recursive: true });
		await expect(openChronicle({ dir, migrations: await withLater() })).rejects.toThrow();
		expect(fs.readdirSync(backups)).toEqual([`before_${later.name}.db`]);
		const old = await openChronicle({ dir });
		expect(projects(old)).toEqual([]);
		old.close();
	});
});

test("sessions starting at the same moment share one new database", async () => {
	const dir = temporaryDir();
	const script = fileURLToPath(new URL("helpers/open-and-write.ts", import.meta.url));
	const names = Array.from({ length: 8 }, (_, i) => `project ${i}`);
	const start = String(Date.now() + 700);
	await Promise.all(names.map((name) => promisify(execFile)(process.execPath, [script, dir, name, start])));

	const chronicle = await openChronicle({ dir });
	expect(projects(chronicle).map((row) => row.name)).toEqual(names);
	chronicle.close();
}, 30_000);

describe("SCHEMA.md", () => {
	test("is put beside the database, and replaced when it differs", async () => {
		const dir = temporaryDir();
		const target = path.join(dir, "SCHEMA.md");
		(await openChronicle({ dir })).close();
		const text = fs.readFileSync(target, "utf8");
		fs.writeFileSync(target, "old");
		(await openChronicle({ dir })).close();
		expect(fs.readFileSync(target, "utf8")).toBe(text);
	});

	test("is left alone by outdated code", async () => {
		const dir = temporaryDir();
		(await openChronicle({ dir, migrations: await withLater() })).close();
		fs.writeFileSync(path.join(dir, "SCHEMA.md"), "newer");
		(await openChronicle({ dir })).close();
		expect(fs.readFileSync(path.join(dir, "SCHEMA.md"), "utf8")).toBe("newer");
	});

	test("does not keep the chronicle from opening when it cannot be written", async () => {
		const dir = temporaryDir();
		fs.mkdirSync(path.join(dir, "SCHEMA.md"));
		(await openChronicle({ dir })).close();
		expect(fs.readdirSync(dir).filter((file) => file.startsWith("SCHEMA.md"))).toEqual(["SCHEMA.md"]);
	});
});

test("the location follows CHRONICLER_DIR, then an absolute XDG_DATA_HOME", () => {
	expect(chronicleDir({ CHRONICLER_DIR: "/a", XDG_DATA_HOME: "/b" })).toBe("/a");
	expect(chronicleDir({ XDG_DATA_HOME: "/b" })).toBe("/b/chronicler");
	expect(chronicleDir({ XDG_DATA_HOME: "b" })).toBe(chronicleDir({}));
	expect(chronicleDir({})).toMatch(/\.local\/share\/chronicler$/);
});
