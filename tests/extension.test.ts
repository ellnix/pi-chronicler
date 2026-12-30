import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { faker } from "@faker-js/faker";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import chronicler from "../src/extension/index.ts";
import { connect, temporaryDir } from "./helpers/databases.ts";
import { createEntry, createProject, createThread, insert } from "./helpers/factories.ts";

interface FakeTool {
	name: string;
	parameters: unknown;
	execute(callId: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<{ content: { text: string }[] }>;
}

const skills = vi.hoisted(() => ({ present: false }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const existsSync = (target: string) => (String(target).endsWith("skills") ? skills.present : actual.existsSync(target));
	return { ...actual, existsSync };
});

const TODAY = "2026-12-30";
let dir: string;

beforeEach(() => {
	dir = temporaryDir();
	vi.stubEnv("CHRONICLER_DIR", dir);
	vi.stubEnv("QM_CHILD", undefined);
	// Noon UTC, so that the local day is the same in any zone the tests run in.
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T12:00:00Z`) });
	return () => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	};
});

/** A pi that records what is registered and fires events at it. */
function fakePi() {
	const tools = new Map<string, FakeTool>();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const pi = {
		registerTool: (tool: FakeTool) => tools.set(tool.name, tool),
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
	};
	return { pi: pi as unknown as ExtensionAPI, tools, handlers };
}

/** One session of the extension, in its own folder. */
async function session(options: { cwd?: string; id?: string; hasUI?: boolean; start?: boolean } = {}) {
	const { pi, tools, handlers } = fakePi();
	chronicler(pi);
	const notices: [string, string][] = [];
	const ctx = {
		cwd: options.cwd ?? temporaryDir(),
		hasUI: options.hasUI ?? true,
		ui: { notify: (message: string, level: string) => notices.push([level, message]) },
		sessionManager: { getSessionId: () => options.id ?? "session-a" },
	};
	const fire = async (name: string, event: object = {}) => {
		let last: unknown;
		for (const handler of handlers.get(name) ?? []) last = await handler(event, ctx);
		return last;
	};
	onTestFinished(() => void fire("session_shutdown"));
	if (options.start ?? true) await fire("session_start");

	/** As pi does: arguments are coerced and checked against the schema, then the tool runs. */
	const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
		const tool = tools.get(name) as FakeTool;
		const params = validateToolArguments(tool as never, { type: "toolCall", id: "1", name, arguments: structuredClone(args) } as never);
		const result = await tool.execute("1", params, undefined, undefined, ctx);
		return result.content[0]!.text;
	};
	const context = async () => {
		const sections: Record<string, string> = {};
		await fire("before_agent_start", { systemPromptOptions: { sections } });
		return sections.chronicler;
	};
	return { tools, handlers, ctx, fire, call, context, notices };
}

function database() {
	return connect(path.join(dir, "chronicle.db"));
}

function count(table: string): number {
	return Number(database().prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
}

function row(table: string, id: number) {
	return database().prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
}

function file(folder: string, name: string, content: string = faker.lorem.sentence()): string {
	const target = path.join(folder, name);
	fs.writeFileSync(target, content);
	return target;
}

function assetFiles(): string[] {
	const assets = path.join(dir, "assets");
	if (!fs.existsSync(assets)) return [];
	return fs.readdirSync(assets, { recursive: true, withFileTypes: true }).filter((found) => found.isFile()).map((found) => found.name);
}

const oneOff = () => ({ headline: faker.git.commitMessage(), thread: "none", project: "none" });

describe("registration", () => {
	test("gives a main session four tools", async () => {
		const { tools } = await session();
		expect([...tools.keys()].sort()).toEqual(["chronicle_delete", "chronicle_log", "chronicle_search", "chronicle_thread"]);
	});

	test("gives a quartermaster crew member nothing", () => {
		vi.stubEnv("QM_CHILD", "1");
		const { pi, tools, handlers } = fakePi();
		chronicler(pi);
		expect(tools.size + handlers.size).toBe(0);
	});

	test("supplies the skills folder only once it exists", async () => {
		const { fire } = await session();
		expect(await fire("resources_discover")).toBeUndefined();
		skills.present = true;
		onTestFinished(() => void (skills.present = false));
		expect(await fire("resources_discover")).toEqual({ skillPaths: [path.resolve(import.meta.dirname, "..", "skills")] });
	});

	test.each([
		["chronicle_search", { find: "entries", kind: "threads" }],
		["chronicle_search", {}],
		["chronicle_search", { find: "entries", limit: 51 }],
		["chronicle_log", { ...oneOff(), date: TODAY }],
		["chronicle_log", { headline: "x", thread: { title: "x", tag: "y" }, project: 1 }],
		["chronicle_log", { headline: "x", thread: "none", project: { name: "x", aliases: [{ kind: "name", value: "y", z: 1 }] } }],
		["chronicle_log", { headline: "x", thread: "none", project: "acme" }],
		["chronicle_log", { ...oneOff(), assets: [{ file: "x", title: "y" }] }],
		["chronicle_log", { ...oneOff(), links: [{ kind: "url", target: "x", title: "y" }] }],
		["chronicle_thread", { thread: 1, projectId: 2 }],
		["chronicle_delete", { what: "entry", entry: 1, force: true }],
		["chronicle_delete", { entry: 1 }],
	])("%s refuses %j", async (name, args) => {
		const { call } = await session();
		await expect(call(name, args)).rejects.toThrow("Validation failed");
	});
});

describe("context", () => {
	test("names the project matched through a git remote, with the alias", async () => {
		const cwd = temporaryDir();
		execFileSync("git", ["-C", cwd, "init", "-q"]);
		execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://user:secret@example.com/acme/web.git"]);
		const first = await session();
		await first.call("chronicle_log", {
			headline: "x",
			thread: "none",
			project: { name: "acme web", aliases: [{ kind: "remote", value: "git@example.com:acme/web.git" }] },
		});
		const text = await (await session({ cwd })).context();
		expect(text).toContain('matches project 1 "acme web" through its remote alias example.com/acme/web. That is a default, not a rule');
		expect(text).toContain("today was 2026-12-30 (Wednesday)");
		expect(text).not.toContain("secret");
		expect(text).not.toContain("private");
	});

	test("names the project matched through a folder, and says it is private", async () => {
		const cwd = temporaryDir();
		const first = await session();
		await first.call("chronicle_log", {
			headline: "x",
			thread: "none",
			project: { name: "secret one", private: true, aliases: [{ kind: "path", value: cwd }] },
		});
		const text = await (await session({ cwd })).context();
		expect(text).toContain(`"secret one" (private: ask the user before showing its work to others) through its path alias ${cwd}`);
	});

	test("says when no project matches, and does not ask for logging", async () => {
		const text = await (await session()).context();
		expect(text).toMatch(/No project in the chronicle matches the current directory\.$/);
		expect(text).not.toContain("remote");
		expect(text).not.toMatch(/\blog (it|your|this|the)\b|should|must/i);
	});

	test("names an unmatched remote without its credentials, and a project made with it matches another clone", async () => {
		const clone = (url: string) => {
			const cwd = temporaryDir();
			execFileSync("git", ["-C", cwd, "init", "-q"]);
			execFileSync("git", ["-C", cwd, "remote", "add", "origin", url]);
			return cwd;
		};
		const own = await session({ cwd: clone("https://user:secret@Example.com/Acme/Web.git") });
		const text = await own.context();
		expect(text).toContain(
			"No project in the chronicle matches the current directory, whose git remote is example.com/acme/web. If you create one for it, give that remote as an alias.",
		);
		expect(text).not.toMatch(/secret|user:/);
		await own.call("chronicle_log", {
			headline: "x",
			thread: "none",
			project: { name: "web", aliases: [{ kind: "remote", value: "example.com/acme/web" }] },
		});
		const other = await session({ cwd: clone("git@example.com:acme/web.git") });
		expect(await other.context()).toContain('matches project 1 "web" through its remote alias example.com/acme/web.');
	});

	test("stays as it was at the start of the session", async () => {
		const cwd = temporaryDir();
		const own = await session({ cwd });
		const before = await own.context();
		await own.call("chronicle_log", { headline: "x", thread: "none", project: { name: "p", aliases: [{ kind: "path", value: cwd }] } });
		vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
		expect(await own.context()).toBe(before);
	});

	test("says the project could not be determined when git fails", async () => {
		const cwd = temporaryDir();
		file(cwd, ".git", "gitdir: nowhere\n\0");
		const bin = temporaryDir();
		fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho broken >&2\nexit 1\n", { mode: 0o755 });
		vi.stubEnv("PATH", bin);
		const text = await (await session({ cwd })).context();
		expect(text).toContain("could not be determined: Could not read this folder's git remotes");
		expect(text).not.toContain("No project");
	});

	test("survives a chronicle that cannot be opened, and tries again", async () => {
		const blocked = file(temporaryDir(), "not-a-folder");
		vi.stubEnv("CHRONICLER_DIR", blocked);
		const own = await session();
		expect(await own.context()).toContain("could not be determined");
		expect(own.notices).toEqual([["warning", expect.stringContaining("Could not open the chronicle at")]]);
		await expect(own.call("chronicle_search", { find: "entries" })).rejects.toThrow(`Could not open the chronicle at ${blocked}; nothing was read or written:`);
		vi.stubEnv("CHRONICLER_DIR", dir);
		expect(await own.call("chronicle_search", { find: "entries" })).toContain("0 entries");
	});

	test("closes the database on shutdown", async () => {
		const own = await session();
		await own.fire("session_shutdown");
		expect(fs.existsSync(path.join(dir, "chronicle.db-wal"))).toBe(false);
	});

	test("an outdated session is told to /reload", async () => {
		const own = await session();
		insert(database(), "migrations", { name: "9999_01_01_000000_later", ran_at: "9999-01-01T00:00:00Z" });
		await expect(own.call("chronicle_search", { find: "entries" })).rejects.toThrow("/reload");
		await expect(own.call("chronicle_log", oneOff())).rejects.toThrow("/reload");
	});

	test("retries leftover deletions at the start, and shows what stays", async () => {
		await session();
		insert(database(), "pending_deletions", { path: "assets/elsewhere" });
		const own = await session();
		expect(own.notices).toEqual([["warning", expect.stringContaining("assets/elsewhere")]]);
	});
});

describe("chronicle_log adds", () => {
	test("an entry with a new project, aliases, thread, assets and links", async () => {
		const own = await session({ cwd: temporaryDir(), id: "the-session" });
		file(own.ctx.cwd, "after.png");
		file(own.ctx.cwd, "notes.md");
		const answer = await own.call("chronicle_log", {
			headline: "Checkout rewrite",
			why: "Fewer abandoned carts",
			thread: { title: "Checkout", tags: ["web"] },
			project: { name: "acme web", aliases: [{ kind: "name", value: "shop" }] },
			day: "2026-12-29",
			started: "2026-12-28",
			assets: [{ file: "@after.png", role: "after", caption: "The page" }, { file: "notes.md" }],
			links: [{ kind: "commit", target: "abc123" }],
		});
		expect(answer).toContain('Logged entry 1 "Checkout rewrite": done. 2026-12-28 (Monday) to 2026-12-29 (Tuesday).');
		expect(answer).toContain("project 1 acme web | thread 1 Checkout.");
		expect(answer).toContain('Created project 1 "acme web" (aliases: name shop) and thread 1 "Checkout".');
		expect(answer).toMatch(/asset 1 \| image \| after \| The page \| \/.*\.png\nasset 2 \| text \| \/.*\.md\n/);
		expect(answer).toContain("Today is 2026-12-30 (Wednesday).");
		expect(row("entries", 1)).toMatchObject({ session_id: "the-session", why: "Fewer abandoned carts" });
		expect(own.notices).toEqual([
			["info", 'Logged "Checkout rewrite" in project acme web, thread Checkout, 2 files; created project 1 "acme web" (aliases: name shop) and thread 1 "Checkout"'],
		]);
	});

	test("files given by ~ and absolute paths", async () => {
		const home = temporaryDir();
		vi.stubEnv("HOME", home);
		file(home, "a.txt");
		const { call } = await session();
		await call("chronicle_log", { ...oneOff(), assets: [{ file: "~/a.txt" }, { file: file(temporaryDir(), "b.txt") }] });
		expect(count("assets")).toBe(2);
	});

	test("nothing at all when one file fails", async () => {
		const own = await session();
		file(own.ctx.cwd, "good.txt");
		await expect(
			own.call("chronicle_log", {
				headline: "x",
				thread: { title: "t" },
				project: { name: "p" },
				assets: [{ file: "good.txt" }, { file: "missing.txt" }],
			}),
		).rejects.toThrow(/missing\.txt" does not exist; nothing was attached.*Nothing at all was written.*repeat the whole call/);
		expect([count("projects"), count("threads"), count("entries"), count("assets")]).toEqual([0, 0, 0, 0]);
		expect(assetFiles()).toEqual([]);
		expect(own.notices).toEqual([]);
	});

	test("no project without its aliases", async () => {
		const { call } = await session();
		await expect(
			call("chronicle_log", { headline: "x", thread: "none", project: { name: "p", aliases: [{ kind: "path", value: "relative" }] } }),
		).rejects.toThrow("Path aliases must be absolute");
		expect(count("projects")).toBe(0);
	});

	test.each([
		[{ thread: "none", project: "none" }, "headline is required"],
		[{ headline: "x", project: "none" }, "thread is required"],
		[{ headline: "x", thread: "none" }, "project is required without a thread"],
		[{ headline: "x", thread: { title: "t" } }, "project is required without a thread"],
		[{ headline: "x", thread: { title: "t" }, project: "none" }, "a thread must belong to a project"],
		[{ headline: "x", thread: 1, project: { name: "p" } }, "has its project already"],
		[{ headline: "x", thread: "none", project: "none", change: "edit" }, "change is only for updating"],
		[{ headline: "x", thread: null, project: "none" }, "thread is required"],
	])("refuses %j", async (args, message) => {
		const { call } = await session();
		await expect(call("chronicle_log", args)).rejects.toThrow(message);
		expect(count("entries") + count("projects")).toBe(0);
	});

	test("to an existing thread, which gives the project", async () => {
		const { call } = await session();
		const db = database();
		const thread = createThread(db);
		expect(await call("chronicle_log", { headline: "x", thread: thread.id })).toContain(`thread ${thread.id} ${thread.title}`);
		expect(row("entries", 1)!.project_id).toBe(thread.project_id);
	});

	test("refuses a second open thread of the same title", async () => {
		const { call } = await session();
		const db = database();
		const project = createProject(db);
		const add = () => call("chronicle_log", { headline: "x", project: project.id, thread: { title: "Sync" } });
		const results = await Promise.allSettled([add(), call("chronicle_log", { headline: "y", project: project.id, thread: { title: " sync " } })]);
		expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
		await expect(add()).rejects.toThrow(
			`open thread with that title: thread 1 (last activity ${TODAY}). If this is the same effort, give thread: 1. If it is a new one, archive thread 1 or pick another title.`,
		);
		expect([count("threads"), count("entries")]).toEqual([1, 1]);
		await call("chronicle_log", { headline: "z", project: project.id, thread: { title: "Sync 2" } });
		await call("chronicle_log", { headline: "z", project: createProject(db).id, thread: { title: "Sync" } });
		await call("chronicle_thread", { thread: 1, status: "archived" });
		await add();
		expect(count("threads")).toBe(4);
	});

	test("puts the core's words in terms of the tools", async () => {
		const { call } = await session();
		const thread = createThread(database(), { status: "archived" });
		await expect(call("chronicle_log", { headline: "x", thread: thread.id })).rejects.toThrow(
			`Reopen it with chronicle_thread (thread ${thread.id}, status "open")`,
		);
		createProject(database(), { name: "taken" });
		await expect(call("chronicle_log", { headline: "x", thread: "none", project: { name: "taken" } })).rejects.toThrow(/\(id \d+\)\. Use its id/);
		await expect(call("chronicle_log", { ...oneOff(), started: "2026-12-30", day: "2026-12-29" })).rejects.toThrow("started 2026-12-30 is after");
	});

	test("shows leftover files with the answer too", async () => {
		const own = await session();
		insert(database(), "pending_deletions", { path: "assets/elsewhere" });
		expect(await own.call("chronicle_log", oneOff())).toContain("delete them by hand:\nassets/elsewhere");
		expect(own.notices).toContainEqual(["warning", expect.stringContaining("assets/elsewhere")]);
	});

	test("without a user interface, no notice", async () => {
		const own = await session({ hasUI: false });
		await own.call("chronicle_log", oneOff());
		expect(own.notices).toEqual([]);
	});

	test("succeeds even if the notice fails", async () => {
		const own = await session();
		own.ctx.ui.notify = () => {
			throw new Error("no screen");
		};
		expect(await own.call("chronicle_log", oneOff())).toContain("Logged entry 1");
	});
});

describe("chronicle_log updates", () => {
	async function logged(extra: object = {}) {
		const own = await session();
		await own.call("chronicle_log", { ...oneOff(), headline: "Old work", status: "in_progress", day: "2026-12-28", ...extra });
		return own;
	}

	test.each([
		[{ status: "done" }, "change is required"],
		[{ change: "edit", day: TODAY }, "change=edit keeps the dates"],
		[{ change: "edit", started: TODAY }, "started goes only with"],
		[{ change: "more_work", started: TODAY }, "started goes only with"],
		[{ change: "correct_dates" }, "needs day, started or both"],
		[{ change: "edit" }, "changes nothing"],
		[{ change: "edit", status: "done", thread: { title: "t" } }, "a new thread needs project"],
	])("refuses %j", async (args, message) => {
		const { call } = await logged();
		await expect(call("chronicle_log", { entry: 1, ...args })).rejects.toThrow(message);
		expect(row("entries", 1)).toMatchObject({ status: "in_progress", local_date: "2026-12-28" });
	});

	test("more_work moves the dates to today", async () => {
		const own = await logged();
		const answer = await own.call("chronicle_log", { entry: 1, change: "more_work", status: "done" });
		expect(answer).toContain('Updated entry 1 "Old work": done. Dates moved: now 2026-12-28 (Monday) to 2026-12-30 (Wednesday), was 2026-12-28 (Monday).');
		expect(row("entries", 1)).toMatchObject({ started_on: "2026-12-28", local_date: TODAY });
		expect(own.notices.at(-1)).toEqual(["info", 'Updated "Old work"']);
	});

	test("more_work moves the dates to the day given", async () => {
		const { call } = await logged();
		await call("chronicle_log", { entry: 1, change: "more_work", day: "2026-12-29" });
		expect(row("entries", 1)!.local_date).toBe("2026-12-29");
	});

	test("more_work on an earlier day says first that the dates did not move", async () => {
		const { call } = await logged();
		const answer = await call("chronicle_log", { entry: 1, change: "more_work", day: "2026-12-27", status: "done" });
		expect(answer).toContain("done. Dates NOT moved, still 2026-12-28 (Monday): that is not later work. If the work was done today, repeat with change=more_work and no day.");
		expect(row("entries", 1)).toMatchObject({ status: "done", local_date: "2026-12-28" });
	});

	test("edit keeps the dates and replaces the text", async () => {
		const { call } = await logged({ detail: "first" });
		const answer = await call("chronicle_log", { entry: 1, change: "edit", detail: "second" });
		expect(answer).toContain("Dates still 2026-12-28 (Monday).");
		expect(row("entries", 1)).toMatchObject({ detail: "second", local_date: "2026-12-28" });
	});

	test("shows the text it replaced", async () => {
		const { call } = await logged({ why: "reason", detail: "first\nsecond" });
		const answer = await call("chronicle_log", { entry: 1, change: "edit", detail: "third", why: "reason" });
		expect(answer).toContain("Replaced detail, which was: first\nsecond\n");
		expect(answer).not.toContain("Replaced why");
		expect(answer).not.toContain("Replaced headline");
	});

	test("does not mention text that was empty before", async () => {
		const { call } = await logged();
		expect(await call("chronicle_log", { entry: 1, change: "edit", why: "new", detail: "new" })).not.toContain("Replaced");
	});

	test("says so when the replaced text is too long to show", async () => {
		const { call } = await logged({ why: "short", detail: "x".repeat(50_000) });
		const answer = await call("chronicle_log", { entry: 1, change: "edit", why: "other", detail: "y" });
		expect(answer).toContain("Replaced why, which was: short");
		expect(answer).toContain("Replaced detail; the old text is too long to show here");
		expect(Buffer.byteLength(answer)).toBeLessThan(50_000);
	});

	test("correct_dates sets them", async () => {
		const { call } = await logged();
		await call("chronicle_log", { entry: 1, change: "correct_dates", day: "2026-12-20", started: "2026-12-18" });
		expect(row("entries", 1)).toMatchObject({ started_on: "2026-12-18", local_date: "2026-12-20" });
		await expect(call("chronicle_log", { entry: 1, change: "correct_dates", day: "2026-12-10" })).rejects.toThrow(
			/day is 2026-12-10, before started 2026-12-18.*Give started as well/,
		);
	});

	test("attaches a file alone, also with more_work that moves nothing", async () => {
		const own = await logged();
		file(own.ctx.cwd, "a.txt");
		await own.call("chronicle_log", { entry: 1, change: "edit", assets: [{ file: "a.txt" }] });
		await own.call("chronicle_log", { entry: 1, change: "more_work", day: "2026-12-28", assets: [{ file: "a.txt" }] });
		expect(count("assets")).toBe(2);
	});

	test("changes nothing when a file fails", async () => {
		const own = await logged();
		await expect(own.call("chronicle_log", { entry: 1, change: "more_work", status: "done", assets: [{ file: "no" }] })).rejects.toThrow(
			"Nothing at all was written",
		);
		expect(row("entries", 1)).toMatchObject({ status: "in_progress", local_date: "2026-12-28" });
	});

	test("moves an entry to a new thread and project", async () => {
		const { call } = await logged();
		const answer = await call("chronicle_log", { entry: 1, change: "edit", thread: { title: "t" }, project: { name: "p" } });
		expect(answer).toContain("project 1 p | thread 1 t.");
	});
});

describe("chronicle_search", () => {
	test("shows all of an entry", async () => {
		const own = await session();
		file(own.ctx.cwd, "a.png");
		await own.call("chronicle_log", {
			headline: "Coupons",
			why: "Sales",
			detail: "line one\nline two",
			thread: { title: "Checkout" },
			project: { name: "web", private: true },
			assets: [{ file: "a.png", caption: "Screen" }],
			links: [{ kind: "pr", target: "https://example.com/1" }],
		});
		const answer = await own.call("chronicle_search", { find: "entries" });
		expect(answer).toContain(
			`1 entries.\n- 1 | Coupons | project 1 web | thread 1 Checkout | ${TODAY} | done | private\n  why: Sales\n  detail: line one\n    line two\n  pr: https://example.com/1\n  asset 1 | image | Screen | ${dir}`,
		);
		expect(answer).toContain("Today is 2026-12-30 (Wednesday).");
	});

	test("narrows entries by words, thread, project and overlapping days, newest first", async () => {
		const { call } = await session();
		const db = database();
		const thread = createThread(db);
		const at = (day: string) => `${day}T12:00:00Z`;
		createEntry(db, { headline: "Ünicode Parser", why: null, detail: "fast", local_date: "2026-12-10", started_on: "2026-12-10", happened_at: at("2026-12-10") });
		createEntry(db, {
			headline: "parser long",
			thread_id: thread.id,
			project_id: thread.project_id!,
			started_on: "2026-12-01",
			local_date: "2026-12-20",
			happened_at: at("2026-12-20"),
		});
		const found = async (args: object) => [...(await call("chronicle_search", { find: "entries", ...args })).matchAll(/^- (\d+) \|/gm)].map((m) => Number(m[1]));
		expect(await found({})).toEqual([2, 1]);
		expect(await found({ query: "PARSER ünicode fast" })).toEqual([1]);
		expect(await found({ query: "parser slow%" })).toEqual([]);
		expect(await found({ thread: thread.id })).toEqual([2]);
		expect(await found({ project: thread.project_id })).toEqual([2]);
		expect(await found({ from: "2026-12-05", to: "2026-12-05" })).toEqual([2]);
		expect(await found({ from: "2026-12-10" })).toEqual([2, 1]);
		expect(await found({ to: "2026-11-30" })).toEqual([]);
		expect(await call("chronicle_search", { find: "entries", limit: 1 })).toContain("1 entries (1 more exist).");
		await expect(call("chronicle_search", { find: "entries", from: "2026-12-32" })).rejects.toThrow("not a calendar day");
		await expect(call("chronicle_search", { find: "entries", from: "2026-12-02", to: "2026-12-01" })).rejects.toThrow("is after to");
		await expect(call("chronicle_search", { find: "entries", thread: 99 })).rejects.toThrow("no thread with id 99");
		await expect(call("chronicle_search", { find: "entries", project: 99 })).rejects.toThrow("no project with id 99");
	});

	test("leaves entries out whole, and says which, when they are too long", async () => {
		const { call } = await session();
		const db = database();
		for (let i = 0; i < 4; i++) createEntry(db, { detail: "x".repeat(20_000), happened_at: `2026-12-0${i + 1}T12:00:00Z` });
		const answer = await call("chronicle_search", { find: "entries" });
		expect(Buffer.byteLength(answer)).toBeLessThan(50_000);
		expect(answer).toContain("Too long to show: entries 2, 1.");
		expect(answer.match(/x{20000}/g)).toHaveLength(2);
		createEntry(db, { headline: "small", detail: null, happened_at: "2026-11-01T12:00:00Z" });
		expect(await call("chronicle_search", { find: "entries" })).toContain("| small |");
	});

	test("finds threads and projects", async () => {
		const { call } = await session();
		const db = database();
		const project = createProject(db, { name: "Website", private: 1, description: "The site" });
		insert(db, "project_aliases", { project_id: project.id, kind: "name", value: "www" });
		const thread = createThread(db, { project_id: project.id, title: "Search box", summary: "Faster" });
		createEntry(db, { thread_id: thread.id, project_id: project.id, local_date: "2025-11-02", started_on: "2025-11-02" });
		createThread(db, { project_id: project.id, title: "Other" });
		expect(await call("chronicle_search", { find: "threads", query: "search", project: project.id })).toContain(
			`1 threads.\n- ${thread.id} | Search box | project ${project.id} Website | open | private | last activity 2025-11-02\n  Faster`,
		);
		expect(await call("chronicle_search", { find: "threads", limit: 1 })).toContain("1 threads (more exist).");
		expect(await call("chronicle_search", { find: "projects" })).toContain(
			`1 projects.\n- ${project.id} | Website | private | last activity 2025-11-02\n  The site\n  aliases: name www`,
		);
	});

	test("marks a thread that is archived", async () => {
		const { call } = await session();
		const db = database();
		const thread = createThread(db, { status: "archived", title: "Old" });
		createEntry(db, { thread_id: thread.id, project_id: thread.project_id! });
		expect(await call("chronicle_search", { find: "entries" })).toContain(`thread ${thread.id} Old (archived)`);
	});

	test.each([
		[{ find: "threads", thread: 1 }, "thread"],
		[{ find: "threads", from: TODAY, to: TODAY }, "from, to"],
		[{ find: "projects", project: 1 }, "project"],
	])("refuses %j", async (args, names) => {
		const { call } = await session();
		await expect(call("chronicle_search", args)).rejects.toThrow(`cannot be narrowed by ${names}.`);
	});
});

describe("chronicle_thread", () => {
	test("renames, retags, archives, reopens and moves", async () => {
		const { call } = await session();
		const db = database();
		const thread = createThread(db);
		createEntry(db, { thread_id: thread.id, project_id: thread.project_id! });
		const other = createProject(db, { name: "Other" });
		expect(await call("chronicle_thread", { thread: thread.id, title: "New", summary: "s", tags: ["Front End"], status: "archived" })).toBe(
			`Thread ${thread.id} "New" is archived, tags front-end. It is in project ${thread.project_id} ${row("projects", thread.project_id as number)!.name}.`,
		);
		await expect(call("chronicle_thread", { thread: thread.id, project: other.id })).rejects.toThrow('Give status "open" in the same chronicle_thread call');
		expect(await call("chronicle_thread", { thread: thread.id, status: "open", project: other.id })).toContain(
			`is open, tags front-end. It moved to project ${other.id} Other, with 1 entries.`,
		);
		await expect(call("chronicle_thread", { thread: thread.id })).rejects.toThrow("changes nothing");
		await expect(call("chronicle_thread", { thread: 99, title: "x" })).rejects.toThrow("no thread with id 99");
	});
});

describe("chronicle_thread and privacy", () => {
	test("says when a move leaves a private project", async () => {
		const { call } = await session();
		const db = database();
		const secret = createProject(db, { private: 1 });
		const open = createProject(db);
		const thread = createThread(db, { project_id: secret.id });
		expect(await call("chronicle_thread", { thread: thread.id, project: open.id })).toContain("no longer private");
		expect(await call("chronicle_thread", { thread: thread.id, project: secret.id })).not.toContain("no longer private");
	});
});

describe("chronicle_delete", () => {
	async function withAssets() {
		const own = await session();
		file(own.ctx.cwd, "a.txt");
		file(own.ctx.cwd, "b.txt");
		await own.call("chronicle_log", { ...oneOff(), headline: "Mistake", assets: [{ file: "a.txt" }, { file: "b.txt" }] });
		return own;
	}

	test("deletes one asset, then the entry, of this session", async () => {
		const own = await withAssets();
		expect(await own.call("chronicle_delete", { what: "asset", entry: 1, asset: 1 })).toMatch(
			/^Deleted asset 1 \| text \| .* from entry 1 "Mistake"\.\nThe original files and any backup are untouched\.$/,
		);
		expect([count("entries"), count("assets"), assetFiles().length]).toEqual([1, 1, 1]);
		expect(await own.call("chronicle_delete", { what: "entry", entry: 1 })).toContain('Deleted entry 1 "Mistake" and its 1 asset.');
		expect([count("entries"), count("assets"), assetFiles().length]).toEqual([0, 0, 0]);
		expect(fs.existsSync(path.join(own.ctx.cwd, "a.txt"))).toBe(true);
	});

	test.each([{ what: "entry", entry: 1 }, { what: "asset", entry: 1, asset: 1 }])("refuses another session %j", async (args) => {
		await withAssets();
		const other = await session({ id: "session-b" });
		await expect(other.call("chronicle_delete", args)).rejects.toThrow(
			/logged by another session.*mark the entry reverted.*only the user may delete it, with the chronicler CLI/,
		);
		expect([count("entries"), count("assets")]).toEqual([1, 2]);
	});

	test("refuses an entry with no session", async () => {
		const { call } = await session();
		const entry = createEntry(database(), { session_id: null });
		await expect(call("chronicle_delete", { what: "entry", entry: entry.id })).rejects.toThrow("another session");
	});

	test.each([
		[{ what: "asset", entry: 1 }, "needs asset"],
		[{ what: "asset", entry: 1, asset: null }, "needs asset"],
		[{ what: "entry", entry: 1, asset: 1 }, "takes no asset"],
		[{ what: "asset", entry: 1, asset: 9 }, "has no asset with id 9"],
		[{ what: "entry", entry: 9 }, "no entry with id 9"],
	])("refuses %j", async (args, message) => {
		const { call } = await withAssets();
		await expect(call("chronicle_delete", args)).rejects.toThrow(message);
		expect([count("entries"), count("assets")]).toEqual([1, 2]);
	});

	test("refuses an asset of another entry", async () => {
		const own = await withAssets();
		await own.call("chronicle_log", oneOff());
		await expect(own.call("chronicle_delete", { what: "asset", entry: 2, asset: 1 })).rejects.toThrow("has no asset");
		expect(count("assets")).toBe(2);
	});

	test("shows files it could not delete, to the agent and the user", async () => {
		const own = await withAssets();
		const month = path.join(dir, "assets", "2026", "12");
		fs.chmodSync(month, 0o500);
		onTestFinished(() => void (fs.existsSync(month) && fs.chmodSync(month, 0o700)));
		const answer = await own.call("chronicle_delete", { what: "entry", entry: 1 });
		expect(answer).toContain("Deleted entry 1");
		expect(answer).toContain(`delete them by hand:\n${month}/1-`);
		expect(own.notices.at(-1)).toEqual(["warning", expect.stringContaining(month)]);
	});
});
