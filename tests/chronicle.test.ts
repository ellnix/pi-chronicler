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

describe("read", () => {
	test("cannot write, and leaves writing possible", async () => {
		const { chronicle } = await memoryChronicle();
		expect(() => chronicle.read((db) => createProject(db))).toThrow("readonly");
		chronicle.write((db) => createProject(db));
		expect(projects(chronicle)).toHaveLength(1);
	});

	test("refuses an iterator, which would outlive it", async () => {
		const { chronicle } = await memoryChronicle();
		expect(() => chronicle.read((db) => db.prepare("SELECT 1").iterate())).toThrow("not an iterator");
	});

	test("sees later work after refusing an iterator that had started", async () => {
		const dir = temporaryDir();
		const [chronicle, other] = [await openChronicle({ dir }), await openChronicle({ dir })];
		for (let i = 0; i < 2; i++) other.write((db) => createProject(db));
		const start = (db: DatabaseSync) => {
			const rows = db.prepare("SELECT * FROM projects").iterate();
			rows.next();
			return rows;
		};
		expect(() => chronicle.read(start)).toThrow("not an iterator");
		other.write((db) => createProject(db));
		expect(projects(chronicle)).toHaveLength(3);
		chronicle.write((db) => createProject(db));
		chronicle.close();
		other.close();
	});
});

const openAndWrite = fileURLToPath(new URL("helpers/open-and-write.ts", import.meta.url));
const inOtherProcess = (dir: string, name: string, start = 0) =>
	promisify(execFile)(process.execPath, [openAndWrite, dir, name, String(start)]);

describe("openChronicle", () => {
	test("twice in one process leaves the first one safe from other processes", async () => {
		const dir = temporaryDir();
		const first = await openChronicle({ dir });
		first.write((db) => createProject(db, { name: "a" }));
		(await openChronicle({ dir })).close();
		// The last to close removes the -wal, which must not be this one.
		await inOtherProcess(dir, "b");
		expect(fs.existsSync(path.join(dir, "chronicle.db-wal"))).toBe(true);
		first.write((db) => createProject(db, { name: "c" }));
		await inOtherProcess(dir, "d");
		first.close();

		const again = await openChronicle({ dir });
		expect(projects(again).map((row) => row.name)).toEqual(["a", "b", "c", "d"]);
		expect(again.read((db) => db.prepare("PRAGMA integrity_check").get())).toEqual({ integrity_check: "ok" });
		again.close();
	});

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

	test("closes a database to others that was open to them, and adds no rights", async () => {
		const dir = temporaryDir();
		const file = path.join(dir, "chronicle.db");
		const files = ["", "-wal", "-shm"].map((end) => file + end);
		const live = await openChronicle({ dir });
		for (const each of files) fs.chmodSync(each, 0o644);
		(await openChronicle({ dir })).close();
		expect(files.map(mode)).toEqual([0o600, 0o600, 0o600]);
		live.close();
		fs.chmodSync(file, 0o444);
		await openChronicle({ dir }).then((chronicle) => chronicle.close(), () => {});
		expect(mode(file)).toBe(0o400);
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

	describe("backs up first", () => {
		const failing = { ...later, up: (db: DatabaseSync) => db.exec("DELETE FROM projects; SELECT nonsense") };
		const backup = (dir: string, end = "") => path.join(dir, "backups", `before_${later.name}${end}.db`);
		const projectsIn = (file: string) => connect(file, { readOnly: true }).prepare("SELECT * FROM projects").all();

		async function failToUpdate(dir: string) {
			const migrations = [...(await loadMigrations(migrationsDir)), failing];
			await expect(openChronicle({ dir, migrations })).rejects.toThrow("nonsense");
		}

		async function chronicleWithProject(dir: string) {
			const chronicle = await openChronicle({ dir });
			const project = chronicle.write((db) => createProject(db));
			chronicle.close();
			return project;
		}

		test("and changes nothing if it fails", async () => {
			const dir = temporaryDir();
			const project = await chronicleWithProject(dir);
			await failToUpdate(dir);
			expect(projectsIn(backup(dir))).toEqual([project]);
			expect(projectsIn(path.join(dir, "chronicle.db"))).toEqual([project]);
		});

		test("at most twice, never replacing the first with a later one", async () => {
			const dir = temporaryDir();
			const lost = await chronicleWithProject(dir);
			await failToUpdate(dir);
			for (const file of fs.readdirSync(dir)) if (file.startsWith("chronicle.db")) fs.rmSync(path.join(dir, file));
			const anew = await chronicleWithProject(dir);
			for (let attempt = 0; attempt < 3; attempt++) await failToUpdate(dir);

			expect(projectsIn(backup(dir))).toEqual([lost]);
			expect(projectsIn(backup(dir, ".latest"))).toEqual([anew]);
			expect(fs.readdirSync(path.join(dir, "backups"))).toHaveLength(2);
		});

		test("and does not run without one, nor leave half of one", async () => {
			const dir = temporaryDir();
			const project = await chronicleWithProject(dir);
			// Folders by the names the backup needs make the last step of it fail.
			for (const end of ["", ".latest"]) fs.mkdirSync(path.join(backup(dir, end), "in the way"), { recursive: true });
			await expect(openChronicle({ dir, migrations: await withLater() })).rejects.toThrow();
			expect(fs.readdirSync(path.join(dir, "backups"))).toHaveLength(2);
			expect(projectsIn(path.join(dir, "chronicle.db"))).toEqual([project]);
		});
	});
});

test("sessions starting at the same moment share one new database", async () => {
	const dir = temporaryDir();
	const names = Array.from({ length: 8 }, (_, i) => `project ${i}`);
	const start = Date.now() + 700;
	await Promise.all(names.map((name) => inOtherProcess(dir, name, start)));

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
