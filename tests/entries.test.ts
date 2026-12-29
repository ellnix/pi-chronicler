import { faker } from "@faker-js/faker";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { createEntry, updateEntry, type CreateEntryInput, type EntryChanges } from "../src/core/entries.ts";
import { createThread, updateThread, type CreateThreadInput } from "../src/core/threads.ts";
import { localDay } from "../src/core/time.ts";
import { memoryChronicle } from "./helpers/databases.ts";
import { createEntry as insertEntry, createProject, createThread as insertThread } from "./helpers/factories.ts";

const at = (timeZone: string, now: string) => ({ timeZone, now: new Date(now) });
const input = (overrides: Partial<CreateEntryInput> = {}): CreateEntryInput => ({ headline: faker.git.commitMessage(), ...overrides });
const newThread = (projectId: number, overrides: Partial<CreateThreadInput> = {}): CreateThreadInput => ({ projectId, title: faker.hacker.phrase(), ...overrides });
const row = (db: DatabaseSync, id: number) => db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
const links = (db: DatabaseSync, id: number) =>
	db.prepare("SELECT kind, target FROM links WHERE entry_id = ? ORDER BY kind, target").all(id);
const count = (db: DatabaseSync) => db.prepare("SELECT count(*) AS n FROM entries").get()?.n;
const broken = (db: DatabaseSync) => db.prepare("PRAGMA foreign_key_check").all();

const auckland = at("Pacific/Auckland", "2026-06-02T00:00:00Z");
const losAngeles = at("America/Los_Angeles", "2026-06-01T05:00:00Z");
const newYork = at("America/New_York", "2026-11-02T12:00:00Z");

describe("createEntry", () => {
	test("defaults to now, done, agent and the user's local day, ahead of UTC", async () => {
		const { chronicle, db } = await memoryChronicle();
		const clock = at("Pacific/Auckland", "2026-06-01T13:00:00Z"); // local 2026-06-02 01:00
		const entry = chronicle.write((given) => createEntry(given, input(), clock));
		expect(entry).toMatchObject({
			status: "done",
			source: "agent",
			private: false,
			projectId: null,
			threadId: null,
			startedOn: "2026-06-02",
			localDate: "2026-06-02",
			happenedAt: "2026-06-01T13:00:00Z",
			loggedAt: "2026-06-01T13:00:00Z",
			updatedAt: "2026-06-01T13:00:00Z",
			sessionId: null,
			links: [],
		});
		expect(row(db, entry.id)).toMatchObject({ local_date: "2026-06-02", started_on: "2026-06-02", happened_at: "2026-06-01T13:00:00Z" });
		expect(localDay(entry.happenedAt, clock)).toBe("2026-06-02");
	});

	test("late-night work behind UTC belongs to the earlier local day", async () => {
		const { chronicle, db } = await memoryChronicle();
		const entry = chronicle.write((given) => createEntry(given, input(), losAngeles)); // local 2026-05-31 22:00
		expect(entry).toMatchObject({ startedOn: "2026-05-31", localDate: "2026-05-31", happenedAt: "2026-06-01T05:00:00Z" });
		expect(row(db, entry.id)).toMatchObject({ local_date: "2026-05-31", happened_at: "2026-06-01T05:00:00Z" });
		expect(localDay(entry.happenedAt, losAngeles)).toBe("2026-05-31");
	});

	test("an explicit local day and time becomes UTC", async () => {
		const { chronicle, db } = await memoryChronicle();
		const entry = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01T22:30" }), auckland));
		expect(entry).toMatchObject({
			startedOn: "2026-06-01",
			localDate: "2026-06-01",
			happenedAt: "2026-06-01T10:30:00Z",
		});
		expect(row(db, entry.id)).toMatchObject({ happened_at: "2026-06-01T10:30:00Z", local_date: "2026-06-01" });
		expect(localDay(entry.happenedAt, auckland)).toBe("2026-06-01");
	});

	test("a bare past day uses local noon and reads back as that day", async () => {
		const { chronicle, db } = await memoryChronicle();
		const entry = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01" }), auckland));
		expect(entry).toMatchObject({ startedOn: "2026-06-01", localDate: "2026-06-01", happenedAt: "2026-06-01T00:00:00Z" });
		expect(localDay(entry.happenedAt, auckland)).toBe("2026-06-01");
		expect(row(db, entry.id)).toMatchObject({ happened_at: "2026-06-01T00:00:00Z" });
	});

	test("a bare today is now", async () => {
		const { chronicle } = await memoryChronicle();
		const entry = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-05-31" }), losAngeles));
		expect(entry).toMatchObject({ localDate: "2026-05-31", happenedAt: "2026-06-01T05:00:00Z" });
	});

	test("a skipped local time shifts forward, a repeated one takes the first occurrence", async () => {
		const { chronicle, db } = await memoryChronicle();
		const worked = (value: string, clock = newYork) => chronicle.write((given) => createEntry(given, input({ workedAt: value }), clock));
		const gap = worked("2026-03-08T02:30"); // 02:00 -> 03:00
		const repeat = worked("2026-11-01T01:30"); // 01:30 happens twice
		const springDay = worked("2026-03-08");
		const midnightGap = worked("2026-09-06T00:30", at("America/Santiago", "2026-10-01T00:00:00Z"));
		expect(gap).toMatchObject({ happenedAt: "2026-03-08T07:30:00Z", localDate: "2026-03-08" }); // local 03:30
		expect(repeat).toMatchObject({ happenedAt: "2026-11-01T05:30:00Z", localDate: "2026-11-01" }); // local 01:30 EDT
		expect(springDay).toMatchObject({ happenedAt: "2026-03-08T16:00:00Z", localDate: "2026-03-08" });
		expect(midnightGap).toMatchObject({ happenedAt: "2026-09-06T04:30:00Z", localDate: "2026-09-06" }); // local 01:30
		expect(broken(db)).toEqual([]);
	});

	test.each(["0999-01-01", "0001-01-01"])("resolves an old calendar year: %s", async (workedAt) => {
		const { chronicle, db } = await memoryChronicle();
		const clock = at("UTC", "2026-01-01T00:00:00Z");
		const entry = chronicle.write((given) => createEntry(given, input({ workedAt }), clock));
		expect(entry).toMatchObject({ startedOn: workedAt, localDate: workedAt, happenedAt: `${workedAt}T12:00:00Z` });
		expect(row(db, entry.id)).toMatchObject({ happened_at: `${workedAt}T12:00:00Z` });
	});

	test("rejects a local time later than now, on create and update", async () => {
		const { chronicle, db } = await memoryChronicle();
		expect(() => chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-02T23:59" }), auckland))).toThrow(/later than now/);
		const created = chronicle.write((given) => createEntry(given, input(), auckland));
		expect(() =>
			chronicle.write((given) => updateEntry(given, created.id, { workedAt: "2026-06-02T23:59", headline: "x" }, auckland)),
		).toThrow(/later than now/);
		expect(row(db, created.id)).toMatchObject({ headline: created.headline, happened_at: created.happenedAt });
		expect(count(db)).toBe(1);
	});

	test("validates links before writing, even if the caller catches inside write()", async () => {
		const { chronicle, db } = await memoryChronicle();
		chronicle.write((given) => {
			try {
				createEntry(given, input({ links: [{ kind: "tweet" as "url", target: "x" }] }), auckland);
			} catch (error) {
				expect(String(error)).toMatch(/Link kind "tweet"/);
			}
		});
		expect(count(db)).toBe(0);
		expect(db.prepare("SELECT count(*) AS n FROM links").get()?.n).toBe(0);
	});

	test("Etc/Unknown, given as a zone, means UTC too", async () => {
		const { chronicle } = await memoryChronicle();
		const entry = chronicle.write((given) =>
			createEntry(given, input({ workedAt: "2026-06-01T13:00" }), { timeZone: "Etc/Unknown", now: new Date("2026-06-02T00:00:00Z") }),
		);
		expect(entry).toMatchObject({ localDate: "2026-06-01", happenedAt: "2026-06-01T13:00:00Z" });
	});

	test("an empty POSIX TZ means UTC", async () => {
		const { chronicle } = await memoryChronicle();
		const before = process.env.TZ;
		process.env.TZ = "";
		try {
			const entry = chronicle.write((given) => createEntry(given, input()));
			expect(entry.localDate).toBe(entry.happenedAt.slice(0, 10));
			const update = chronicle.write((given) => updateEntry(given, entry.id, { headline: "still writable" }));
			expect(update.headline).toBe("still writable");
		} finally {
			if (before === undefined) delete process.env.TZ;
			else process.env.TZ = before;
		}
	});

	test("a whole day skipped by the clock says so", async () => {
		const { chronicle, db } = await memoryChronicle();
		const apia = at("Pacific/Apia", "2026-01-01T00:00:00Z");
		expect(() => chronicle.write((given) => createEntry(given, input({ workedAt: "2011-12-30" }), apia))).toThrow(/clock change puts it on/);
		expect(count(db)).toBe(0);
	});

	test.each<[string, RegExp]>([
		["2026-06-03", /in the future/],
		["2026-02-30", /is not a calendar day/],
		["2026-6-1", /is not a local day/],
		["yesterday", /is not a local day/],
		["2026-06-01T24:00", /is not a local time/],
		["2026-06-01T12:60", /is not a local time/],
		["2026-06-01T12:00:00Z", /is not a local day/],
		["2026-06-01T12:00:60", /is not a local time/],
	])("rejects %s without writing", async (workedAt, message) => {
		const { chronicle, db } = await memoryChronicle();
		expect(() => chronicle.write((given) => createEntry(given, input({ workedAt }), auckland))).toThrow(message);
		expect(count(db)).toBe(0);
	});

	test("spans days when told where work began, and refuses a start after the work", async () => {
		const { chronicle, db } = await memoryChronicle();
		const entry = chronicle.write((given) => createEntry(given, input({ startedOn: "2026-05-30", workedAt: "2026-06-01" }), auckland));
		expect(entry).toMatchObject({ startedOn: "2026-05-30", localDate: "2026-06-01" });
		expect(row(db, entry.id)).toMatchObject({ started_on: "2026-05-30", local_date: "2026-06-01" });
		expect(() => chronicle.write((given) => createEntry(given, input({ startedOn: "2026-06-02", workedAt: "2026-06-01" }), auckland))).toThrow(/after the day worked/);
		expect(() => chronicle.write((given) => createEntry(given, input({ startedOn: "2026-02-30" }), auckland))).toThrow(/calendar day|local day/);
		expect(() => chronicle.write((given) => createEntry(given, input({ startedOn: "2026-06-03" }), auckland))).toThrow(/in the future/);
		expect(count(db)).toBe(1);
	});

	test("stores every field given, as parameters rather than SQL", async () => {
		const { chronicle, db } = await memoryChronicle();
		const headline = "Fix ' OR 1=1 --";
		const target = "x'); DROP TABLE entries; --";
		const entry = chronicle.write((given) =>
			createEntry(given, {
				headline,
				why: "because ' it mattered",
				detail: "a \"quoted\" detail",
				status: "in_progress",
				source: "user",
				private: true,
				sessionId: "session ' one",
				links: [{ kind: "commit", target }, { kind: "pr", target: "42" }],
			}, auckland),
		);
		expect(entry).toMatchObject({ status: "in_progress", source: "user", private: true, sessionId: "session ' one" });
		expect(row(db, entry.id)).toMatchObject({ headline, private: 1, why: "because ' it mattered" });
		expect(links(db, entry.id)).toEqual([{ kind: "commit", target }, { kind: "pr", target: "42" }]);
		expect(db.prepare("SELECT count(*) AS n FROM entries").get()?.n).toBe(1);
	});

	test("refuses bad enums, blank text and bad links", async () => {
		const { chronicle, db } = await memoryChronicle();
		const bad = (overrides: Partial<CreateEntryInput>) => () => chronicle.write((given) => createEntry(given, input(overrides), auckland));
		expect(bad({ status: "finished" as "done" })).toThrow(/status "finished" is not one of/);
		expect(bad({ source: "robot" as "agent" })).toThrow(/source "robot" is not one of/);
		expect(bad({ private: 1 as unknown as boolean })).toThrow(/private must be true or false/);
		expect(bad({ headline: " \n " })).toThrow(/headline must not be blank/);
		expect(bad({ links: [{ kind: "tweet" as "url", target: "x" }] })).toThrow(/Link kind "tweet" is not one of/);
		expect(bad({ links: [{ kind: "url", target: "\n" }] })).toThrow(/needs a target/);
		expect(count(db)).toBe(0);
	});

	test("the default clock is the system's", async () => {
		const { chronicle } = await memoryChronicle();
		const entry = chronicle.write((given) => createEntry(given, input()));
		expect(entry.localDate).toBe(localDay(entry.happenedAt));
		expect(Math.abs(Date.parse(entry.happenedAt) - Date.now())).toBeLessThan(5_000);
		expect(entry.happenedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
	});
});

describe("threads and projects", () => {
	test("an entry in a thread takes its project, and a different one says so", async () => {
		const { chronicle, db } = await memoryChronicle();
		const other = createProject(db);
		const thread = chronicle.write((given) => createThread(given, newThread(other.id)));
		const entry = chronicle.write((given) => createEntry(given, input({ threadId: thread.id }), auckland));
		expect(entry).toMatchObject({ threadId: thread.id, projectId: thread.projectId });
		expect(row(db, entry.id)).toMatchObject({ thread_id: thread.id, project_id: thread.projectId });
		expect(() => chronicle.write((given) => createEntry(given, input({ threadId: thread.id, projectId: createProject(given).id }), auckland))).toThrow(
			/must be in its project/,
		);
		expect(count(db)).toBe(1);
		expect(broken(db)).toEqual([]);
	});

	test("one-off work may be in a project or in none", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const inProject = chronicle.write((given) => createEntry(given, input({ projectId: project.id }), auckland));
		const inNone = chronicle.write((given) => createEntry(given, input(), auckland));
		expect(row(db, inProject.id)).toMatchObject({ project_id: project.id, thread_id: null });
		expect(row(db, inNone.id)).toMatchObject({ project_id: null, thread_id: null });
		expect(() => chronicle.write((given) => createEntry(given, input({ projectId: 999 }), auckland))).toThrow(/no project with id 999/);
		expect(() => chronicle.write((given) => createEntry(given, input({ threadId: 999 }), auckland))).toThrow(/no thread with id 999/);
		expect(count(db)).toBe(2);
	});

	test("moving an entry to another thread follows that thread's project", async () => {
		const { chronicle, db } = await memoryChronicle();
		const [first, second] = [createProject(db), createProject(db)];
		const [a, b] = [insertThread(db, { project_id: first.id }), insertThread(db, { project_id: second.id })];
		const entry = chronicle.write((given) => createEntry(given, input({ threadId: a.id }), auckland));
		const moved = chronicle.write((given) => updateEntry(given, entry.id, { threadId: Number(b.id) }));
		expect(moved).toMatchObject({ threadId: b.id, projectId: second.id });
		expect(row(db, entry.id)).toMatchObject({ thread_id: b.id, project_id: second.id });
		expect(broken(db)).toEqual([]);

		const cleared = chronicle.write((given) => updateEntry(given, entry.id, { threadId: null }));
		expect(cleared).toMatchObject({ threadId: null, projectId: second.id });
		const projectless = chronicle.write((given) => updateEntry(given, entry.id, { projectId: null }));
		expect(projectless).toMatchObject({ threadId: null, projectId: null });
	});

	test("a mismatch on update says so, and undefined keeps the thread", async () => {
		const { chronicle, db } = await memoryChronicle();
		const [first, second] = [createProject(db), createProject(db)];
		const [a, b] = [insertThread(db, { project_id: first.id }), insertThread(db, { project_id: second.id })];
		const entry = chronicle.write((given) => createEntry(given, input({ threadId: a.id }), auckland));
		const kept = chronicle.write((given) => updateEntry(given, entry.id, { headline: faker.git.commitMessage() }));
		expect(kept).toMatchObject({ threadId: a.id, projectId: first.id });
		expect(() => chronicle.write((given) => updateEntry(given, entry.id, { projectId: second.id }))).toThrow(/must be in its project/);
		expect(() => chronicle.write((given) => updateEntry(given, entry.id, { threadId: Number(b.id), projectId: first.id }))).toThrow(/must be in its project/);
		expect(() => chronicle.write((given) => updateEntry(given, entry.id, { threadId: null, projectId: 999 }))).toThrow(/no project with id 999/);
		expect(row(db, entry.id)).toMatchObject({ thread_id: a.id, project_id: first.id });
	});
});

describe("archived threads", () => {
	test("writing to one says to reopen it or start another", async () => {
		const { chronicle, db } = await memoryChronicle();
		const thread = chronicle.write((given) => createThread(given, newThread(createProject(given).id)));
		chronicle.write((given) => updateThread(given, thread.id, { status: "archived" }));
		expect(() => chronicle.write((given) => createEntry(given, input({ threadId: thread.id }), auckland))).toThrow(/archived.*Reopen it|Reopen it/);
		expect(count(db)).toBe(0);
	});

	test("blocks updates, links, and moves in and out until reopened", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const [archived, open] = [insertThread(db, { project_id: project.id }), insertThread(db, { project_id: project.id })];
		const inside = chronicle.write((given) =>
			createEntry(given, input({ threadId: Number(archived.id), projectId: project.id }), auckland),
		);
		const outside = chronicle.write((given) => createEntry(given, input({ threadId: Number(open.id), projectId: project.id }), auckland));
		chronicle.write((given) => updateThread(given, Number(archived.id), { status: "archived" }));
		const blocked = (changes: EntryChanges, id = Number(inside.id)) => () => chronicle.write((given) => updateEntry(given, id, changes));
		expect(blocked({ headline: "reworded" })).toThrow(/archived/);
		expect(blocked({ links: [{ kind: "url", target: "https://example.test" }] })).toThrow(/archived/);
		expect(blocked({ threadId: null })).toThrow(/archived/);
		expect(blocked({ threadId: Number(archived.id) }, Number(outside.id))).toThrow(/archived/);
		expect(row(db, inside.id)).toMatchObject({ headline: inside.headline, thread_id: archived.id });
		expect(links(db, inside.id)).toEqual([]);
		expect(row(db, outside.id)).toMatchObject({ thread_id: open.id });

		chronicle.write((given) => updateThread(given, Number(archived.id), { status: "open" }));
		const reworded = chronicle.write((given) => updateEntry(given, inside.id, { headline: "reworded" }));
		expect(reworded.headline).toBe("reworded");
	});
});

describe("updateEntry", () => {
	test("wording, status and links alone keep every date, but move updated_at", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input(), at("Pacific/Auckland", "2026-06-01T13:00:00Z")));
		const reword = chronicle.write((given) => updateEntry(given, created.id, { headline: "reworded" }, at("Pacific/Auckland", "2026-06-03T04:00:00Z")));
		expect(reword).toMatchObject({
			headline: "reworded",
			startedOn: created.startedOn,
			localDate: created.localDate,
			happenedAt: created.happenedAt,
			loggedAt: created.loggedAt,
			updatedAt: "2026-06-03T04:00:00Z",
		});
		const status = chronicle.write((given) => updateEntry(given, created.id, { status: "abandoned" }, at("Pacific/Auckland", "2026-06-03T05:00:00Z")));
		expect(status).toMatchObject({ status: "abandoned", happenedAt: created.happenedAt, localDate: created.localDate, updatedAt: "2026-06-03T05:00:00Z" });
		const linked = chronicle.write((given) =>
			updateEntry(given, created.id, { links: [{ kind: "pr", target: "7" }] }, at("Pacific/Auckland", "2026-06-03T06:00:00Z")),
		);
		expect(linked).toMatchObject({ happenedAt: created.happenedAt, localDate: created.localDate, updatedAt: "2026-06-03T06:00:00Z" });
		expect(row(db, created.id)).toMatchObject({ logged_at: created.loggedAt, happened_at: created.happenedAt });
	});

	test("only the fields given change, including the optional ones", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ why: "because", detail: "first" }), auckland));
		const update = chronicle.write((given) =>
			updateEntry(given, created.id, { why: null, detail: "second", private: true, source: "user", status: "reverted" }, auckland),
		);
		expect(update).toMatchObject({
			headline: created.headline,
			why: null,
			detail: "second",
			private: true,
			source: "user",
			status: "reverted",
			startedOn: created.startedOn,
			localDate: created.localDate,
			happenedAt: created.happenedAt,
			loggedAt: created.loggedAt,
		});
		expect(row(db, created.id)).toMatchObject({ why: null, detail: "second", private: 1, source: "user", status: "reverted" });
	});

	test("updated_at changes even with a held clock; logged_at never does", async () => {
		const { chronicle } = await memoryChronicle();
		const fixed = at("UTC", "2026-06-01T13:00:00Z");
		const created = chronicle.write((given) => createEntry(given, input(), fixed));
		const first = chronicle.write((given) => updateEntry(given, created.id, { headline: "one" }, fixed));
		const second = chronicle.write((given) => updateEntry(given, created.id, { headline: "two" }, fixed));
		expect(first.updatedAt).not.toBe(created.updatedAt);
		expect(second.updatedAt).not.toBe(first.updatedAt);
		expect([created, first, second].map((entry) => entry.loggedAt)).toEqual([created.loggedAt, created.loggedAt, created.loggedAt]);
	});

	test("later work moves happened_at and local_date, never started_on or logged_at", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01T22:00" }), auckland));
		const later = chronicle.write((given) =>
			updateEntry(given, created.id, { workedAt: "2026-06-03T01:30" }, at("Pacific/Auckland", "2026-06-04T00:00:00Z")),
		);
		expect(later).toMatchObject({
			startedOn: "2026-06-01",
			localDate: "2026-06-03",
			happenedAt: "2026-06-02T13:30:00Z",
			loggedAt: created.loggedAt,
		});
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-06-01", local_date: "2026-06-03", happened_at: "2026-06-02T13:30:00Z" });
		expect(localDay(later.happenedAt, auckland)).toBe("2026-06-03");
	});

	test("a bare day on the stored local_date means more work that day", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01T22:00" }), auckland));
		const more = chronicle.write((given) => updateEntry(given, created.id, { workedAt: "2026-06-01", headline: "more" }, auckland));
		expect(more).toMatchObject({ headline: "more", happenedAt: created.happenedAt, localDate: created.localDate });
		expect(more.notice).toMatch(/Dates were left at/);
		expect(() => chronicle.write((given) => updateEntry(given, created.id, { workedAt: "2026-06-01" }, auckland))).toThrow(/changes nothing/);
		expect(row(db, created.id)).toMatchObject({ happened_at: created.happenedAt, local_date: created.localDate });
	});

	test("an earlier explicit date is not silently dropped", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01T22:00" }), auckland));
		const update = chronicle.write((given) => updateEntry(given, created.id, { workedAt: "2026-05-31T23:00", headline: "noted" }, auckland));
		expect(update.headline).toBe("noted");
		expect(update.notice).toMatch(/Dates were left at/);
		expect(row(db, created.id)).toMatchObject({ happened_at: created.happenedAt, local_date: created.localDate, started_on: created.startedOn });
		expect(broken(db)).toEqual([]);
	});

	test("westward travel never moves local_date back, nor below started_on", async () => {
		const { chronicle, db } = await memoryChronicle();
		const tokyo = at("Asia/Tokyo", "2026-06-03T00:00:00Z");
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-02T00:30" }), tokyo));
		expect(created).toMatchObject({ startedOn: "2026-06-02", localDate: "2026-06-02", happenedAt: "2026-06-01T15:30:00Z" });
		const travel = at("America/Los_Angeles", "2026-06-02T02:00:00Z"); // local 2026-06-01 19:00
		const wording = chronicle.write((given) => updateEntry(given, created.id, { headline: "travelled" }, travel));
		expect(wording).toMatchObject({ happenedAt: created.happenedAt, localDate: created.localDate, startedOn: created.startedOn });
		// The clock travelled back before logged_at; updated_at still moves forward.
		expect(wording.updatedAt).toBe("2026-06-03T00:00:01Z");
		const dated = chronicle.write((given) => updateEntry(given, created.id, { workedAt: "2026-06-01", detail: "west" }, travel));
		expect(dated).toMatchObject({ detail: "west", happenedAt: created.happenedAt, localDate: created.localDate });
		expect(dated.notice).toMatch(/Dates were left at/);
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-06-02", local_date: "2026-06-02" });
		expect(broken(db)).toEqual([]);
	});

	test("a later instant on an earlier local day never moves local_date back", async () => {
		const { chronicle, db } = await memoryChronicle();
		const tokyo = at("Asia/Tokyo", "2026-06-03T00:00:00Z");
		const created = chronicle.write((given) =>
			createEntry(given, input({ startedOn: "2026-05-30", workedAt: "2026-06-02T00:30" }), tokyo),
		);
		expect(created).toMatchObject({ startedOn: "2026-05-30", localDate: "2026-06-02", happenedAt: "2026-06-01T15:30:00Z" });
		const travel = at("America/Los_Angeles", "2026-06-02T02:00:00Z");
		// 09:00 PDT is 16:00Z, after the stored 15:30Z, but on an earlier local day.
		const update = chronicle.write((given) =>
			updateEntry(given, created.id, { workedAt: "2026-06-01T09:00", headline: "dated travel" }, travel),
		);
		expect(update).toMatchObject({ headline: "dated travel", happenedAt: created.happenedAt, localDate: created.localDate });
		expect(update.notice).toMatch(/Dates were left at/);
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-05-30", local_date: "2026-06-02", happened_at: "2026-06-01T15:30:00Z" });
	});

	test("a repeated hour resolving before stored work leaves dates alone", async () => {
		const { chronicle, db } = await memoryChronicle();
		const existing = insertEntry(db, {
			started_on: "2026-11-01",
			local_date: "2026-11-01",
			happened_at: "2026-11-01T06:30:00Z", // local 01:30 EST, the second occurrence
			logged_at: "2026-11-01T06:30:00Z",
			updated_at: "2026-11-01T06:30:00Z",
		});
		const update = chronicle.write((given) => updateEntry(given, existing.id, { workedAt: "2026-11-01T01:30", headline: "again" }, newYork));
		expect(update.headline).toBe("again");
		expect(update.notice).toMatch(/Dates were left at/);
		expect(row(db, existing.id)).toMatchObject({ happened_at: "2026-11-01T06:30:00Z", local_date: "2026-11-01" });
	});

	test("links are added, never replaced, and duplicates change nothing", async () => {
		const { chronicle, db } = await memoryChronicle();
		const first = { kind: "commit" as const, target: "abc" };
		const second = { kind: "pr" as const, target: "1" };
		const third = { kind: "url" as const, target: "https://example.test" };
		const created = chronicle.write((given) => createEntry(given, input({ links: [first, second] }), auckland));
		const added = chronicle.write((given) => updateEntry(given, created.id, { links: [second, second, third] }));
		expect(added.links).toEqual([first, second, third]);
		expect(links(db, created.id)).toEqual([first, second, third]);
		expect(() => chronicle.write((given) => updateEntry(given, created.id, { links: [second] }))).toThrow(/changes nothing/);
	});

	test("unknown ids and no-op updates say so", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input(), auckland));
		expect(() => chronicle.write((given) => updateEntry(given, 999, { headline: "x" }))).toThrow(/no entry with id 999/);
		expect(() => chronicle.write((given) => updateEntry(given, created.id, {}))).toThrow(/changes nothing/);
		expect(() => chronicle.write((given) => updateEntry(given, created.id, { headline: created.headline }))).toThrow(/changes nothing/);
		expect(row(db, created.id)).toMatchObject({ updated_at: created.updatedAt });
	});

	test("returns a plain record, and the caller's transaction undoes a failure halfway", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input(), auckland));
		expect(created).not.toHaveProperty("next");
		const updated = chronicle.write((given) => updateEntry(given, created.id, { headline: "changed" }));
		expect(updated).not.toHaveProperty("next");
		expect(Array.isArray(updated.links)).toBe(true);
		expect(() =>
			chronicle.write((given) => {
				updateEntry(given, created.id, { headline: "halfway" });
				updateEntry(given, created.id, { links: [{ kind: "nope" as "url", target: "x" }] });
			}),
		).toThrow(/Link kind "nope"/);
		expect(row(db, created.id)).toMatchObject({ headline: "changed" });
		expect(() => chronicle.read((given) => createEntry(given, input(), auckland))).toThrow(/readonly/);
		expect(count(db)).toBe(1);
	});
});

describe("correctDates", () => {
	const lateAuckland = at("Pacific/Auckland", "2026-06-05T00:00:00Z"); // local noon on 2026-06-05

	test("sets both dates exactly, earlier or later, and leaves the rest alone", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) =>
			createEntry(given, input({ startedOn: "2026-05-30", workedAt: "2026-06-02T10:00", status: "in_progress" }), lateAuckland),
		);
		const earlier = chronicle.write((given) =>
			updateEntry(given, created.id, { correctDates: { startedOn: "2026-05-28", workedAt: "2026-06-01T23:30" } }, lateAuckland),
		);
		expect(earlier).toMatchObject({
			startedOn: "2026-05-28",
			localDate: "2026-06-01",
			happenedAt: "2026-06-01T11:30:00Z",
			loggedAt: created.loggedAt,
			status: "in_progress",
		});
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-05-28", local_date: "2026-06-01", happened_at: "2026-06-01T11:30:00Z" });
		const later = chronicle.write((given) =>
			updateEntry(given, created.id, { correctDates: { startedOn: "2026-05-29", workedAt: "2026-06-03T09:00" } }, lateAuckland),
		);
		expect(later).toMatchObject({ startedOn: "2026-05-29", localDate: "2026-06-03", happenedAt: "2026-06-02T21:00:00Z" });
		expect(later.updatedAt).not.toBe(created.updatedAt);
		expect(broken(db)).toEqual([]);
	});

	test("startedOn alone keeps the recorded time", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-02T10:00" }), lateAuckland));
		const corrected = chronicle.write((given) => updateEntry(given, created.id, { correctDates: { startedOn: "2026-05-27" } }, lateAuckland));
		expect(corrected).toMatchObject({ startedOn: "2026-05-27", localDate: created.localDate, happenedAt: created.happenedAt });
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-05-27", happened_at: created.happenedAt });
	});

	test("a bare day on the stored local_date does not change the recorded time", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01T22:30" }), auckland));
		const withStart = chronicle.write((given) =>
			updateEntry(given, created.id, { correctDates: { startedOn: "2026-05-31", workedAt: "2026-06-01" } }, auckland),
		);
		expect(withStart).toMatchObject({ startedOn: "2026-05-31", localDate: "2026-06-01", happenedAt: created.happenedAt });
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-05-31", happened_at: "2026-06-01T10:30:00Z" });
		const worded = chronicle.write((given) =>
			updateEntry(given, created.id, { correctDates: { workedAt: "2026-06-01" }, headline: "reworded" }, auckland),
		);
		expect(worded).toMatchObject({ headline: "reworded", happenedAt: created.happenedAt, localDate: "2026-06-01" });
		expect(() => chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-06-01" } }, auckland))).toThrow(
			/changes nothing/,
		);
	});

	test("only workedAt before the recorded start moves both dates of a one-day entry", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-02T10:00" }), lateAuckland));
		expect(created).toMatchObject({ startedOn: "2026-06-02", localDate: "2026-06-02" });
		const corrected = chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-05-30" } }, lateAuckland));
		expect(corrected).toMatchObject({ startedOn: "2026-05-30", localDate: "2026-05-30", happenedAt: "2026-05-30T00:00:00Z" });
		expect(localDay(corrected.happenedAt, lateAuckland)).toBe("2026-05-30");
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-05-30", local_date: "2026-05-30" });
		expect(broken(db)).toEqual([]);
	});

	test("only workedAt before the start of days-spanning work asks for startedOn", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) =>
			createEntry(given, input({ startedOn: "2026-05-30", workedAt: "2026-06-02T10:00" }), lateAuckland),
		);
		expect(() => chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-05-29" } }, lateAuckland))).toThrow(
			/before started_on 2026-05-30.*2026-05-30 to 2026-06-02.*Give correctDates.startedOn/,
		);
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-05-30", local_date: "2026-06-02", happened_at: created.happenedAt });
		expect(broken(db)).toEqual([]);
		const fixed = chronicle.write((given) =>
			updateEntry(given, created.id, { correctDates: { startedOn: "2026-05-28", workedAt: "2026-05-29" } }, lateAuckland),
		);
		expect(fixed).toMatchObject({ startedOn: "2026-05-28", localDate: "2026-05-29", happenedAt: "2026-05-29T00:00:00Z" });
		expect(broken(db)).toEqual([]);
	});

	test("correcting to a later day keeps started_on for spanning work, moves both for one day", async () => {
		const { chronicle } = await memoryChronicle();
		const spanning = chronicle.write((given) =>
			createEntry(given, input({ startedOn: "2026-05-30", workedAt: "2026-06-01T10:00" }), lateAuckland),
		);
		const oneDay = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01T10:00" }), lateAuckland));
		const correct = (id: number) =>
			chronicle.write((given) => updateEntry(given, id, { correctDates: { workedAt: "2026-06-03T09:00" } }, lateAuckland));
		expect(correct(spanning.id)).toMatchObject({ startedOn: "2026-05-30", localDate: "2026-06-03", happenedAt: "2026-06-02T21:00:00Z" });
		expect(correct(oneDay.id)).toMatchObject({ startedOn: "2026-06-03", localDate: "2026-06-03", happenedAt: "2026-06-02T21:00:00Z" });
	});

	test("refuses correctDates together with workedAt, and an empty correction", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-02T10:00" }), lateAuckland));
		expect(() =>
			chronicle.write((given) => updateEntry(given, created.id, { workedAt: "2026-06-04", correctDates: { workedAt: "2026-06-01" } }, lateAuckland)),
		).toThrow(/give one or the other, not both/);
		expect(() => chronicle.write((given) => updateEntry(given, created.id, { correctDates: {} }, lateAuckland))).toThrow(/correctDates is empty/);
		expect(row(db, created.id)).toMatchObject({ updated_at: created.updatedAt, local_date: "2026-06-02" });
	});

	test.each<[Record<string, string>, RegExp]>([
		[{ workedAt: "2026-06-06" }, /in the future/],
		[{ workedAt: "2026-06-05T23:59" }, /later than now/],
		[{ workedAt: "2026-02-30" }, /is not a calendar day/],
		[{ workedAt: "2026-06-01T24:00" }, /is not a local time/],
		[{ workedAt: "yesterday" }, /is not a local day/],
		[{ startedOn: "2026-13-01" }, /calendar day|local day/],
		[{ startedOn: "2026-06-06" }, /in the future/],
		[{ startedOn: "2026-06-03" }, /after the day worked/],
	])("validates %o like creation", async (correctDates, message) => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-02T10:00" }), lateAuckland));
		expect(() => chronicle.write((given) => updateEntry(given, created.id, { correctDates }, lateAuckland))).toThrow(message);
		expect(row(db, created.id)).toMatchObject({ started_on: "2026-06-02", local_date: "2026-06-02", happened_at: created.happenedAt });
		expect(broken(db)).toEqual([]);
	});

	test("an archived thread refuses a correction until reopened", async () => {
		const { chronicle, db } = await memoryChronicle();
		const project = createProject(db);
		const thread = insertThread(db, { project_id: project.id });
		const created = chronicle.write((given) =>
			createEntry(given, input({ threadId: Number(thread.id), projectId: project.id, workedAt: "2026-06-02T10:00" }), lateAuckland),
		);
		chronicle.write((given) => updateThread(given, Number(thread.id), { status: "archived" }));
		expect(() =>
			chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-06-01" } }, lateAuckland)),
		).toThrow(/archived/);
		expect(row(db, created.id)).toMatchObject({ local_date: "2026-06-02", happened_at: created.happenedAt });
		chronicle.write((given) => updateThread(given, Number(thread.id), { status: "open" }));
		const fixed = chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-06-01" } }, lateAuckland));
		expect(fixed).toMatchObject({ startedOn: "2026-06-01", localDate: "2026-06-01" });
	});

	test("a correction across a daylight-saving change", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-03-08T02:30" }), newYork));
		expect(created).toMatchObject({ startedOn: "2026-03-08", localDate: "2026-03-08", happenedAt: "2026-03-08T07:30:00Z" });
		const earlier = chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-03-07T01:30" } }, newYork));
		expect(earlier).toMatchObject({ startedOn: "2026-03-07", localDate: "2026-03-07", happenedAt: "2026-03-07T06:30:00Z" });
		expect(localDay(earlier.happenedAt, newYork)).toBe("2026-03-07");
		const back = chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-03-08T02:30" } }, newYork));
		expect(back).toMatchObject({ startedOn: "2026-03-08", localDate: "2026-03-08", happenedAt: "2026-03-08T07:30:00Z" });
		expect(broken(db)).toEqual([]);
	});

	test("a correction in a zone ahead of UTC follows the local day", async () => {
		const { chronicle, db } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-01T22:30" }), auckland));
		const corrected = chronicle.write((given) => updateEntry(given, created.id, { correctDates: { workedAt: "2026-06-02T00:30" } }, auckland));
		expect(corrected).toMatchObject({ startedOn: "2026-06-02", localDate: "2026-06-02", happenedAt: "2026-06-01T12:30:00Z" });
		expect(localDay(corrected.happenedAt, auckland)).toBe("2026-06-02");
		expect(row(db, corrected.id)).toMatchObject({ local_date: "2026-06-02", happened_at: "2026-06-01T12:30:00Z" });
	});

	test("the notice for a date that looked like later work points to correctDates", async () => {
		const { chronicle } = await memoryChronicle();
		const created = chronicle.write((given) => createEntry(given, input({ workedAt: "2026-06-02T10:00" }), lateAuckland));
		const update = chronicle.write((given) => updateEntry(given, created.id, { workedAt: "2026-06-01T23:00", headline: "noted" }, lateAuckland));
		expect(update.notice).toMatch(/Dates were left at.*correctDates.*startedOn/);
		expect(update).toMatchObject({ happenedAt: created.happenedAt, localDate: created.localDate });
	});
});
