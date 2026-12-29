import * as fs from "node:fs";
import { describe, expect, test } from "vitest";
import { schemaDoc } from "../src/core/paths.ts";
import { memoryChronicle } from "./helpers/databases.ts";
import { createEntry, createProject, createThread, type Row } from "./helpers/factories.ts";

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
	])("reject %o", async (overrides) => {
		const { db } = await memoryChronicle();
		expect(() => createEntry(db, overrides)).toThrow("CHECK");
	});
});

test("project names are unique whatever their case", async () => {
	const { db } = await memoryChronicle();
	createProject(db, { name: "Trackino" });
	expect(() => createProject(db, { name: "trackino" })).toThrow("UNIQUE");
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

describe("SCHEMA.md", () => {
	const examples = [...fs.readFileSync(schemaDoc, "utf8").matchAll(/```sql\n(.*?)```/gs)].map((match) => String(match[1]));

	test("has examples that run", async () => {
		const { db } = await memoryChronicle();
		expect(examples).toHaveLength(3);
		for (const sql of examples) db.prepare(sql).all();
	});

	test("counts work that spans days on each of them", async () => {
		const { db } = await memoryChronicle();
		const day = (offset: string) => String(db.prepare("SELECT date('now', 'localtime', ?) AS day").get(offset)?.day);
		const spanning = createEntry(db, { started_on: day("-1 day"), local_date: day("+1 day") });
		createEntry(db, { local_date: day("-1 day") });
		expect(db.prepare(String(examples[0])).all().map((row) => row.headline)).toEqual([spanning.headline]);
	});
});
