import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { faker } from "@faker-js/faker";
import { describe, expect, test, vi, onTestFinished } from "vitest";
import {
	listAssets,
	removeAsset,
	removeEntry,
	retryPendingDeletions,
	writeWithAssets,
	type Asset,
	type AssetActions,
} from "../src/core/assets.ts";
import { openChronicle, Chronicle } from "../src/core/chronicle.ts";
import { createEntry, type CreateEntryInput } from "../src/core/entries.ts";
import { loadMigrations, migrate, type Migration } from "../src/core/migrations.ts";
import { migrationsDir } from "../src/core/paths.ts";
import { createProject } from "../src/core/projects.ts";
import { searchThreads } from "../src/core/search.ts";
import { createThread, updateThread } from "../src/core/threads.ts";
import { connect, temporaryDir } from "./helpers/databases.ts";

const MAX = 10 * 1024 * 1024;
const fsState = vi.hoisted(() => ({ failWrites: false }));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		writeSync: ((...args: unknown[]) => {
			if (fsState.failWrites) {
				const error = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
				error.code = "ENOSPC";
				throw error;
			}
			return (actual.writeSync as (...given: unknown[]) => number)(...args);
		}) as typeof actual.writeSync,
	};
});
const fixedClock = { timeZone: "UTC", now: new Date("2026-06-02T10:00:00Z") };

async function openedChronicle() {
	const dir = temporaryDir();
	const chronicle = await openChronicle({ dir });
	onTestFinished(() => chronicle.close());
	return { chronicle, dir };
}

async function fileChronicle(dir = temporaryDir(), migrations?: Migration[]) {
	const db = connect(path.join(dir, "chronicle.db"));
	const known = migrations ?? (await loadMigrations(migrationsDir));
	migrate(db, known);
	return { chronicle: new Chronicle(db, known), db, dir };
}

function entryInput(overrides: Partial<CreateEntryInput> = {}): CreateEntryInput {
	return { headline: faker.git.commitMessage(), ...overrides };
}

function addEntry(chronicle: Chronicle, overrides: Partial<CreateEntryInput> = {}, clock = fixedClock) {
	return chronicle.write((db) => createEntry(db, entryInput(overrides), clock));
}

function makeFile(name: string, content: string | Buffer = faker.string.alphanumeric(40), mode = 0o644): string {
	const file = path.join(temporaryDir(), name);
	fs.writeFileSync(file, content, { mode });
	fs.chmodSync(file, mode);
	return file;
}

function modeOf(file: string): number {
	return fs.statSync(file).mode & 0o777;
}

function assetFiles(dir: string): string[] {
	const root = path.join(dir, "assets");
	if (!fs.existsSync(root)) return [];
	const found: string[] = [];
	const walk = (folder: string) => {
		for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
			const full = path.join(folder, item.name);
			if (item.isDirectory()) walk(full);
			else found.push(path.relative(root, full).split(path.sep).join("/"));
		}
	};
	walk(root);
	return found.sort();
}

function count(chronicle: Chronicle, table: string): number {
	return Number(chronicle.read((db) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n));
}

function pendingPaths(chronicle: Chronicle): string[] {
	return chronicle.read((db) => db.prepare("SELECT path FROM pending_deletions ORDER BY path").all().map((row) => String(row.path)));
}

describe("attaching", () => {
	test("copies a regular file, records it, leaves the original alone, and keeps private modes", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15T09:00" });
		const content = faker.string.alphanumeric(200);
		const source = makeFile("Screenshot 1.PNG", content, 0o644);

		const { result: asset, undeleted } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: source, caption: "before the fix", role: "before" }),
		);
		expect(undeleted).toEqual([]);
		expect(asset).toMatchObject({
			entryId: entry.id,
			type: "image",
			path: `assets/2025/11/${entry.id}-1.png`,
			caption: "before the fix",
			role: "before",
		});
		expect(asset.file).toBe(path.join(dir, asset.path));
		expect(fs.readFileSync(asset.file)).toEqual(Buffer.from(content));
		expect(fs.readFileSync(source, "utf8")).toBe(content);
		expect(modeOf(source)).toBe(0o644);
		expect(modeOf(asset.file)).toBe(0o600);
		for (const folder of ["assets", "assets/2025", "assets/2025/11"]) {
			expect(modeOf(path.join(dir, folder))).toBe(0o700);
		}
		expect(chronicle.read((db) => db.prepare("SELECT * FROM assets WHERE id = ?").get(asset.id))).toMatchObject({
			entry_id: entry.id,
			type: "image",
			path: asset.path,
			caption: "before the fix",
			role: "before",
		});
		expect(chronicle.read((db) => listAssets(db, entry.id))).toEqual([asset]);
	});

	test("defaults caption to empty and role to null, and tightens existing folders to 0700", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const month = path.join(dir, "assets", "2025", "11");
		fs.mkdirSync(month, { recursive: true, mode: 0o755 });
		for (const folder of [path.join(dir, "assets"), path.join(dir, "assets", "2025"), month]) fs.chmodSync(folder, 0o755);
		const source = makeFile("note.md", "hello");
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: source }));
		expect(asset).toMatchObject({ type: "text", caption: "", role: null, path: `assets/2025/11/${entry.id}-1.md` });
		for (const folder of [path.join(dir, "assets"), path.join(dir, "assets", "2025"), month]) {
			expect(modeOf(folder)).toBe(0o700);
		}
	});

	test("several files on one entry in one write are numbered in order", async () => {
		const { chronicle } = await openedChronicle();
		const files = [
			makeFile("one.png", faker.string.alphanumeric(10)),
			makeFile("two.mp4", faker.string.alphanumeric(11)),
			makeFile("three.txt", faker.string.alphanumeric(12)),
		];
		const { result: attached } = writeWithAssets(chronicle, (db, actions) => {
			const entry = createEntry(db, entryInput({ workedAt: "2025-11-15" }), fixedClock);
			return files.map((file, index) => actions.attach({ entryId: entry.id, file, caption: `file ${index + 1}` }));
		});
		expect(attached.map((asset) => asset.path)).toEqual([
			`assets/2025/11/${attached[0]!.entryId}-1.png`,
			`assets/2025/11/${attached[0]!.entryId}-2.mp4`,
			`assets/2025/11/${attached[0]!.entryId}-3.txt`,
		]);
		expect(attached.map((asset) => asset.type)).toEqual(["image", "video", "text"]);
		expect(attached.every((asset) => fs.existsSync(asset.file))).toBe(true);
		expect(chronicle.read((db) => listAssets(db, attached[0]!.entryId))).toEqual(attached);
	});

	test("uses the extension for the type and sanitises it to a short lowercase word", async () => {
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const longExtension = "x".repeat(240);
		const cases: { name: string; type: string; extension: string | null }[] = [
			{ name: "photo.JPG", type: "image", extension: "jpg" },
			{ name: "clip.MP4", type: "video", extension: "mp4" },
			{ name: "notes.txt", type: "text", extension: "txt" },
			{ name: "manual.pdf", type: "document", extension: "pdf" },
			{ name: "mystery.xyz", type: "document", extension: "xyz" },
			{ name: "my file", type: "document", extension: null },
			{ name: ".env", type: "document", extension: null },
			{ name: "archive.tar.gz", type: "document", extension: "gz" },
			{ name: "trailing.", type: "document", extension: null },
			{ name: "space.p n", type: "document", extension: null },
			{ name: "newline.p\nq", type: "document", extension: null },
			{ name: `long.${longExtension}`, type: "document", extension: null },
		];
		const sources = cases.map((item) => makeFile(item.name, faker.string.alphanumeric(8)));
		const { result: assets } = writeWithAssets(chronicle, (_db, actions) => {
			const attached: Asset[] = [];
			for (const file of sources) attached.push(actions.attach({ entryId: entry.id, file }));
			return attached;
		});
		assets.forEach((asset, index) => {
			const expected = cases[index]!;
			const suffix = expected.extension ? `.${expected.extension}` : "";
			expect(asset.type, expected.name).toBe(expected.type);
			expect(asset.path, expected.name).toBe(`assets/2025/11/${entry.id}-${index + 1}${suffix}`);
			expect(asset.path).not.toContain("\\");
			expect(asset.path).not.toContain("\n");
			expect(asset.path.length).toBeLessThan(100);
		});
	});

	test("accepts exactly 10 MB and refuses one byte more with the size and advice", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const exact = makeFile("exact.bin", Buffer.alloc(MAX, 7));
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: exact }));
		expect(fs.statSync(asset.file).size).toBe(MAX);

		const over = makeFile("over.bin", Buffer.alloc(MAX + 1, 8));
		let message = "";
		try {
			writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: over }));
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain(String(MAX + 1));
		expect(message).toMatch(/10 MB/);
		expect(message).toMatch(/Crop.*compress.*smaller sample/);
		expect(count(chronicle, "assets")).toBe(1);
		expect(assetFiles(dir)).toEqual([asset.path.slice("assets/".length)]);
		expect(fs.existsSync(over)).toBe(true);
	}, 15_000);

	test("refuses missing files, directories, named pipes and devices without blocking or leaving files", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle);
		const missing = path.join(temporaryDir(), "missing.txt");
		const directory = temporaryDir();
		const fifo = path.join(temporaryDir(), "pipe");
		execFileSync("mkfifo", [fifo]);

		const attempts: [string, RegExp][] = [
			[missing, /does not exist/],
			[directory, /directory|regular file/],
			[fifo, /named pipe/],
			["/dev/null", /device|regular file/],
		];
		for (const [file, expected] of attempts) {
			const started = Date.now();
			expect(() => writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file }))).toThrow(expected);
			expect(Date.now() - started).toBeLessThan(1000);
		}
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);
		expect(fs.existsSync(missing)).toBe(false);
		expect(fs.statSync(directory).isDirectory()).toBe(true);
		expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
	});

	test("a failed transaction removes every copied file and leaves no rows", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle);
		const files = [makeFile("a.png"), makeFile("b.txt")];
		expect(() =>
			writeWithAssets(chronicle, (db, actions) => {
				createEntry(db, entryInput(), fixedClock);
				for (const file of files) actions.attach({ entryId: entry.id, file });
				throw new Error("stop the write");
			}),
		).toThrow("stop the write");
		expect(count(chronicle, "assets")).toBe(0);
		expect(count(chronicle, "entries")).toBe(1);
		expect(assetFiles(dir)).toEqual([]);
	});

	test("a failing COMMIT removes the files too", async () => {
		const { chronicle, db, dir } = await fileChronicle();
		const entry = addEntry(chronicle);
		const source = makeFile("commit.png");
		const exec = db.exec.bind(db);
		let commits = 0;
		const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
			if (sql === "COMMIT" && ++commits === 1) throw new Error("disk full on commit");
			return exec(sql);
		});
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => {
				actions.attach({ entryId: entry.id, file: source });
			}),
		).toThrow("disk full on commit");
		spy.mockRestore();
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);
	});

	test("a failed action inside the callback is rolled back by itself and cleans its own file", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const missing = path.join(temporaryDir(), "missing.png");
		const good = makeFile("good.png");
		const { result } = writeWithAssets(chronicle, (_db, actions) => {
			expect(() => actions.attach({ entryId: entry.id, file: missing })).toThrow(/does not exist/);
			expect(() => actions.removeAsset(999)).toThrow(/no asset with id/);
			return actions.attach({ entryId: entry.id, file: good });
		});
		expect(result.path).toBe(`assets/2025/11/${entry.id}-1.png`);
		expect(chronicle.read((db) => listAssets(db, entry.id))).toHaveLength(1);
		expect(assetFiles(dir)).toEqual([`2025/11/${entry.id}-1.png`]);
	});

	test("removes the partial file when writing to disk fails mid-copy", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const source = makeFile("big.bin", Buffer.alloc(200_000, 1));
		fsState.failWrites = true;
		try {
			expect(() =>
				writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: source })),
			).toThrow(/no space left|Could not write/);
		} finally {
			fsState.failWrites = false;
		}
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);
		const { result } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: makeFile("ok.txt") }));
		expect(result.path).toBe(`assets/2025/11/${entry.id}-1.txt`);
	});

	test("counts bytes actually copied, not the source's reported size", async () => {
		const proc = "/proc/self/status";
		if (!fs.existsSync(proc)) return;
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: proc }));
		const copied = fs.readFileSync(asset.file, "utf8");
		expect(copied.length).toBeGreaterThan(0);
		expect(copied.startsWith("Name:")).toBe(true);
	});

	test("two sessions attaching at once never overwrite each other", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const sources = Array.from({ length: 4 }, (_, index) => makeFile(`source-${index}.txt`, `content ${faker.string.alphanumeric(20)} ${index}`));
		const assetsUrl = new URL("../src/core/assets.ts", import.meta.url).href;
		const chronicleUrl = new URL("../src/core/chronicle.ts", import.meta.url).href;
		const script = `
			const { openChronicle } = await import(process.env.CHRONICLE_URL);
			const { writeWithAssets } = await import(process.env.ASSETS_URL);
			while (Date.now() < Number(process.env.START_AT));
			const chronicle = await openChronicle({ dir: process.env.DIR });
			const outcome = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: Number(process.env.ENTRY_ID), file: process.env.SOURCE }));
			if (outcome.undeleted.length > 0) throw new Error("undeleted files");
			chronicle.close();`;
		const startAt = Date.now() + 500;
		await Promise.all(
			sources.map((source) =>
				promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
					env: {
						...process.env,
						CHRONICLE_URL: chronicleUrl,
						ASSETS_URL: assetsUrl,
						START_AT: String(startAt),
						DIR: dir,
						ENTRY_ID: String(entry.id),
						SOURCE: source,
					},
				}),
			),
		);
		const opened = await openChronicle({ dir });
		onTestFinished(() => opened.close());
		const rows = opened.read((db) => db.prepare("SELECT * FROM assets ORDER BY id").all());
		expect(rows).toHaveLength(sources.length);
		expect(new Set(rows.map((row) => String(row.path))).size).toBe(sources.length);
		expect(rows.map((row) => String(row.path))).toEqual(sources.map((_, index) => `assets/2025/11/${entry.id}-${index + 1}.txt`));
		const contents = (rows as { path: string }[]).map((row) => fs.readFileSync(path.join(dir, row.path), "utf8"));
		expect(contents.sort()).toEqual(sources.map((source) => fs.readFileSync(source, "utf8")).sort());
		expect(opened.read((db) => db.prepare("SELECT next_asset FROM entries WHERE id = ?").get(entry.id))).toEqual({ next_asset: sources.length + 1 });
	}, 20_000);

	test("async work is refused and saved actions cannot be used after the callback ends", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle);
		const source = makeFile("image.png");
		let saved: AssetActions | undefined;
		const asyncWork = (async (_db: DatabaseSync, actions: AssetActions) => {
			saved = actions;
			actions.attach({ entryId: entry.id, file: source });
			return "late";
		}) as unknown as (db: DatabaseSync, actions: AssetActions) => string;
		expect(() => writeWithAssets(chronicle, asyncWork)).toThrow(/it is async/);
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);
		expect(() => saved!.attach({ entryId: entry.id, file: source })).toThrow(/already ended/);
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);

		let finished: AssetActions | undefined;
		writeWithAssets(chronicle, (_db, actions) => {
			finished = actions;
			return "ok";
		});
		expect(() => finished!.attach({ entryId: entry.id, file: source })).toThrow(/already ended/);
		expect(count(chronicle, "assets")).toBe(0);
	});

	test("updates the entry's updated_at on attach and remove", async () => {
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2000-01-01" }, { timeZone: "UTC", now: new Date("2000-01-02T00:00:00Z") });
		const source = makeFile("a.png");
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: source }));
		const afterAttach = chronicle.read((db) => (db.prepare("SELECT updated_at FROM entries WHERE id = ?").get(entry.id) as { updated_at: string }).updated_at);
		expect(afterAttach > entry.updatedAt).toBe(true);
		removeAsset(chronicle, asset.id);
		const afterRemove = chronicle.read((db) => (db.prepare("SELECT updated_at FROM entries WHERE id = ?").get(entry.id) as { updated_at: string }).updated_at);
		expect(afterRemove > afterAttach).toBe(true);
	});

	test("supports the assets folder itself being a symlink to another disk", async () => {
		const { chronicle, dir } = await openedChronicle();
		const real = temporaryDir();
		fs.symlinkSync(real, path.join(dir, "assets"), "dir");
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const source = makeFile("shot.png");
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: source }));
		expect(fs.existsSync(path.join(real, "2025", "11", `${entry.id}-1.png`))).toBe(true);
		expect(asset.path).toBe(`assets/2025/11/${entry.id}-1.png`);
	});

	test("rejects archived threads for attaching", async () => {
		const { chronicle, dir } = await openedChronicle();
		const { entry, threadId } = chronicle.write((db) => {
			const project = createProject(db, { name: `P ${faker.string.alphanumeric(6)}` });
			const thread = createThread(db, { projectId: project.id, title: faker.hacker.phrase() });
			const created = createEntry(db, entryInput({ threadId: thread.id }), fixedClock);
			return { entry: created, threadId: thread.id };
		});
		chronicle.write((db) => updateThread(db, threadId, { status: "archived" }));
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: makeFile("x.png") })),
		).toThrow(/archived/);
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);
	});
});

describe("deleting", () => {
	test("removes one asset, its file, and never reuses its id or number", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const first = makeFile("one.png");
		const second = makeFile("two.png");
		const third = makeFile("three.png");
		const { result: [a1, a2] } = writeWithAssets(chronicle, (_db, actions) => [
			actions.attach({ entryId: entry.id, file: first }),
			actions.attach({ entryId: entry.id, file: second }),
		]);
		const removed = removeAsset(chronicle, a1!.id);
		expect(removed).toEqual({ result: a1, undeleted: [] });
		expect(fs.existsSync(a1!.file)).toBe(false);
		expect(fs.existsSync(a2!.file)).toBe(true);
		expect(chronicle.read((db) => listAssets(db, entry.id))).toEqual([a2]);

		const { result: a3 } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: third }));
		expect(a3.id).toBeGreaterThan(a2!.id);
		expect(a3.path).toBe(`assets/2025/11/${entry.id}-3.png`);
		removeAsset(chronicle, a3.id);
		const { result: a4 } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: makeFile("four.png") }));
		expect(a4.id).toBeGreaterThan(a3.id);
		expect(a4.path).toBe(`assets/2025/11/${entry.id}-4.png`);
		expect(pendingPaths(chronicle)).toEqual([]);
		expect(assetFiles(dir)).toEqual([`2025/11/${entry.id}-2.png`, `2025/11/${entry.id}-4.png`]);
	});

	test("a file already gone is fine", async () => {
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("gone.png") }),
		);
		fs.unlinkSync(asset.file);
		expect(removeAsset(chronicle, asset.id)).toEqual({ result: asset, undeleted: [] });
		expect(count(chronicle, "assets")).toBe(0);
		expect(pendingPaths(chronicle)).toEqual([]);
	});

	test("a file that cannot be deleted is reported with its path, kept pending, and retried later", async () => {
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("locked.png") }),
		);
		const folder = path.dirname(asset.file);
		fs.chmodSync(folder, 0o500);
		try {
			const removed = removeAsset(chronicle, asset.id);
			expect(removed.result).toEqual(asset);
			expect(removed.undeleted).toHaveLength(1);
			expect(removed.undeleted[0]).toMatchObject({ path: asset.path, file: asset.file });
			expect(removed.undeleted[0]!.reason).toMatch(/EACCES|permission/i);
			expect(fs.existsSync(asset.file)).toBe(true);
			expect(count(chronicle, "assets")).toBe(0);
			expect(pendingPaths(chronicle)).toEqual([asset.path]);
		} finally {
			fs.chmodSync(folder, 0o700);
		}
		const nextWrite = writeWithAssets(chronicle, () => "next write");
		expect(nextWrite).toEqual({ result: "next write", undeleted: [] });
		expect(fs.existsSync(asset.file)).toBe(false);
		expect(pendingPaths(chronicle)).toEqual([]);
	});

	test("a directory in place of the file is reported, then clears once gone", async () => {
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("was-file.png") }),
		);
		fs.unlinkSync(asset.file);
		fs.mkdirSync(asset.file);
		const removed = removeAsset(chronicle, asset.id);
		expect(removed.undeleted).toHaveLength(1);
		expect(removed.undeleted[0]).toMatchObject({ path: asset.path, file: asset.file });
		expect(removed.undeleted[0]!.reason).toMatch(/EISDIR|directory/i);
		expect(fs.statSync(asset.file).isDirectory()).toBe(true);
		expect(pendingPaths(chronicle)).toEqual([asset.path]);
		fs.rmdirSync(asset.file);
		expect(retryPendingDeletions(chronicle)).toEqual([]);
		expect(pendingPaths(chronicle)).toEqual([]);
	});

	test("a failed entry removal inside the callback rolls back all of its rows and links", async () => {
		const { chronicle, dir } = await openedChronicle();
		const { entry, asset } = chronicle.write((db) => {
			const created = createEntry(
				db,
				entryInput({ workedAt: "2025-11-15", links: [{ kind: "url", target: "https://example.test" }] }),
				fixedClock,
			);
			return { entry: created, asset: null };
		});
		const { result: attached } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("kept.png") }),
		);
		chronicle.write((db) =>
			db.exec("CREATE TRIGGER block_link_delete BEFORE DELETE ON links BEGIN SELECT RAISE(ABORT, 'links are blocked'); END"),
		);
		const { result: added } = writeWithAssets(chronicle, (_db, actions) => {
			expect(() => actions.removeEntry(entry.id)).toThrow(/links are blocked/);
			return actions.attach({ entryId: entry.id, file: makeFile("added.png") });
		});
		expect(attached.entryId).toBe(entry.id);
		expect(added.entryId).toBe(entry.id);
		expect(chronicle.read((db) => listAssets(db, entry.id))).toEqual([attached, added]);
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM links WHERE entry_id = ?").get(entry.id))).toEqual({ n: 1 });
		expect(pendingPaths(chronicle)).toEqual([]);
		expect(assetFiles(dir)).toEqual([`2025/11/${entry.id}-1.png`, `2025/11/${entry.id}-2.png`]);
		expect(asset).toBeNull();
	});

	test("a failing transaction leaves the asset, its file and pending deletions untouched", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("keep.png") }),
		);
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => {
				actions.removeAsset(asset.id);
				throw new Error("stop the delete");
			}),
		).toThrow("stop the delete");
		expect(chronicle.read((db) => listAssets(db, entry.id))).toEqual([asset]);
		expect(fs.existsSync(asset.file)).toBe(true);
		expect(pendingPaths(chronicle)).toEqual([]);
		expect(assetFiles(dir)).toEqual([`2025/11/${entry.id}-1.png`]);
	});

	test("removing an entry removes its links and several assets, and search no longer finds it", async () => {
		const { chronicle, dir } = await openedChronicle();
		const word = faker.string.alpha({ length: 16, casing: "lower" });
		const { entry, threadId } = chronicle.write((db) => {
			const project = createProject(db, { name: `P ${faker.string.alphanumeric(8)}` });
			const thread = createThread(db, { projectId: project.id, title: `Thread ${faker.string.alphanumeric(8)}` });
			const created = createEntry(
				db,
				entryInput({
					threadId: thread.id,
					headline: `Shipped ${word} today`,
					links: [
						{ kind: "commit", target: faker.git.commitSha() },
						{ kind: "url", target: `https://example.test/${word}` },
					],
				}),
				fixedClock,
			);
			return { entry: created, threadId: thread.id };
		});
		const { result: assets } = writeWithAssets(chronicle, (_db, actions) => [
			actions.attach({ entryId: entry.id, file: makeFile("one.png") }),
			actions.attach({ entryId: entry.id, file: makeFile("two.pdf") }),
		]);
		expect(chronicle.read((db) => searchThreads(db, { query: word, projectId: entry.projectId ?? undefined }))).toHaveLength(1);

		const removed = removeEntry(chronicle, entry.id);
		expect(removed.undeleted).toEqual([]);
		expect(removed.result.entryId).toBe(entry.id);
		expect(removed.result.assets).toEqual(assets);
		expect(removed.result.links).toEqual(entry.links);
		expect(chronicle.read((db) => searchThreads(db, { query: word, projectId: entry.projectId ?? undefined }))).toEqual([]);
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM entries WHERE id = ?").get(entry.id))).toEqual({ n: 0 });
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM links WHERE entry_id = ?").get(entry.id))).toEqual({ n: 0 });
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM assets WHERE entry_id = ?").get(entry.id))).toEqual({ n: 0 });
		expect(assetFiles(dir)).toEqual([]);
		expect(pendingPaths(chronicle)).toEqual([]);
		expect(threadId).toBeGreaterThan(0);
	});

	test("works in an archived thread for both asset and entry deletion", async () => {
		const { chronicle } = await openedChronicle();
		const { entries, threadId } = chronicle.write((db) => {
			const project = createProject(db, { name: `P ${faker.string.alphanumeric(6)}` });
			const thread = createThread(db, { projectId: project.id, title: faker.hacker.phrase() });
			const first = createEntry(db, entryInput({ threadId: thread.id }), fixedClock);
			const second = createEntry(db, entryInput({ threadId: thread.id }), fixedClock);
			return { entries: [first, second], threadId: thread.id };
		});
		const { result: assets } = writeWithAssets(chronicle, (_db, actions) => [
			actions.attach({ entryId: entries[0]!.id, file: makeFile("a.png") }),
			actions.attach({ entryId: entries[1]!.id, file: makeFile("b.png") }),
		]);
		chronicle.write((db) => updateThread(db, threadId, { status: "archived" }));
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entries[0]!.id, file: makeFile("c.png") })),
		).toThrow(/archived/);
		const removedAsset = removeAsset(chronicle, assets[0]!.id);
		expect(removedAsset.undeleted).toEqual([]);
		expect(fs.existsSync(assets[0]!.file)).toBe(false);
		const removedEntry = removeEntry(chronicle, entries[1]!.id);
		expect(removedEntry.undeleted).toEqual([]);
		expect(fs.existsSync(assets[1]!.file)).toBe(false);
		expect(count(chronicle, "entries")).toBe(1);
	});

	test("never unlinks a path that still has an asset row, and skips pending names when attaching", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("live.png") }),
		);
		chronicle.write((db) => db.prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(asset.path));
		expect(retryPendingDeletions(chronicle)).toEqual([]);
		expect(fs.existsSync(asset.file)).toBe(true);
		expect(pendingPaths(chronicle)).toEqual([]);

		chronicle.write((db) => {
			db.prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(`assets/2025/11/${entry.id}-2.png`);
			db.prepare("UPDATE entries SET next_asset = 1 WHERE id = ?").run(entry.id);
		});
		const { result: next } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("next.png") }),
		);
		expect(next.path).toBe(`assets/2025/11/${entry.id}-3.png`);
		expect(fs.existsSync(next.file)).toBe(true);
		expect(assetFiles(dir)).toEqual([asset.path.slice("assets/".length), `2025/11/${entry.id}-3.png`]);
		expect(pendingPaths(chronicle)).toEqual([]);
	});

	test("an orphan file is skipped and never overwritten, and the higher number persists", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const month = path.join(dir, "assets", "2025", "11");
		fs.mkdirSync(month, { recursive: true, mode: 0o700 });
		const orphan = path.join(month, `${entry.id}-1.png`);
		fs.writeFileSync(orphan, "orphan from a crash", { mode: 0o600 });
		const { result: first } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("real.png") }),
		);
		expect(first.path).toBe(`assets/2025/11/${entry.id}-2.png`);
		expect(fs.readFileSync(orphan, "utf8")).toBe("orphan from a crash");
		const { result: second } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("again.png") }),
		);
		expect(second.path).toBe(`assets/2025/11/${entry.id}-3.png`);
		expect(fs.readFileSync(orphan, "utf8")).toBe("orphan from a crash");
	});

	test("a missing assets folder keeps pending deletions and reports them, not treating them as already gone", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("pending.png") }),
		);
		chronicle.write((db) => {
			db.prepare("DELETE FROM assets WHERE id = ?").run(asset.id);
			db.prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(asset.path);
		});
		const assets = path.join(dir, "assets");
		const moved = path.join(dir, "assets-moved");
		fs.renameSync(assets, moved);
		const failures = retryPendingDeletions(chronicle);
		expect(failures).toHaveLength(1);
		expect(failures[0]).toMatchObject({ path: asset.path });
		expect(failures[0]!.reason).toMatch(/assets folder.*(missing|dangling)/i);
		expect(pendingPaths(chronicle)).toEqual([asset.path]);
		fs.renameSync(moved, assets);
		expect(retryPendingDeletions(chronicle)).toEqual([]);
		expect(fs.existsSync(asset.file)).toBe(false);
		expect(pendingPaths(chronicle)).toEqual([]);
	});

	test("refuses symlinked folder segments and hand-edited paths without touching files outside", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const outside = temporaryDir();
		const outsideMonth = path.join(outside, "11");
		fs.mkdirSync(outsideMonth);
		const outsideFile = path.join(outsideMonth, `${entry.id}-1.png`);
		fs.writeFileSync(outsideFile, "outside");
		fs.mkdirSync(path.join(dir, "assets"), { mode: 0o700 });
		fs.symlinkSync(outside, path.join(dir, "assets", "2025"), "dir");
		const badPath = `assets/2025/11/${entry.id}-1.png`;
		const assetId = chronicle.write((db) => {
			const row = db
				.prepare("INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, 'image', ?, '', NULL) RETURNING id")
				.get(entry.id, badPath) as { id: number };
			return row.id;
		});
		expect(() => removeAsset(chronicle, assetId)).toThrow(/symbolic link|outside/);
		expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside");
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM assets WHERE id = ?").get(assetId))).toEqual({ n: 1 });

		const editedPath = "assets/notes.txt";
		const editedFile = path.join(dir, editedPath);
		fs.mkdirSync(path.dirname(editedFile), { recursive: true });
		fs.writeFileSync(editedFile, "keep me");
		const editedId = chronicle.write((db) => {
			const row = db
				.prepare("INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, 'text', ?, '', NULL) RETURNING id")
				.get(entry.id, editedPath) as { id: number };
			return row.id;
		});
		expect(() => removeAsset(chronicle, editedId)).toThrow(/not in the form/);
		expect(fs.readFileSync(editedFile, "utf8")).toBe("keep me");
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM assets WHERE id = ?").get(editedId))).toEqual({ n: 1 });

		const pendingPath = "assets/other-by-hand.txt";
		const pendingFile = path.join(dir, pendingPath);
		fs.writeFileSync(pendingFile, "keep me too");
		chronicle.write((db) => db.prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(pendingPath));
		const failures = retryPendingDeletions(chronicle);
		expect(failures).toHaveLength(1);
		expect(failures[0]!.path).toBe(pendingPath);
		expect(failures[0]!.reason).toMatch(/not in the form/);
		expect(fs.readFileSync(pendingFile, "utf8")).toBe("keep me too");
	});

	test("a busy pending cleanup is returned, never thrown after the commit", async () => {
		const { chronicle, db, dir } = await fileChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("busy.png") }),
		);
		chronicle.write((errDb) => {
			errDb.prepare("DELETE FROM assets WHERE id = ?").run(asset.id);
			errDb.prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(asset.path);
		});
		const originalExec = db.exec.bind(db);
		let begins = 0;
		const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
			if (sql === "BEGIN IMMEDIATE" && ++begins === 2) {
				const error = new Error("database is locked") as Error & { errcode?: number };
				error.errcode = 5;
				throw error;
			}
			return originalExec(sql);
		});
		const outcome = writeWithAssets(chronicle, () => "committed value");
		spy.mockRestore();
		expect(outcome.result).toBe("committed value");
		expect(outcome.undeleted).toHaveLength(1);
		expect(outcome.undeleted[0]!.path).toBe(asset.path);
		expect(fs.existsSync(asset.file)).toBe(true);
		expect(pendingPaths(chronicle)).toEqual([asset.path]);
		expect(retryPendingDeletions(chronicle)).toEqual([]);
		expect(fs.existsSync(asset.file)).toBe(false);
		expect(path.basename(dir)).toMatch(/^chronicler-/);
	});
});

describe("validation and schema upgrade", () => {
	test("reports bad ids, roles, captions and missing entries clearly", async () => {
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle);
		const file = makeFile("x.png");
		expect(() => writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: 0, file }))).toThrow(/entryId/);
		expect(() => writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: 999, file }))).toThrow(/no entry with id 999/);
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file, role: "during" as "before" })),
		).toThrow(/role "during"/);
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file, caption: 7 as unknown as string })),
		).toThrow(/caption must be text/);
		expect(() => writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: "" }))).toThrow(/file must be/);
		expect(() => chronicle.read((db) => listAssets(db, 999))).toThrow(/no entry with id 999/);
		expect(() => removeAsset(chronicle, 999)).toThrow(/no asset with id 999/);
		expect(() => removeEntry(chronicle, 999)).toThrow(/no entry with id 999/);
	});

	test("keeps existing rows, initialises numbering from existing files, and never reuses asset ids", async () => {
		const all = await loadMigrations(migrationsDir);
		const old = all.filter(({ name }) => !name.includes("add_asset_state"));
		const dir = temporaryDir();
		const db = connect(path.join(dir, "chronicle.db"));
		migrate(db, old);
		const chronicle = new Chronicle(db, old);
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const oldPath = `assets/2025/11/${entry.id}-3.png`;
		const oldId = chronicle.write((errDb) => {
			const row = errDb
				.prepare("INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, 'image', ?, 'old', 'after') RETURNING id")
				.get(entry.id, oldPath) as { id: number };
			return row.id;
		});
		migrate(db, all);
		const upgraded = new Chronicle(db, all);
		expect(upgraded.read((errDb) => errDb.prepare("SELECT * FROM assets WHERE id = ?").get(oldId))).toMatchObject({
			id: oldId,
			entry_id: entry.id,
			type: "image",
			path: oldPath,
			caption: "old",
			role: "after",
		});
		expect(upgraded.read((errDb) => errDb.prepare("SELECT next_asset FROM entries WHERE id = ?").get(entry.id))).toEqual({ next_asset: 4 });

		const { result: next } = writeWithAssets(upgraded, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("new.txt") }),
		);
		expect(next.path).toBe(`assets/2025/11/${entry.id}-4.txt`);
		expect(next.id).toBeGreaterThan(oldId);
		const nextId = next.id;
		expect(removeAsset(upgraded, nextId).undeleted).toEqual([]);
		const { result: last } = writeWithAssets(upgraded, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("last.txt") }),
		);
		expect(last.id).toBeGreaterThan(nextId);
		expect(last.path).toBe(`assets/2025/11/${entry.id}-5.txt`);
	});
});
