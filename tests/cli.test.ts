import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { faker } from "@faker-js/faker";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { main } from "../src/cli/main.ts";
import { connect, temporaryDir } from "./helpers/databases.ts";
import { createEntry, createProject, createThread } from "./helpers/factories.ts";

const TODAY = "2026-12-30";
let dir: string;

beforeEach(() => {
	dir = temporaryDir();
	vi.stubEnv("CHRONICLER_DIR", dir);
	// Noon UTC, so that the local day is the same in any zone the tests run in.
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T12:00:00Z`) });
	return () => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	};
});

interface Options {
	/** Whether there is a terminal to ask in. */
	terminal?: boolean;
	/** Whether it can be seen there, if that differs. */
	visible?: boolean;
	/** What is answered when asked; undefined is Ctrl-C or the end of input. */
	answer?: (question: string) => string | undefined;
}

async function chronicle(args: string[], { terminal = true, visible = terminal, answer = () => undefined }: Options = {}) {
	let out = "";
	let err = "";
	const code = await main(args, {
		input: { isTTY: terminal },
		output: { isTTY: visible, write: (text: string) => (out += text) },
		error: { write: (text: string) => (err += text) },
		ask: async (question) => answer(question),
		cwd: dir,
	});
	return { code, out, err };
}

/** The database of a chronicle that the command line has created. */
async function database() {
	await chronicle(["projects"]);
	return connect(path.join(dir, "chronicle.db"));
}

function fileIn(folder: string, name: string): string {
	const file = path.join(folder, name);
	fs.writeFileSync(file, faker.lorem.paragraph());
	return file;
}

test("the launcher runs from under node_modules through a symlink, without warnings", () => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const modules = path.join(temporaryDir(), "node_modules");
	const installed = path.join(modules, "pi-chronicler");
	for (const part of ["bin", "src", "migrations", "package.json", "SCHEMA.md"]) {
		fs.cpSync(path.join(root, part), path.join(installed, part), { recursive: true });
	}
	const link = path.join(modules, ".bin", "chronicle");
	fs.mkdirSync(path.dirname(link));
	fs.symlinkSync(path.join(installed, "bin", "chronicle.js"), link);
	const run = (...args: string[]) =>
		execFileSync(process.execPath, [link, ...args], { env: { ...process.env, CHRONICLER_DIR: dir }, encoding: "utf8", stdio: "pipe" });

	const headline = faker.git.commitMessage();
	run("add", headline);
	expect(run("entries")).toContain(headline);
	// Only the two expected warnings are hidden.
	const warn = 'process.once("beforeExit", () => { process.emitWarning("invented trouble"); process.emitWarning("another feature", "ExperimentalWarning"); })';
	const stderrOf = (...node: string[]) =>
		spawnSync(process.execPath, [...node, link, "entries"], { env: { ...process.env, CHRONICLER_DIR: dir }, encoding: "utf8" }).stderr;
	expect(stderrOf()).toBe("");
	const stderr = stderrOf("--import", `data:text/javascript,${encodeURIComponent(warn)}`);
	expect(stderr).toContain("invented trouble");
	expect(stderr).toContain("another feature");
});

describe("reading", () => {
	test("entries lists today's, marks private ones, and --all lists every day", async () => {
		const db = await database();
		const project = createProject(db, { private: 1 });
		createEntry(db, { headline: "Today's secret", local_date: TODAY, project_id: project.id });
		createEntry(db, { headline: "Old news", local_date: "2026-01-05" });

		const today = await chronicle(["entries"]);
		expect(today.out).toContain("Today's secret");
		expect(today.out).toContain("[private]");
		expect(today.out).not.toContain("Old news");
		expect((await chronicle(["entries", "--all"])).out).toContain("Old news");
	});

	test("control characters in stored text are spelled out, also in JSON", async () => {
		const db = await database();
		const thread = createThread(db, { title: "a\u001b]0;title\u0007b" });
		createEntry(db, {
			headline: "one\nforged\u009b2J",
			detail: "first\r\nsecond\u001b[31m",
			local_date: TODAY,
			thread_id: thread.id,
			project_id: thread.project_id!,
		});

		for (const args of [["entries"], ["entries", "--json"], ["threads"], ["show", "1"], ["show", "1", "--json"]]) {
			const { out } = await chronicle(args);
			expect(out).not.toMatch(/[\u001b\u0007\u009b\r]/);
		}
		const { out } = await chronicle(["show", "1"]);
		expect(out).toContain("one\\x0aforged\\x9b2J");
		expect(out).toContain("detail: first\n    second\\x1b[31m");
	});

	test("a command group alone lists its commands", async () => {
		expect((await chronicle(["thread"])).out).toContain("thread archive");
	});

	test("core messages are reworded for the command line", async () => {
		for (const args of [["add", "x", "--project", "9"], ["project", "edit", "9", "--name", "y"], ["entries", "--project", "9"]]) {
			expect((await chronicle(args)).err).toContain('"chronicle projects"');
		}
		(await database()).prepare("INSERT INTO migrations (name, ran_at) VALUES ('9999_invented', '')").run();
		const { err } = await chronicle(["entries"]);
		expect(err).toContain("older");
		expect(err).not.toContain("/reload");
	});

	test("what is asked wrongly is one line on stderr and creates nothing", async () => {
		for (const args of [["nonsense"], ["show"], ["show", "x"], ["entries", "--all", "--day", TODAY], ["entries", "--limit", "0"]]) {
			const { code, err } = await chronicle(args);
			expect(code).toBe(1);
			expect(err).toMatch(/^chronicle: [^\n]+\n$/);
		}
		expect(fs.readdirSync(dir)).toEqual([]);
	});
});

describe("add", () => {
	test("adds the entry and says which old files could not be deleted", async () => {
		const stuck = "assets/2026/12/1-00000009.txt";
		(await database()).prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(stuck);
		fs.mkdirSync(path.join(dir, stuck), { recursive: true }); // A folder cannot be unlinked.

		const { code, out, err } = await chronicle(["add", "Invented work"]);
		expect(code).toBe(0);
		expect(out).toContain("Invented work");
		expect(err).toContain("1-00000009.txt");
	});

	test("logs the user's entry with its links and files", async () => {
		const file = fileIn(dir, "note.txt");
		const added = await chronicle(["add", "Wrote the invented report", "--file", "note.txt", "--link", "url:https://example.test/a", "--json"]);
		const entry = JSON.parse(added.out);

		expect(entry).toMatchObject({ headline: "Wrote the invented report", localDate: TODAY, links: [{ kind: "url", target: "https://example.test/a" }] });
		expect(fs.readFileSync(entry.assets[0].file, "utf8")).toBe(fs.readFileSync(file, "utf8"));
		expect((await database()).prepare("SELECT source FROM entries").get()).toEqual({ source: "user" });
	});

	test("adds nothing if a file cannot be attached", async () => {
		const { code, err } = await chronicle(["add", "Lost work", "--file", "absent.txt"]);

		expect(code).toBe(1);
		expect(err).toContain("does not exist");
		expect((await chronicle(["entries"])).out).not.toContain("Lost work");
	});

	test("says how to reopen an archived thread in the command line's words", async () => {
		const thread = createThread(await database(), { status: "archived" });

		const { err } = await chronicle(["add", "More work", "--thread", String(thread.id)]);
		expect(err).toContain(`chronicle thread reopen ${thread.id}`);
		expect(err).not.toContain("updateThread");
	});
});

describe("deleting", () => {
	async function entryWithFile() {
		const added = await chronicle(["add", "Invented work", "--file", fileIn(dir, "shot.png"), "--json"]);
		return JSON.parse(added.out) as { id: number; assets: { id: number; file: string }[] };
	}
	const exists = async (id: number) => (await chronicle(["show", String(id)])).code === 0;

	test("refuses without a terminal, and does not ask", async () => {
		const { id, assets } = await entryWithFile();

		for (const args of [["delete", "entry", String(id)], ["delete", "asset", String(assets[0]!.id)]]) {
			for (const without of [{ terminal: false }, { visible: false }]) {
				const { code, err } = await chronicle(args, { ...without, answer: () => "y" });
				expect(code).toBe(1);
				expect(err).toContain("no terminal");
			}
		}
		expect(fs.existsSync(assets[0]!.file)).toBe(true);
	});

	test.each([undefined, "", "n", "yess"])("keeps everything when the answer is %j", async (reply) => {
		const { id, assets } = await entryWithFile();

		const { out } = await chronicle(["delete", "entry", String(id)], { answer: () => reply });
		expect(out).toContain("Nothing was deleted.");
		expect(await exists(id)).toBe(true);
		expect(fs.existsSync(assets[0]!.file)).toBe(true);
	});

	test("on yes deletes what it showed, files too", async () => {
		const { id, assets } = await entryWithFile();

		const { code, out } = await chronicle(["delete", "entry", String(id)], { answer: () => "y" });
		expect(code).toBe(0);
		expect(out).toContain("Invented work");
		expect(out).toContain(assets[0]!.file);
		expect(await exists(id)).toBe(false);
		expect(fs.existsSync(assets[0]!.file)).toBe(false);
	});

	test("deletes one asset and keeps its entry", async () => {
		const { id, assets } = await entryWithFile();

		await chronicle(["delete", "asset", String(assets[0]!.id)], { answer: () => "yes" });
		expect(await exists(id)).toBe(true);
		expect(fs.existsSync(assets[0]!.file)).toBe(false);
	});

	test("refuses if the entry changed while the question was open", async () => {
		const { id, assets } = await entryWithFile();
		const db = await database();

		const { code, err } = await chronicle(["delete", "entry", String(id)], {
			answer: () => {
				db.prepare("UPDATE entries SET headline = 'Something else' WHERE id = ?").run(id);
				return "y";
			},
		});
		expect(code).toBe(1);
		expect(err).toContain("changed");
		expect(await exists(id)).toBe(true);
		expect(fs.existsSync(assets[0]!.file)).toBe(true);
	});
});

test("what delete and clean show before asking has no raw control characters", async () => {
	const db = await database();
	const { id } = createEntry(db, { headline: "bad\u001b[31m" });
	const month = path.join(dir, "assets", "2026", "12");
	fs.mkdirSync(month, { recursive: true });
	fileIn(month, "1-00000001.txt");
	// The name of an orphan is our own, so only the folder's can carry one.
	const odd = `${dir}\u001b`;
	fs.renameSync(dir, odd);
	onTestFinished(() => fs.renameSync(odd, dir));
	vi.stubEnv("CHRONICLER_DIR", odd);

	for (const args of [["delete", "entry", String(id)], ["clean"]]) {
		const { out } = await chronicle(args, { answer: () => "n" });
		expect(out).toContain("\\x1b");
		expect(out).not.toContain("\u001b");
	}
});

describe("changing", () => {
	test("archives and reopens a thread", async () => {
		const thread = createThread(await database());
		const status = async () => JSON.parse((await chronicle(["threads", "--json"])).out)[0].status;

		await chronicle(["thread", "archive", String(thread.id)]);
		expect(await status()).toBe("archived");
		expect((await chronicle(["thread", "archive", String(thread.id)])).err).toContain("already like that");
		await chronicle(["thread", "reopen", String(thread.id)]);
		expect(await status()).toBe("open");
	});

	test("moves a thread with its entries, saying when that stops them being private", async () => {
		const db = await database();
		const secret = createProject(db, { private: 1 });
		const open = createProject(db);
		const thread = createThread(db, { project_id: secret.id });
		createEntry(db, { thread_id: thread.id, project_id: secret.id });
		const move = (project: number) => chronicle(["thread", "move", String(thread.id), String(project)]);

		const { out } = await move(open.id);
		expect(out).toContain(`from project ${secret.id} to project ${open.id}`);
		expect(out).toContain("no longer private");
		expect(db.prepare("SELECT project_id FROM entries").get()).toEqual({ project_id: open.id });
		expect((await move(secret.id)).out).not.toContain("private unless");
		expect((await move(secret.id)).err).toContain("already like that");

		await chronicle(["thread", "archive", String(thread.id)]);
		expect((await move(open.id)).err).toContain(`chronicle thread reopen ${thread.id}`);
	});

	test("project edit changes the project and its aliases, or nothing at all", async () => {
		const { id } = createProject(await database(), { private: 1 });
		const project = async () => JSON.parse((await chronicle(["projects", "--json"])).out)[0];

		await chronicle(["project", "edit", String(id), "--name", "Invented", "--no-private", "--add-alias", "name:old one"]);
		expect(await project()).toMatchObject({ name: "Invented", private: false, aliases: [{ kind: "name", value: "old one" }] });

		const refused = await chronicle(["project", "edit", String(id), "--name", "Other", "--remove-alias", "name:absent"]);
		expect(refused.code).toBe(1);
		expect((await project()).name).toBe("Invented");

		await chronicle(["project", "edit", String(id), "--remove-alias", "name:old one"]);
		expect((await project()).aliases).toEqual([]);
	});
});

describe("clean", () => {
	function orphan(name: string): string {
		const folder = path.join(dir, "assets", "2026", "12");
		fs.mkdirSync(folder, { recursive: true });
		return fileIn(folder, name);
	}

	test("deletes after a yes what it listed, except what has been claimed since", async () => {
		const { id } = JSON.parse((await chronicle(["add", "Invented work", "--json"])).out);
		const unused = orphan("1-00000001.txt");
		const claimed = orphan("1-00000002.txt");
		const db = await database();
		let later = "";

		const { code, out } = await chronicle(["clean"], {
			answer: () => {
				db.prepare("INSERT INTO assets (entry_id, type, path, caption) VALUES (?, 'text', ?, '')").run(id, "assets/2026/12/1-00000002.txt");
				later = orphan("1-00000003.txt");
				return "y";
			},
		});

		expect(code).toBe(0);
		expect(out).toContain(unused);
		expect(out).toContain("no longer an unused file");
		expect([unused, claimed, later].map((file) => fs.existsSync(file))).toEqual([false, true, true]);
	});

	test("does not list anything while another session is writing", { timeout: 20_000 }, async () => {
		const db = await database();
		db.exec("BEGIN IMMEDIATE");
		const attaching = orphan("1-00000001.txt");

		const { code, out, err } = await chronicle(["clean"], { answer: () => "y" });
		db.exec("ROLLBACK");

		expect(code).toBe(1);
		expect(err).toContain("busy");
		expect(out).not.toContain(attaching);
	});

	test("keeps files without a yes, and refuses without a terminal", async () => {
		await database();
		const unused = orphan("1-00000001.txt");

		expect((await chronicle(["clean"], { answer: () => "" })).out).toContain("Nothing was deleted.");
		expect((await chronicle(["clean"], { terminal: false, answer: () => "y" })).code).toBe(1);
		expect(fs.existsSync(unused)).toBe(true);
	});
});

describe("thread merge", () => {
	async function twoThreads() {
		const db = await database();
		const from = createThread(db);
		const into = createThread(db, { project_id: from.project_id! });
		createEntry(db, { headline: "Invented step", thread_id: from.id, project_id: from.project_id! });
		const titles = () => db.prepare("SELECT title FROM threads ORDER BY id").all().map((row) => row.title);
		return { db, from, into, titles, args: ["thread", "merge", String(from.id), String(into.id)] };
	}

	test("shows what moves and merges only on a yes in a terminal", async () => {
		const { into, titles, args } = await twoThreads();

		expect((await chronicle(args, { terminal: false, answer: () => "y" })).code).toBe(1);
		expect((await chronicle(args, { answer: () => "" })).out).toContain("Invented step");
		expect(titles()).toHaveLength(2);

		await chronicle(args, { answer: () => "y" });
		expect(titles()).toEqual([into.title]);
	});

	test("refuses if a thread gained an entry while the question was open", async () => {
		const { db, from, titles, args } = await twoThreads();

		const { code, err } = await chronicle(args, {
			answer: () => {
				createEntry(db, { thread_id: from.id, project_id: from.project_id! });
				return "y";
			},
		});
		expect(code).toBe(1);
		expect(err).toContain("changed");
		expect(titles()).toHaveLength(2);
	});

	test("spells out control characters in what it shows", async () => {
		const { db, from, args } = await twoThreads();
		db.prepare("UPDATE threads SET title = ? WHERE id = ?").run("from\u001b[2J", from.id);
		db.prepare("UPDATE entries SET headline = ?").run("bad\u009b31m");

		const { out } = await chronicle(args, { answer: () => "n" });
		expect(out).toContain("from\\x1b");
		expect(out).toContain("bad\\x9b");
		expect(out).not.toMatch(/[\u001b\u009b]/);
	});

	test("points to thread move between projects, without asking", async () => {
		const db = await database();
		const [from, into] = [createThread(db), createThread(db)];

		const { err, out } = await chronicle(["thread", "merge", String(from.id), String(into.id)], { answer: () => "y" });
		expect(err).toContain("chronicle thread move");
		expect(out).toBe("");
	});
});
