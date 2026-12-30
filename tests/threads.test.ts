import { faker } from "@faker-js/faker";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { createEntry } from "../src/core/entries.ts";
import { createThread, mergeThreads, updateThread, type CreateThreadInput, type ThreadChanges } from "../src/core/threads.ts";
import { memoryChronicle } from "./helpers/databases.ts";
import { createEntry as insertEntry, createProject, createThread as insertThread } from "./helpers/factories.ts";

const input = (projectId: number, overrides: Partial<CreateThreadInput> = {}): CreateThreadInput => ({
	projectId,
	title: faker.hacker.phrase(),
	...overrides,
});
const row = (db: DatabaseSync, id: number) => db.prepare("SELECT * FROM threads WHERE id = ?").get(id);
const tags = (db: DatabaseSync, id: number) =>
	db.prepare("SELECT tag FROM thread_tags WHERE thread_id = ? ORDER BY tag").all(id).map((tag) => tag.tag);
const count = (db: DatabaseSync) => db.prepare("SELECT count(*) AS n FROM threads").get()?.n;
const broken = (db: DatabaseSync) => db.prepare("PRAGMA foreign_key_check").all();

describe("createThread", () => {
	test("creates an open thread in a project, with normalised tags", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = chronicle.write((given) =>
			createThread(given, input(project.id, { summary: "One ' quoted line", tags: ["Front End", "front_end", "front-end", "  UI/UX  ", "café", "crème", "a--b"] })),
		);
		expect(thread).toMatchObject({ projectId: project.id, status: "open", summary: "One ' quoted line" });
		expect(thread.tags).toEqual(["a-b", "cafe", "creme", "front-end", "ui-ux"]);
		expect(row(db, thread.id)).toMatchObject({ project_id: project.id, status: "open", summary: "One ' quoted line" });
		expect(tags(db, thread.id)).toEqual(["a-b", "cafe", "creme", "front-end", "ui-ux"]);
	});

	test("defaults the summary to an empty line and refuses an unknown project", async () => {
		const { chronicle, db } = await memoryChronicle();
		const thread = chronicle.write((given) => createThread(given, input(createProject(given).id)));
		expect(thread.summary).toBe("");
		expect(() => chronicle.write((given) => createThread(given, input(999)))).toThrow(/no project with id 999/);
		expect(count(db)).toBe(1);
	});

	test.each(["", "  ", "!!!", "ß", "ø", "æ", "ł", "日本 api", "３d"])("refuses a tag that cannot be stored: %s", async (tag) => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		expect(() => chronicle.write((given) => createThread(given, input(project.id, { tags: [tag] })))).toThrow(
			/cannot hold|no letters or digits|ASCII/,
		);
		expect(count(db)).toBe(0);
	});

	test("keeps C++, C# and c as distinct tags", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = chronicle.write((given) => createThread(given, input(project.id, { tags: ["C++", "C#", "c"] })));
		expect(thread.tags).toEqual(["c", "c-plus-plus", "c-sharp"]);
		expect(tags(db, thread.id)).toEqual(["c", "c-plus-plus", "c-sharp"]);
	});

	test("a leading # separates, while c# and f# name the language", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = chronicle.write((given) =>
			createThread(given, input(project.id, { tags: ["#Front End", "#frontend", "#42", "C#", "f#"] })),
		);
		expect(thread.tags).toEqual(["42", "c-sharp", "f-sharp", "front-end", "frontend"]);
		expect(tags(db, thread.id)).toEqual(["42", "c-sharp", "f-sharp", "front-end", "frontend"]);
		const matched = chronicle.write((given) => updateThread(given, thread.id, { tags: ["Front End"] }));
		expect(matched.tags).toEqual(["front-end"]);
	});

	test("refuses a summary that is not text, on create and update", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		expect(() => chronicle.write((given) => createThread(given, input(project.id, { summary: {} as unknown as string })))).toThrow(/summary must be text/);
		expect(() => chronicle.write((given) => createThread(given, input(project.id, { summary: 5 as unknown as string })))).toThrow(/summary must be text/);
		const thread = chronicle.write((given) => createThread(given, input(project.id)));
		expect(() => chronicle.write((given) => updateThread(given, thread.id, { summary: 5 as unknown as string }))).toThrow(/summary must be text/);
		expect(row(db, thread.id)).toMatchObject({ summary: "" });
		expect(count(db)).toBe(1);
	});

	test("stores titles as parameters, and refuses blank ones", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const title = "Fix ' OR 1=1 --";
		const thread = chronicle.write((given) => createThread(given, input(project.id, { title })));
		expect(row(db, thread.id)).toMatchObject({ title });
		expect(() => chronicle.write((given) => createThread(given, input(project.id, { title: " \n " })))).toThrow(/title must not be blank/);
		expect(count(db)).toBe(1);
	});
});

describe("updateThread", () => {
	test("changes only the fields given; tags replace, omitted tags keep, [] clears", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = chronicle.write((given) => createThread(given, input(project.id, { tags: ["Front End", "UI"] })));
		const titled = chronicle.write((given) => updateThread(given, thread.id, { title: "new title" }));
		expect(titled).toMatchObject({ title: "new title", summary: thread.summary, status: "open" });
		expect(titled.tags).toEqual(["front-end", "ui"]);

		const replaced = chronicle.write((given) => updateThread(given, thread.id, { tags: ["back_end"] }));
		expect(replaced.tags).toEqual(["back-end"]);
		expect(tags(db, thread.id)).toEqual(["back-end"]);
		const cleared = chronicle.write((given) => updateThread(given, thread.id, { tags: [] }));
		expect(cleared.tags).toEqual([]);
		expect(tags(db, thread.id)).toEqual([]);
		expect(row(db, thread.id)).toMatchObject({ title: "new title" });
	});

	test("changes the summary on its own", async () => {
		const { chronicle, db } = await memoryChronicle();
		const thread = chronicle.write((given) => createThread(given, input(createProject(given).id, { summary: "first", tags: ["Front End"] })));
		const updated = chronicle.write((given) => updateThread(given, thread.id, { summary: "second" }));
		expect(updated).toMatchObject({ title: thread.title, summary: "second", status: "open", tags: ["front-end"] });
		expect(row(db, thread.id)).toMatchObject({ summary: "second" });
	});

	test("archives and reopens through status", async () => {
		const { chronicle, db } = await memoryChronicle();
		const thread = chronicle.write((given) => createThread(given, input(createProject(given).id)));
		const archived = chronicle.write((given) => updateThread(given, thread.id, { status: "archived" }));
		expect(archived.status).toBe("archived");
		expect(row(db, thread.id)).toMatchObject({ status: "archived" });
		const reopened = chronicle.write((given) => updateThread(given, thread.id, { status: "open" }));
		expect(reopened.status).toBe("open");
		expect(() => chronicle.write((given) => updateThread(given, thread.id, { status: "closed" as "open" }))).toThrow(/not one of open, archived/);
	});

	test("moving a thread takes its entries with it, keeping the project rule", async () => {
		const { chronicle, db } = await memoryChronicle();
		const [first, second] = [createProject(db), createProject(db)];
		const thread = chronicle.write((given) => createThread(given, input(first.id)));
		const inThread = [
			chronicle.write((given) => createEntry(given, { headline: faker.git.commitMessage(), threadId: thread.id })),
			insertEntry(db, { thread_id: thread.id, project_id: first.id }),
		];
		const elsewhere = insertEntry(db, { project_id: second.id });
		const moved = chronicle.write((given) => updateThread(given, thread.id, { projectId: second.id }));
		expect(moved.projectId).toBe(second.id);
		expect(row(db, thread.id)).toMatchObject({ project_id: second.id });
		for (const entry of inThread) {
			expect(db.prepare("SELECT project_id FROM entries WHERE id = ?").get(entry.id)).toEqual({ project_id: second.id });
		}
		expect(db.prepare("SELECT project_id FROM entries WHERE id = ?").get(elsewhere.id)).toEqual({ project_id: second.id });
		expect(broken(db)).toEqual([]);
	});

	test("an archived thread cannot move its entries unless reopened in the same call", async () => {
		const { chronicle, db } = await memoryChronicle();
		const [first, second] = [createProject(db), createProject(db)];
		const thread = chronicle.write((given) => createThread(given, input(first.id)));
		const entry = chronicle.write((given) => createEntry(given, { headline: faker.git.commitMessage(), threadId: thread.id }));
		chronicle.write((given) => updateThread(given, thread.id, { status: "archived" }));
		expect(() => chronicle.write((given) => updateThread(given, thread.id, { projectId: second.id }))).toThrow(/archived.*same call/);
		expect(row(db, thread.id)).toMatchObject({ project_id: first.id, status: "archived" });
		expect(db.prepare("SELECT project_id FROM entries WHERE id = ?").get(entry.id)).toEqual({ project_id: first.id });
		const moved = chronicle.write((given) => updateThread(given, thread.id, { status: "open", projectId: second.id }));
		expect(moved).toMatchObject({ status: "open", projectId: second.id });
		expect(db.prepare("SELECT project_id FROM entries WHERE id = ?").get(entry.id)).toEqual({ project_id: second.id });
		expect(broken(db)).toEqual([]);
	});

	test("refuses unknown projects, none, unknown threads and blank text", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = chronicle.write((given) => createThread(given, input(project.id)));
		expect(() => chronicle.write((given) => updateThread(given, thread.id, { projectId: 999 }))).toThrow(/no project with id 999/);
		expect(() => chronicle.write((given) => updateThread(given, thread.id, { projectId: null }))).toThrow(/cannot be null/);
		expect(() => chronicle.write((given) => updateThread(given, 999, { title: "x" }))).toThrow(/no thread with id 999/);
		expect(() => chronicle.write((given) => updateThread(given, thread.id, { title: "\n" }))).toThrow(/title must not be blank/);
		expect(row(db, thread.id)).toMatchObject({ project_id: project.id, title: thread.title });
	});

	test("a no-op update says so", async () => {
		const { chronicle, db } = await memoryChronicle();
		const thread = chronicle.write((given) => createThread(given, input(createProject(given).id, { tags: ["Front End"] })));
		const bad = (changes: ThreadChanges) => () => chronicle.write((given) => updateThread(given, thread.id, changes));
		expect(bad({})).toThrow(/changes nothing/);
		expect(bad({ title: thread.title })).toThrow(/changes nothing/);
		expect(bad({ status: "open" })).toThrow(/changes nothing/);
		expect(bad({ tags: ["front-end"] })).toThrow(/changes nothing/);
		expect(bad({ projectId: thread.projectId })).toThrow(/changes nothing/);
		expect(tags(db, thread.id)).toEqual(["front-end"]);
	});

	test("handles normalisation errors on update without losing tags", async () => {
		const { chronicle, db } = await memoryChronicle();
		const thread = chronicle.write((given) => createThread(given, input(createProject(given).id, { tags: ["Front End"] })));
		expect(() => chronicle.write((given) => updateThread(given, thread.id, { title: "new", tags: ["日本 api"] }))).toThrow(/cannot hold/);
		expect(row(db, thread.id)).toMatchObject({ title: thread.title });
		expect(tags(db, thread.id)).toEqual(["front-end"]);
	});

	test("returns a plain record, and the caller's transaction undoes a failure halfway", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = chronicle.write((given) => createThread(given, input(project.id)));
		expect(thread).not.toHaveProperty("next");
		expect(Array.isArray(thread.tags)).toBe(true);
		expect(() =>
			chronicle.write((given) => {
				createThread(given, input(project.id));
				updateThread(given, 999, { title: "stop" });
			}),
		).toThrow(/no thread with id 999/);
		expect(count(db)).toBe(1);
		expect(() => chronicle.read((given) => createThread(given, input(project.id)))).toThrow(/readonly/);
		expect(count(db)).toBe(1);
	});
});

test("an archived thread can still be edited and reopened", async () => {
	const { chronicle, db } = await memoryChronicle();
	const thread = insertThread(db);
	chronicle.write((given) => updateThread(given, Number(thread.id), { status: "archived" }));
	const edited = chronicle.write((given) => updateThread(given, Number(thread.id), { title: "edited", tags: ["UI"] }));
	expect(edited).toMatchObject({ title: "edited", status: "archived", tags: ["ui"] });
	expect(row(db, thread.id)).toMatchObject({ title: "edited", status: "archived" });
});

describe("mergeThreads", () => {
	test("moves the entries, joins the tags and removes the emptied thread", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const [from, into] = [["old-tag", "shared"], ["shared"]].map((wanted) =>
			chronicle.write((given) => createThread(given, input(project.id, { tags: wanted }))),
		);
		const entry = insertEntry(db, { thread_id: from!.id, project_id: project.id });

		const merged = chronicle.write((given) => mergeThreads(given, from!.id, into!.id));

		expect(merged.tags).toEqual(["old-tag", "shared"]);
		const moved = db.prepare("SELECT thread_id, updated_at FROM entries WHERE id = ?").get(entry.id)!;
		expect(moved.thread_id).toBe(into!.id);
		expect(String(moved.updated_at) > String(entry.updated_at)).toBe(true);
		expect(row(db, from!.id)).toBeUndefined();
		expect(tags(db, from!.id)).toEqual([]);
		expect(db.prepare("SELECT rowid FROM thread_search").all()).toEqual([{ rowid: into!.id }]);
		expect(broken(db)).toEqual([]);
	});

	test.each([
		["into itself", /into itself/, () => ({})],
		["across projects", /project/, (other: number) => ({ into: { project_id: other } })],
		["from an archived thread", /archived/, () => ({ from: { status: "archived" } })],
		["into an archived thread", /archived/, () => ({ into: { status: "archived" } })],
	])("refuses %s and changes nothing", async (name, message, setup) => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const overrides: { from?: Record<string, string>; into?: Record<string, string | number> } = setup(createProject(db).id);
		const from = insertThread(db, { project_id: project.id, ...overrides.from });
		const into = name === "into itself" ? from : insertThread(db, { project_id: project.id, ...overrides.into });
		const threads = count(db);

		expect(() => chronicle.write((given) => mergeThreads(given, from.id, into.id))).toThrow(message);
		expect(count(db)).toBe(threads);
	});
});
