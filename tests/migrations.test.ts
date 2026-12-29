import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { loadMigrations, type Migration, migrate, unknownMigrations } from "../src/core/migrations.ts";
import { connect, memoryDatabase, temporaryDir } from "./helpers/databases.ts";

function migration(name: string, sql: string): Migration {
	return { name, up: (db) => db.exec(sql) };
}

const first = migration("2027_01_01_000000_first", "CREATE TABLE first (id INTEGER PRIMARY KEY)");
const second = migration("2027_01_02_000000_second", "CREATE TABLE second (id INTEGER PRIMARY KEY)");
const third = migration("2027_01_03_000000_third", "CREATE TABLE third (id INTEGER PRIMARY KEY)");

describe("migrate", () => {
	test("runs everything on a new database, once", () => {
		const db = memoryDatabase();
		expect(migrate(db, [first, second])).toEqual([first.name, second.name]);
		expect(migrate(db, [first, second])).toEqual([]);
	});

	test("runs a missing migration that is older than ones already run", () => {
		const db = memoryDatabase();
		migrate(db, [first, third]);
		expect(migrate(db, [first, second, third])).toEqual([second.name]);
	});

	test("undoes and records nothing if any of them fails", () => {
		const db = memoryDatabase();
		const failing = migration(second.name, "CREATE TABLE second (id); INSERT INTO missing VALUES (1)");
		expect(() => migrate(db, [first, failing])).toThrow(`Migration ${second.name} failed: no such table: missing`);
		expect(migrate(db, [first, second])).toEqual([first.name, second.name]);
	});

	test("refuses one that ends its own transaction", () => {
		const db = memoryDatabase();
		expect(() => migrate(db, [migration(first.name, "CREATE TABLE first (id); COMMIT")])).toThrow("ended the transaction");
	});

	test("refuses an async one, and undoes it", () => {
		const db = memoryDatabase();
		const up = async () => first.up(db);
		expect(() => migrate(db, [{ name: first.name, up }])).toThrow("it is async");
		expect(migrate(db, [first])).toEqual([first.name]);
	});

	test("can transform data with code", () => {
		const db = memoryDatabase();
		const split: Migration = {
			name: second.name,
			up: (db) => {
				db.exec("CREATE TABLE tags (tag TEXT)");
				const add = db.prepare("INSERT INTO tags VALUES (?)");
				for (const row of db.prepare("SELECT tags FROM old").all()) for (const tag of String(row.tags).split(",")) add.run(tag);
			},
		};
		migrate(db, [migration(first.name, "CREATE TABLE old (tags TEXT); INSERT INTO old VALUES ('a,b'), ('c')"), split]);
		expect(db.prepare("SELECT tag FROM tags").all().map((row) => row.tag)).toEqual(["a", "b", "c"]);
	});

	test("can rebuild a table that others refer to", () => {
		const db = memoryDatabase();
		const tables = migration(
			first.name,
			`CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent_id INTEGER REFERENCES parent(id));
				INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1)`,
		);
		const rebuild = migration(
			second.name,
			`CREATE TABLE new_parent (id INTEGER PRIMARY KEY, extra TEXT); INSERT INTO new_parent (id) SELECT id FROM parent;
				DROP TABLE parent; ALTER TABLE new_parent RENAME TO parent`,
		);
		migrate(db, [tables, rebuild]);
		expect(db.prepare("SELECT count(*) AS n FROM child JOIN parent ON parent.id = parent_id").get()).toEqual({ n: 1 });
		expect(() => db.exec("INSERT INTO child VALUES (99)")).toThrow("FOREIGN KEY");
	});

	test("refuses one that leaves broken references", () => {
		const db = memoryDatabase();
		const breaking = migration(
			first.name,
			`CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent_id INTEGER REFERENCES parent(id));
				INSERT INTO child VALUES (99)`,
		);
		expect(() => migrate(db, [breaking])).toThrow("it breaks 1 references from child to parent");
	});

	test("leaves a database alone that newer code has migrated", () => {
		const db = memoryDatabase();
		migrate(db, [first, third]);
		expect(migrate(db, [first, second])).toEqual([]);
		expect(unknownMigrations(db, [first, second])).toEqual([third.name]);
	});

	test("counts broken references, as rebuilding a table renumbers its rows", () => {
		const setUp = migration(
			first.name,
			"CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent_id REFERENCES parent(id)); INSERT INTO parent VALUES (1), (2)",
		);
		const rebuild = (rows: string) =>
			migration(second.name, `CREATE TABLE new (parent_id REFERENCES parent(id)); ${rows}; DROP TABLE child; ALTER TABLE new RENAME TO child`);
		const withOneBroken = () => {
			const db = memoryDatabase();
			migrate(db, [setUp]);
			db.exec("PRAGMA foreign_keys = OFF; INSERT INTO child (rowid, parent_id) VALUES (3, 1), (7, 99); PRAGMA foreign_keys = ON");
			return db;
		};
		const faithful = rebuild("INSERT INTO new SELECT parent_id FROM child ORDER BY rowid");
		expect(migrate(withOneBroken(), [setUp, faithful])).toEqual([second.name]);
		const breaking = rebuild("INSERT INTO new (rowid, parent_id) VALUES (7, 98), (8, 99)");
		expect(() => migrate(withOneBroken(), [setUp, breaking])).toThrow("it breaks 1 references");
	});

	test("runs despite references that were broken before it", () => {
		const db = memoryDatabase();
		migrate(db, [migration(first.name, "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent_id REFERENCES parent(id))")]);
		db.exec("PRAGMA foreign_keys = OFF; INSERT INTO child VALUES (99); PRAGMA foreign_keys = ON");
		expect(migrate(db, [first, second])).toEqual([second.name]);
	});

	test("backs up only when there is something to lose and something to run", () => {
		const db = memoryDatabase();
		const backup = vi.fn();
		migrate(db, [first], { backup });
		migrate(db, [first], { backup });
		expect(backup).not.toHaveBeenCalled();
		migrate(db, [first, second, third], { backup });
		expect(backup).toHaveBeenCalledExactlyOnceWith(second.name);
	});

	test("lets nobody write between the backup and the migration", () => {
		const file = path.join(temporaryDir(), "test.db");
		const db = connect(file);
		const other = connect(file, { timeout: 0 });
		migrate(db, [first]);
		const backup = () => expect(() => other.exec("INSERT INTO first VALUES (1)")).toThrow("locked");
		migrate(db, [first, second], { backup });
		expect.assertions(1);
	});

	describe("when another session migrates while it waits for the lock", () => {
		/** Lets `other` go first, at the moment `db` asks for the lock. */
		function overtake(other: () => void) {
			const db = connect(path.join(temporaryDir(), "test.db"));
			migrate(db, [first]);
			const exec = db.exec.bind(db);
			vi.spyOn(db, "exec").mockImplementation((sql) => {
				if (sql === "BEGIN IMMEDIATE") other();
				exec(sql);
			});
			return db;
		}

		test("does not repeat what the other ran", () => {
			const db = overtake(() => migrate(connect(String(db.location())), [first, second]));
			expect(migrate(db, [first, second, third])).toEqual([third.name]);
		});

		test("stops if the other ran one it does not know", () => {
			const db = overtake(() => migrate(connect(String(db.location())), [first, third]));
			expect(migrate(db, [first, second])).toEqual([]);
			expect(unknownMigrations(db, [first, second])).toEqual([third.name]);
		});
	});
});

describe("loadMigrations", () => {
	const add = (dir: string, file: string, code = "export function up() {}") => fs.writeFileSync(path.join(dir, file), code);

	test("sorts by name", async () => {
		const dir = temporaryDir();
		for (const { name } of [second, first]) add(dir, `${name}.js`);
		expect((await loadMigrations(dir)).map(({ name }) => name)).toEqual([first.name, second.name]);
	});

	test("rejects a bad name, and a file without up", async () => {
		const badName = temporaryDir();
		add(badName, "002-oops.js");
		await expect(loadMigrations(badName)).rejects.toThrow("002-oops.js");
		const noUp = temporaryDir();
		add(noUp, `${first.name}.js`, "export const down = 1");
		await expect(loadMigrations(noUp)).rejects.toThrow('"up"');
	});
});
