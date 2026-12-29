import * as fs from "node:fs";
import { describe, expect, test } from "vitest";
import { schemaDoc } from "../src/core/paths.ts";
import { memoryChronicle } from "./helpers/databases.ts";
import { createEntry, createProject, createThread, insert, type Row } from "./helpers/factories.ts";

describe("entries", () => {
	test("may have neither project nor thread", async () => {
		const { db } = await memoryChronicle();
		expect(createEntry(db)).toMatchObject({ project_id: null, thread_id: null, private: 0 });
	});

	test("cannot be in a thread of another project, or in a thread without a project", async () => {
		const { db } = await memoryChronicle();
		const thread = createThread(db);
		expect(() => createEntry(db, { thread_id: thread.id, project_id: createProject(db).id })).toThrow("FOREIGN KEY");
		expect(() => createEntry(db, { thread_id: thread.id })).toThrow("CHECK");
	});

	test("follow their thread to another project", async () => {
		const { db } = await memoryChronicle();
		const thread = createThread(db);
		const entry = createEntry(db, { thread_id: thread.id, project_id: thread.project_id ?? null });
		const target = createProject(db);
		db.prepare("UPDATE threads SET project_id = ? WHERE id = ?").run(target.id, thread.id);
		expect(db.prepare("SELECT project_id FROM entries WHERE id = ?").get(entry.id)).toEqual({ project_id: target.id });
	});

	test.each<Row>([
		{ happened_at: "yesterday" },
		{ happened_at: "2026-12-29 10:00:00" },
		{ happened_at: "2026-13-45T10:00:00Z" },
		{ local_date: "2026-02-30" },
		{ started_on: "2026-12-30", local_date: "2026-12-29" },
		{ status: "finished" },
		{ source: "robot" },
		{ private: 2 },
		{ headline: " " },
		{ logged_at: "now" },
		{ started_on: "2026-1-1" },
	])("reject %o", async (overrides) => {
		const { db } = await memoryChronicle();
		expect(() => createEntry(db, overrides)).toThrow("CHECK");
	});
});

describe("projects and aliases", () => {
	test("have names that are unique whatever their case", async () => {
		const { db } = await memoryChronicle();
		const { id } = createProject(db, { name: "Trackino" });
		expect(() => createProject(db, { name: "trackino" })).toThrow("UNIQUE");
		const alias = (kind: string, value: string) => insert(db, "project_aliases", { project_id: id, kind, value });
		alias("name", "Tracker");
		expect(() => alias("name", "tracker")).toThrow("UNIQUE");
		alias("path", "/Code");
		alias("path", "/code");
		expect(() => alias("path", "/code")).toThrow("UNIQUE");
	});

	test("keep the id of a deleted row unused", async () => {
		const { db } = await memoryChronicle();
		const { id } = createEntry(db);
		db.prepare("DELETE FROM entries WHERE id = ?").run(id);
		expect(createEntry(db).id).toBeGreaterThan(id);
	});
});

describe("the other tables reject", () => {
	const asset = { type: "image", path: "assets/2026/12/1-1.png", caption: "" };

	test.each<[string, Row]>([
		["assets", { ...asset, path: "/etc/passwd" }],
		["assets", { ...asset, path: "assets/../../secret" }],
		["assets", { ...asset, type: "picture" }],
		["assets", { ...asset, role: "during" }],
		["links", { kind: "tweet", target: "x" }],
	])("a bad row in %s: %o", async (table, row) => {
		const { db } = await memoryChronicle();
		const entry_id = createEntry(db).id;
		expect(() => insert(db, table, { entry_id, ...row })).toThrow("CHECK");
	});

	test("bad tags, alias kinds and empty names", async () => {
		const { db } = await memoryChronicle();
		const thread = createThread(db);
		for (const tag of ["", "Front End", "UI"]) expect(() => insert(db, "thread_tags", { thread_id: thread.id, tag })).toThrow("CHECK");
		expect(() => insert(db, "project_aliases", { project_id: 1, kind: "url", value: "x" })).toThrow("CHECK");
		expect(() => insert(db, "project_aliases", { project_id: 1, kind: "name", value: " " })).toThrow("CHECK");
		expect(() => createProject(db, { name: "" })).toThrow("CHECK");
		expect(() => createThread(db, { title: "" })).toThrow("CHECK");
	});

	test("assets, links and tags of nothing", async () => {
		const { db } = await memoryChronicle();
		expect(() => insert(db, "assets", { entry_id: 99, ...asset })).toThrow("FOREIGN KEY");
		expect(() => insert(db, "links", { entry_id: 99, kind: "url", target: "x" })).toThrow("FOREIGN KEY");
		expect(() => insert(db, "thread_tags", { thread_id: 99, tag: "x" })).toThrow("FOREIGN KEY");
	});
});

test("reportable leaves out reverted work, private entries and private projects", async () => {
	const { db } = await memoryChronicle();
	const open = createProject(db);
	const shown = [createEntry(db, { project_id: open.id }), createEntry(db)];
	createEntry(db, { project_id: open.id, status: "reverted" });
	createEntry(db, { project_id: open.id, private: 1 });
	createEntry(db, { project_id: createProject(db, { private: 1 }).id });
	expect(db.prepare("SELECT id FROM reportable ORDER BY id").all()).toEqual(shown.map(({ id }) => ({ id })));
});

describe("the examples in SCHEMA.md", () => {
	const examples = [...fs.readFileSync(schemaDoc, "utf8").matchAll(/```sql\n(.*?)```/gs)].map((match) => String(match[1]));

	test("count work that spans days on each of them", async () => {
		const { db } = await memoryChronicle();
		const day = (offset: string) => String(db.prepare("SELECT date('now', 'localtime', ?) AS day").get(offset)?.day);
		const spanning = createEntry(db, { started_on: day("-1 day"), local_date: day("+1 day") });
		createEntry(db, { local_date: day("-1 day") });
		expect(db.prepare(String(examples[0])).all().map((row) => row.headline)).toEqual([spanning.headline]);
	});

	test("show others only finished December work that is not private", async () => {
		const { db } = await memoryChronicle();
		const december = { status: "done", started_on: "2026-12-10", local_date: "2026-12-10" };
		const shown = [createEntry(db, december), createEntry(db, { ...december, started_on: "2026-11-30", local_date: "2027-01-02" })];
		createEntry(db, { ...december, private: 1 });
		createEntry(db, { ...december, status: "abandoned" });
		createEntry(db, { ...december, started_on: "2026-11-30", local_date: "2026-11-30" });
		createEntry(db, { ...december, started_on: "2027-01-01", local_date: "2027-01-01" });
		const headlines = db.prepare(String(examples[1])).all().map((row) => row.headline);
		expect(headlines.sort()).toEqual(shown.map((entry) => entry.headline).sort());
	});

	test("order threads by their latest work", async () => {
		const { db } = await memoryChronicle();
		const [older, newer] = [createThread(db), createThread(db)];
		const work = (thread: Row, day: string) =>
			createEntry(db, { thread_id: Number(thread.id), project_id: Number(thread.project_id), local_date: day });
		work(older, "2026-12-01");
		work(newer, "2026-11-01");
		work(newer, "2026-12-02");
		const rows = db.prepare(String(examples[2])).all();
		expect(rows.map((row) => row.last_active)).toEqual(["2026-12-02", "2026-12-01"]);
	});
});
