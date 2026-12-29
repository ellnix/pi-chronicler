import type { DatabaseSync } from "node:sqlite";
import { faker } from "@faker-js/faker";
import { describe, expect, test } from "vitest";
import { loadMigrations, migrate } from "../src/core/migrations.ts";
import { migrationsDir } from "../src/core/paths.ts";
import { searchProjects, searchThreads } from "../src/core/search.ts";
import { memoryChronicle, memoryDatabase } from "./helpers/databases.ts";
import { createEntry, createProject, createThread, insert, type Row } from "./helpers/factories.ts";

/** A thread, in a project of the same kind, whose only searchable text is what `overrides` gives it. */
const quietThread = (db: DatabaseSync, overrides: Row = {}): Row & { id: number } =>
	createThread(db, { title: "-", summary: "", project_id: overrides.project_id ?? quietProject(db).id, ...overrides });
const quietProject = (db: DatabaseSync, overrides: Row = {}) =>
	createProject(db, { name: `-${faker.string.uuid()}`, description: "", ...overrides });
const addEntry = (db: DatabaseSync, thread: Row, overrides: Row = {}) =>
	createEntry(db, { thread_id: thread.id ?? null, project_id: thread.project_id ?? null, headline: "-", ...overrides });
const addTag = (db: DatabaseSync, thread: Row, tag: string) => insert(db, "thread_tags", { thread_id: thread.id ?? null, tag });
const addAlias = (db: DatabaseSync, project: Row, kind: string, value: string) =>
	insert(db, "project_aliases", { project_id: project.id ?? null, kind, value });

const ids = (rows: { id: unknown }[]) => rows.map(({ id }) => id);
const threadsFor = (db: DatabaseSync, query?: string) => ids(searchThreads(db, { query }));
const projectsFor = (db: DatabaseSync, query?: string) => ids(searchProjects(db, { query }));

describe("searchThreads", () => {
	test("returns what is needed to judge a thread, inside a read", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = createThread(db, { project_id: project.id, title: "Offline mode", status: "archived" });
		addTag(db, thread, "sync");
		addTag(db, thread, "mobile");
		addEntry(db, thread, { local_date: "2026-12-02" });
		addEntry(db, thread, { local_date: "2026-12-01", happened_at: "2026-12-05T10:00:00Z" });
		const found = {
			id: thread.id,
			projectId: project.id,
			project: project.name,
			private: false,
			title: "Offline mode",
			summary: thread.summary,
			tags: ["mobile", "sync"],
			status: "archived",
			lastActivity: "2026-12-02",
		};
		expect(chronicle.read((db) => searchThreads(db, { query: "offline" }))).toEqual([found]);
		expect(chronicle.read((db) => searchThreads(db))).toEqual([found]);
	});

	test.each([undefined, "sync"])("marks threads of private projects, for query %s", async (query) => {
		const { db } = await memoryChronicle();
		const thread = quietThread(db, { title: "sync", project_id: quietProject(db, { private: 1 }).id });
		expect(searchThreads(db, { query })).toMatchObject([{ id: thread.id, private: true }]);
	});

	test("finds title, summary, tags and headlines, each thread once", async () => {
		const { db } = await memoryChronicle();
		const thread = quietThread(db, { title: "Alpha", summary: "bravo" });
		quietThread(db);
		for (const tag of ["charlie", "delta"]) addTag(db, thread, tag);
		for (const headline of ["Echo", "Foxtrot"]) addEntry(db, thread, { headline });
		for (const word of ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]) {
			expect(threadsFor(db, word), word).toEqual([thread.id]);
		}
	});

	test("puts threads that match more words first, then those that match in the title", async () => {
		const { db } = await memoryChronicle();
		const mentioned = quietThread(db, { title: "x" });
		addEntry(db, mentioned, { headline: "offline", local_date: "2026-12-28" });
		const titled = quietThread(db, { title: "offline" });
		addEntry(db, titled, { headline: "x", local_date: "2026-01-01" });
		const both = quietThread(db, { title: "offline", summary: "sync" });
		for (let i = 0; i < 5; i++) quietThread(db);
		expect(threadsFor(db, "sync offline")).toEqual([both.id, titled.id, mentioned.id]);
	});

	test("puts a match in the tags before one in the summary, and that before one in a headline", async () => {
		const { db } = await memoryChronicle();
		const found = [
			["sync", "x", "x"],
			["x", "sync", "x"],
			["x", "x", "sync"],
		].map(([tag = "", summary = "", headline = ""], i) => {
			const thread = quietThread(db, { summary });
			addTag(db, thread, tag);
			addEntry(db, thread, { headline, local_date: `2026-12-0${i + 1}` });
			return thread.id;
		});
		for (let i = 0; i < 5; i++) quietThread(db);
		expect(threadsFor(db, "sync")).toEqual(found);
	});

	test("breaks ties by last activity, then the newest", async () => {
		const { db } = await memoryChronicle();
		const threads = ["2026-12-01", "2026-12-03", "2026-12-03"].map((local_date) => {
			const thread = quietThread(db, { title: "sync" });
			addEntry(db, thread, { local_date });
			return thread;
		});
		expect(threadsFor(db, "sync")).toEqual([threads[2]?.id, threads[1]?.id, threads[0]?.id]);
	});

	test("without a query lists open threads first, the most recently active first", async () => {
		const { db } = await memoryChronicle();
		const active = (status: string, local_date?: string) => {
			const thread = createThread(db, { status });
			if (local_date) addEntry(db, thread, { local_date });
			return thread.id;
		};
		const archived = active("archived", "2026-12-28");
		const older = active("open", "2025-01-01");
		const newer = active("open", "2026-12-01");
		const same = active("open", "2026-12-01");
		const never = active("open");
		expect(threadsFor(db)).toEqual([same, newer, older, never, archived]);
	});

	test("does not put archived threads last when there is a query", async () => {
		const { db } = await memoryChronicle();
		quietThread(db, { title: "x", summary: "sync" });
		const archived = quietThread(db, { title: "sync", summary: "x", status: "archived" });
		expect(threadsFor(db, "sync")[0]).toBe(archived.id);
	});

	test.each([undefined, "sync"])("keeps to one project before applying the limit, for query %s", async (query) => {
		const { db } = await memoryChronicle();
		const thread = quietThread(db, { title: "sync" });
		for (let i = 0; i < 3; i++) addEntry(db, quietThread(db, { title: "sync" }), {});
		const projectId = Number(thread.project_id);
		expect(ids(searchThreads(db, { query, projectId, limit: 1 }))).toEqual([thread.id]);
	});

	test("says so when the project does not exist", async () => {
		const { db } = await memoryChronicle();
		expect(() => searchThreads(db, { projectId: 99 })).toThrow("no project with id 99. Search for the project");
	});
});

describe("searchProjects", () => {
	test("returns what is needed to recognise a project, private ones too", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db, { name: "Trackino", private: 1 });
		addAlias(db, project, "remote", "github.com/ellnix/trackino");
		addAlias(db, project, "path", "/home/me/code/trackino");
		createEntry(db, { project_id: project.id, local_date: "2026-12-03" });
		addEntry(db, quietThread(db, { project_id: project.id }), { local_date: "2026-12-01" });
		const found = {
			id: project.id,
			name: "Trackino",
			description: project.description,
			private: true,
			aliases: [
				{ kind: "path", value: "/home/me/code/trackino" },
				{ kind: "remote", value: "github.com/ellnix/trackino" },
			],
			lastActivity: "2026-12-03",
		};
		expect(chronicle.read((db) => searchProjects(db, { query: "trackino" }))).toEqual([found]);
		expect(chronicle.read((db) => searchProjects(db))).toEqual([found]);
	});

	test("finds name, description and every alias", async () => {
		const { db } = await memoryChronicle();
		const project = quietProject(db, { name: "Alpha", description: "bravo" });
		quietProject(db);
		addAlias(db, project, "name", "Charlie");
		addAlias(db, project, "remote", "github.com/ellnix/trackino");
		addAlias(db, project, "path", "/srv/code/delta_site");
		for (const query of ["alpha", "bravo", "charlie", "trackino", "ellnix", "delta", "github.com/ellnix/trackino"]) {
			expect(projectsFor(db, query), query).toEqual([project.id]);
		}
	});

	test("puts a match in the name before one in a path", async () => {
		const { db } = await memoryChronicle();
		const named = quietProject(db, { name: "code" });
		addAlias(db, named, "path", "/x");
		const inside = quietProject(db, { name: "x" });
		addAlias(db, inside, "path", "/code");
		for (let i = 0; i < 5; i++) quietProject(db);
		expect(projectsFor(db, "code")).toEqual([named.id, inside.id]);
	});

	test("lists the most recently active first, and breaks ties that way", async () => {
		const { db } = await memoryChronicle();
		const [older, never, newer, same] = [1, 2, 3, 4].map(() => quietProject(db, { description: "sync" }).id);
		createEntry(db, { project_id: older ?? null, local_date: "2026-11-01" });
		for (const id of [newer, same]) createEntry(db, { project_id: id ?? null, local_date: "2026-12-01" });
		expect(projectsFor(db)).toEqual([same, newer, older, never]);
	});
});

describe("a query", () => {
	test.each([
		["offline-sync", "Offline sync"],
		["offline-sync", "Sync while offline"],
		["syncing", "sync"],
		["sync", "Syncing"],
		['the "offline sync', "offline"],
		["AND", "this and that"],
		["OR", "this or that"],
		["NOT", "not that"],
		["NEAR(a b)", "near"],
		["sync*", "sync"],
		["title:sync", "sync"],
		["^sync", "sync"],
		["sy\0nc sync", "sync"],
		["cafe\u0301", "Café"],
		["re\u0301sume\u0301", "r\u00e9sum\u00e9"],
		["日本語", "日本語"],
	])("of %j finds %j", async (query, title) => {
		const { db } = await memoryChronicle();
		const thread = quietThread(db, { title });
		const project = quietProject(db, { description: title });
		quietThread(db, { title: "zebra", project_id: project.id });
		expect(threadsFor(db, query)).toEqual([thread.id]);
		expect(projectsFor(db, query)).toEqual([project.id]);
	});

	test("does not read * as a prefix", async () => {
		const { db } = await memoryChronicle();
		quietThread(db, { title: "synchrotron" });
		expect(threadsFor(db, "sync*")).toEqual([]);
	});

	test.each(["", "  ", "-", '"', "*", '"" - ()', "🚀", "\u0301", "\0"])("of %j is no query", async (query) => {
		const { db } = await memoryChronicle();
		const thread = quietThread(db);
		expect(threadsFor(db, query)).toEqual([thread.id]);
		expect(projectsFor(db, query)).toEqual([thread.project_id]);
	});

	test("can be a pasted text", async () => {
		const { db } = await memoryChronicle();
		const thread = quietThread(db, { title: "sync" });
		const query = `${Array.from({ length: 5000 }, (_, i) => `word${i}`).join(" ")} sync`;
		expect(threadsFor(db, query)).toEqual([thread.id]);
	});
});

describe("the limit", () => {
	test("is 10 unless given", async () => {
		const { db } = await memoryChronicle();
		for (let i = 0; i < 12; i++) createThread(db);
		for (const search of [searchThreads, searchProjects]) {
			expect(search(db)).toHaveLength(10);
			expect(search(db, { limit: 11 })).toHaveLength(11);
		}
	});

	test.each([0, -1, 1.5, Number.NaN])("cannot be %d", async (limit) => {
		const { db } = await memoryChronicle();
		for (const search of [searchThreads, searchProjects]) {
			expect(() => search(db, { limit })).toThrow("whole number of at least 1");
		}
	});
});

/** The index as it should be, worked out without it or its triggers. */
function expectIndexInStep(db: DatabaseSync): void {
	const lines = (sql: string, id: unknown) =>
		db.prepare(sql).all(id as number).map((row) => row.text).join("\n") || null;
	const threads = db.prepare("SELECT id, title, summary FROM threads ORDER BY id").all().map((thread) => ({
		...thread,
		tags: lines("SELECT tag AS text FROM thread_tags WHERE thread_id = ? ORDER BY tag", thread.id),
		headlines: lines("SELECT headline AS text FROM entries WHERE thread_id = ? ORDER BY id", thread.id),
	}));
	const projects = db.prepare("SELECT id, name, description FROM projects ORDER BY id").all().map((project) => ({
		...project,
		aliases: lines("SELECT value AS text FROM project_aliases WHERE project_id = ? ORDER BY kind, value", project.id),
	}));
	expect(db.prepare("SELECT rowid AS id, * FROM thread_search ORDER BY rowid").all()).toEqual(threads);
	expect(db.prepare("SELECT rowid AS id, * FROM project_search ORDER BY rowid").all()).toEqual(projects);
	for (const index of ["thread_search", "project_search"]) {
		db.exec(`INSERT INTO ${index} (${index}) VALUES ('integrity-check')`);
	}
	expect(db.prepare("SELECT id FROM stale_threads UNION ALL SELECT id FROM stale_projects").all()).toEqual([]);
}

/** One of each thing the index is made of, and a second thread and project to move them to. */
function populate(db: DatabaseSync) {
	const [project, otherProject] = [createProject(db, { name: "Alpha" }), createProject(db)];
	const thread = createThread(db, { project_id: project.id });
	const otherThread = createThread(db, { project_id: project.id });
	const entry = addEntry(db, thread, { headline: "wombat" });
	addTag(db, thread, "platypus");
	addAlias(db, project, "name", "Quokka");
	return { project, otherProject, thread, otherThread, entry };
}

describe("the index follows", () => {
	const run = (db: DatabaseSync, sql: string, ...values: unknown[]) => db.prepare(sql).run(...(values as number[]));

	test("an entry to another thread, out of any and back", async () => {
		const { db } = await memoryChronicle();
		const { thread, otherThread, entry } = populate(db);
		expect(threadsFor(db, "wombat")).toEqual([thread.id]);
		for (const id of [otherThread.id, null, thread.id]) {
			run(db, "UPDATE entries SET thread_id = ? WHERE id = ?", id, entry.id);
			expect(threadsFor(db, "wombat")).toEqual(id ? [id] : []);
		}
		run(db, "UPDATE entries SET headline = 'numbat' WHERE id = ?", entry.id);
		expect([threadsFor(db, "wombat"), threadsFor(db, "numbat")]).toEqual([[], [thread.id]]);
		run(db, "DELETE FROM entries WHERE id = ?", entry.id);
		expect(threadsFor(db, "numbat")).toEqual([]);
	});

	test("a tag to another thread, and its removal", async () => {
		const { db } = await memoryChronicle();
		const { otherThread } = populate(db);
		run(db, "UPDATE thread_tags SET thread_id = ?", otherThread.id);
		expect(threadsFor(db, "platypus")).toEqual([otherThread.id]);
		run(db, "DELETE FROM thread_tags");
		expect(threadsFor(db, "platypus")).toEqual([]);
	});

	test("a thread's own text, its project and its removal", async () => {
		const { db } = await memoryChronicle();
		const { otherThread, thread, otherProject } = populate(db);
		run(db, "UPDATE threads SET title = 'dingo' WHERE id = ?", otherThread.id);
		run(db, "UPDATE threads SET summary = 'emu' WHERE id = ?", otherThread.id);
		expect([threadsFor(db, "dingo"), threadsFor(db, "emu")]).toEqual([[otherThread.id], [otherThread.id]]);
		run(db, "DELETE FROM threads WHERE id = ?", otherThread.id);
		expect(threadsFor(db, "dingo")).toEqual([]);
		run(db, "UPDATE threads SET project_id = ? WHERE id = ?", otherProject.id, thread.id);
		expect(ids(searchThreads(db, { query: "wombat", projectId: otherProject.id }))).toEqual([thread.id]);
		expectIndexInStep(db);
	});

	test("a thread to another project without indexing it again for each entry", async () => {
		const { db } = await memoryChronicle();
		const { thread, otherProject } = populate(db);
		db.exec(`
			CREATE TEMP TABLE indexed (id INTEGER);
			CREATE TEMP TRIGGER count_indexed AFTER INSERT ON main.stale_threads BEGIN INSERT INTO indexed VALUES (NEW.id); END;
		`);
		const indexed = () => db.prepare("SELECT id FROM indexed").all();
		run(db, "UPDATE threads SET project_id = ? WHERE id = ?", otherProject.id, thread.id);
		expect(indexed()).toEqual([]);
		run(db, "UPDATE entries SET headline = 'numbat'");
		expect(indexed()).toEqual([{ id: thread.id }]);
	});

	test("a project's text and an alias to another project", async () => {
		const { db } = await memoryChronicle();
		const { project, otherProject } = populate(db);
		run(db, "UPDATE projects SET name = 'dingo' WHERE id = ?", project.id);
		run(db, "UPDATE projects SET description = 'emu' WHERE id = ?", project.id);
		expect([projectsFor(db, "alpha"), projectsFor(db, "dingo"), projectsFor(db, "emu")]).toEqual([[], [project.id], [project.id]]);
		run(db, "UPDATE project_aliases SET project_id = ?", otherProject.id);
		expect(projectsFor(db, "quokka")).toEqual([otherProject.id]);
		run(db, "UPDATE project_aliases SET project_id = ?, value = 'numbat'", project.id);
		expect([projectsFor(db, "quokka"), projectsFor(db, "numbat")]).toEqual([[], [project.id]]);
		run(db, "DELETE FROM project_aliases");
		expect(projectsFor(db, "quokka")).toEqual([]);
	});

	test("a name or alias taken over with REPLACE", async () => {
		const { db } = await memoryChronicle();
		const { otherProject } = populate(db);
		run(db, "INSERT OR REPLACE INTO project_aliases VALUES (?, 'name', 'QUOKKA')", otherProject.id);
		expect(projectsFor(db, "quokka")).toEqual([otherProject.id]);
		addAlias(db, createProject(db), "name", "Numbat");
		run(db, "UPDATE OR REPLACE project_aliases SET value = 'NUMBAT' WHERE value = 'QUOKKA'");
		expect(projectsFor(db, "numbat")).toEqual([otherProject.id]);
		const [first, second] = [createProject(db, { name: "dingo" }), createProject(db)];
		run(db, "UPDATE OR REPLACE projects SET name = 'Dingo' WHERE id = ?", second.id);
		expectIndexInStep(db);
		run(db, "INSERT OR REPLACE INTO projects (name, description) VALUES ('DINGO', '')");
		expect(projectsFor(db, "dingo")).not.toContain(first.id);
		expectIndexInStep(db);
	});

	test("ids that change, and deletes in any order, when references are not enforced", async () => {
		const { db } = await memoryChronicle();
		const { thread, project, entry } = populate(db);
		addEntry(db, thread, { headline: "numbat" });
		db.exec("PRAGMA foreign_keys = OFF");
		run(db, "UPDATE entries SET id = 500 WHERE id = ?", entry.id);
		expectIndexInStep(db);
		run(db, "UPDATE threads SET id = 500 WHERE id = ?", thread.id);
		run(db, "UPDATE projects SET id = 500 WHERE id = ?", project.id);
		expectIndexInStep(db);
		run(db, "UPDATE projects SET id = 501, name = 'dingo' WHERE id = 500");
		expectIndexInStep(db);
		for (const table of ["threads", "projects", "entries", "thread_tags", "project_aliases"]) {
			db.exec(`DELETE FROM ${table}`);
			expectIndexInStep(db);
		}
	});

	test("nothing that was rolled back", async () => {
		const { chronicle, db } = await memoryChronicle();
		const { thread } = populate(db);
		expect(() =>
			chronicle.write((db) => {
				db.exec("UPDATE entries SET headline = 'numbat'");
				throw new Error("halfway");
			}),
		).toThrow("halfway");
		expect(threadsFor(db, "wombat")).toEqual([thread.id]);
		expectIndexInStep(db);
	});
});

test("writes still report the id of the row they added, not one in the index", async () => {
	const { db } = await memoryChronicle();
	const { thread } = populate(db);
	for (let i = 0; i < 5; i++) addEntry(db, thread);
	const add = db.prepare("INSERT INTO threads (project_id, title, summary) VALUES (?, 'x', '')");
	const { changes, lastInsertRowid } = add.run(Number(thread.project_id));
	expect({ changes, id: lastInsertRowid }).toEqual({ changes: 1, id: db.prepare("SELECT max(id) AS id FROM threads").get()?.id });
});

test("rows from before the migration are indexed, with or without anything belonging to them", async () => {
	const db = memoryDatabase();
	const migrations = await loadMigrations(migrationsDir);
	migrate(db, migrations.filter(({ name }) => !name.endsWith("_add_search")));
	const { thread, project } = populate(db);
	const bare = quietThread(db, { title: "dingo", project_id: quietProject(db, { description: "dingo" }).id });
	migrate(db, migrations);
	expect(threadsFor(db, "wombat")).toEqual([thread.id]);
	expect(projectsFor(db, "quokka")).toEqual([project.id]);
	expect([threadsFor(db, "dingo"), projectsFor(db, "dingo")]).toEqual([[bare.id], [bare.project_id]]);
	expectIndexInStep(db);
});

test("after many random changes the index equals one built from scratch", async () => {
	const { db } = await memoryChronicle();
	const any = (table: string): Row | undefined => {
		const rows = db.prepare(`SELECT rowid AS id, * FROM ${table} ORDER BY rowid`).all() as Row[];
		return rows[faker.number.int(1e6) % rows.length];
	};
	const id = (table: string) => any(table)?.id ?? null;
	const word = () => faker.helpers.arrayElement(["sync", "offline", "login", "chart", "export", "mobile"]);
	const maybeThread = () => (faker.datatype.boolean(0.7) ? any("threads") : undefined);
	const operations: (() => unknown)[] = [
		() => createProject(db),
		() => createThread(db, { project_id: id("projects") ?? createProject(db).id }),
		() => addEntry(db, maybeThread() ?? {}, { headline: word() }),
		() => addEntry(db, maybeThread() ?? {}, { headline: word() }),
		() => db.prepare("INSERT OR REPLACE INTO thread_tags SELECT id, ? FROM threads WHERE id = ?").run(word(), id("threads")),
		() => db.prepare("INSERT OR REPLACE INTO project_aliases SELECT id, 'name', ? FROM projects WHERE id = ?").run(word(), id("projects")),
		() => db.prepare("INSERT OR IGNORE INTO project_aliases SELECT id, 'path', ? FROM projects WHERE id = ?").run(word(), id("projects")),
		() => db.prepare("UPDATE projects SET description = ? WHERE id = ?").run(word(), id("projects")),
		() => db.prepare("UPDATE threads SET title = ? WHERE id = ?").run(word(), id("threads")),
		() => db.prepare("UPDATE threads SET project_id = ? WHERE id = ?").run(id("projects") ?? 1, id("threads")),
		() => db.prepare("UPDATE entries SET headline = ? WHERE id = ?").run(word(), id("entries")),
		() => {
			const thread = maybeThread();
			db.prepare("UPDATE entries SET thread_id = ?, project_id = ? WHERE id = ?").run(thread?.id ?? null, thread?.project_id ?? null, id("entries"));
		},
		() => db.prepare("UPDATE entries SET headline = headline || ' again' WHERE thread_id = ?").run(id("threads")),
		() => db.prepare("UPDATE OR REPLACE thread_tags SET thread_id = ? WHERE rowid = ?").run(id("threads") ?? 1, id("thread_tags")),
		() => db.prepare("UPDATE OR IGNORE project_aliases SET project_id = ? WHERE rowid = ?").run(id("projects") ?? 1, id("project_aliases")),
		() => db.prepare("DELETE FROM entries WHERE id = ?").run(id("entries")),
		() => db.prepare("DELETE FROM thread_tags WHERE rowid = ?").run(id("thread_tags")),
		() => db.prepare("DELETE FROM project_aliases WHERE rowid = ?").run(id("project_aliases")),
		() => {
			const thread = id("threads");
			for (const table of ["entries", "thread_tags"]) db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(thread);
			db.prepare("DELETE FROM threads WHERE id = ?").run(thread);
		},
		() => {
			const project = createProject(db);
			addAlias(db, project, "path", faker.system.directoryPath() + project.id);
			db.prepare("DELETE FROM project_aliases WHERE project_id = ?").run(project.id);
			db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
		},
	];
	for (let i = 1; i <= 1500; i++) {
		faker.helpers.arrayElement(operations)();
		if (i % 50 === 0) expectIndexInStep(db);
	}
});

// The promise the migration makes to later ones.
test.each([
	["threads", "index_thread"],
	["thread_tags", "index_thread"],
	["entries", "index_thread"],
	["projects", "index_project"],
	["project_aliases", "index_project"],
])("rebuilding %s takes recreating its own triggers and %s", async (table, indexer) => {
	const { db } = await memoryChronicle();
	populate(db);
	const sql = (where: string) =>
		db.prepare(`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND ${where}`).all().map((row) => String(row.sql));
	const recreate = [
		...sql("type = 'view'"),
		...sql(`type = 'trigger' AND name = '${indexer}'`),
		...sql(`type IN ('index', 'trigger') AND tbl_name = '${table}'`),
	];
	const [definition] = sql(`type = 'table' AND name = '${table}'`);
	db.exec("PRAGMA foreign_keys = OFF");
	db.exec(`
		DROP VIEW reportable;
		DROP TRIGGER ${indexer};
		${definition?.replace(table, "rebuilt")};
		INSERT INTO rebuilt SELECT * FROM ${table};
		DROP TABLE ${table};
		ALTER TABLE rebuilt RENAME TO ${table};
		${recreate.join(";\n")};
	`);
	db.exec("PRAGMA foreign_keys = ON");
	expectIndexInStep(db);
	addEntry(db, createThread(db), { headline: "numbat" });
	expect(threadsFor(db, "numbat")).toHaveLength(1);
	expectIndexInStep(db);
});
