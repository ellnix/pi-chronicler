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
import { migrationsDir, schemaDoc } from "../src/core/paths.ts";
import { createProject } from "../src/core/projects.ts";
import { searchThreads } from "../src/core/search.ts";
import { createThread, updateThread } from "../src/core/threads.ts";
import { connect, temporaryDir } from "./helpers/databases.ts";

const MAX = 10 * 1024 * 1024;
const fsState = vi.hoisted(() => ({ failWrites: false }));
const cryptoState = vi.hoisted(() => ({ fixedHex: null as string | null }));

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

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return {
		...actual,
		randomBytes: ((size: number) => {
			if (cryptoState.fixedHex !== null) return Buffer.from(cryptoState.fixedHex, "hex");
			return actual.randomBytes(size);
		}) as typeof actual.randomBytes,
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

function assetPattern(entryId: number, extension: string | null = null): RegExp {
	const suffix = extension ? `\\.${extension}` : "";
	return new RegExp(`^assets/2025/11/${entryId}-[0-9a-f]{8}${suffix}$`);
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
		expect(asset).toMatchObject({ entryId: entry.id, type: "image", caption: "before the fix", role: "before" });
		expect(asset.path).toMatch(assetPattern(entry.id, "png"));
		expect(asset.file).toBe(path.join(dir, asset.path));
		expect(fs.readFileSync(asset.file)).toEqual(Buffer.from(content));
		expect(fs.readFileSync(source, "utf8")).toBe(content);
		expect(modeOf(source)).toBe(0o644);
		expect(modeOf(asset.file)).toBe(0o600);
		for (const folder of ["assets", "assets/2025", "assets/2025/11"]) expect(modeOf(path.join(dir, folder))).toBe(0o700);
		expect(chronicle.read((db) => listAssets(db, entry.id))).toEqual([asset]);
	});

	test("uses the extension for type, sanitises it, and handles spaces, no extension and several files", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const cases: { name: string; type: Asset["type"]; extension: string | null }[] = [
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
			{ name: `long.${"x".repeat(240)}`, type: "document", extension: null },
		];
		const sources = cases.map((item) => makeFile(item.name, faker.string.alphanumeric(8)));
		const { result: assets } = writeWithAssets(chronicle, (_db, actions) => {
			const attached: Asset[] = [];
			for (const file of sources) attached.push(actions.attach({ entryId: entry.id, file }));
			return attached;
		});
		assets.forEach((asset, index) => {
			const expected = cases[index]!;
			expect(asset.type, expected.name).toBe(expected.type);
			expect(asset.path, expected.name).toMatch(assetPattern(entry.id, expected.extension));
			expect(asset.path).not.toContain("\\");
			expect(asset.path).not.toContain("\n");
			expect(asset.path.length).toBeLessThan(100);
		});
		expect(assets[0]).toMatchObject({ caption: "", role: null });
		expect(new Set(assets.map((asset) => asset.path)).size).toBe(cases.length);
		expect(assetFiles(dir)).toHaveLength(cases.length);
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
		expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
	});

	test("a failed write or COMMIT removes copied files and leaves no rows", async () => {
		const { chronicle, db, dir } = await fileChronicle();
		const entry = addEntry(chronicle);
		const files = [makeFile("a.png"), makeFile("b.txt")];
		expect(() =>
			writeWithAssets(chronicle, (writeDb, actions) => {
				createEntry(writeDb, entryInput(), fixedClock);
				for (const file of files) actions.attach({ entryId: entry.id, file });
				throw new Error("stop the write");
			}),
		).toThrow("stop the write");
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);

		const exec = db.exec.bind(db);
		const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
			if (sql === "COMMIT") throw new Error("disk full on commit");
			return exec(sql);
		});
		expect(() =>
			writeWithAssets(chronicle, (_writeDb, actions) => actions.attach({ entryId: entry.id, file: makeFile("commit.png") })),
		).toThrow("disk full on commit");
		spy.mockRestore();
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);
	});

	test("an action that throws fails the whole write even if the caller caught it", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle);
		const missing = path.join(temporaryDir(), "missing.png");
		const good = makeFile("good.png");
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => {
				expect(() => actions.attach({ entryId: entry.id, file: missing })).toThrow(/does not exist/);
				expect(() => actions.attach({ entryId: entry.id, file: good })).toThrow(/does not exist/);
				return "caught it";
			}),
		).toThrow(/does not exist/);
		expect(count(chronicle, "assets")).toBe(0);
		expect(assetFiles(dir)).toEqual([]);
	});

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

	test("supports the assets folder being a symlink to another disk", async () => {
		const { chronicle, dir } = await openedChronicle();
		const real = temporaryDir();
		fs.symlinkSync(real, path.join(dir, "assets"), "dir");
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: asset } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: makeFile("shot.png") }));
		expect(asset.path).toMatch(assetPattern(entry.id, "png"));
		expect(fs.existsSync(path.join(real, asset.path.slice("assets/".length)))).toBe(true);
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

	test("fails rather than overwriting when a generated name already exists", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const month = path.join(dir, "assets", "2025", "11");
		fs.mkdirSync(month, { recursive: true, mode: 0o700 });
		const existing = path.join(month, `${entry.id}-deadbeef.png`);
		fs.writeFileSync(existing, "existing file", { mode: 0o600 });
		cryptoState.fixedHex = "deadbeef";
		try {
			expect(() =>
				writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: makeFile("x.png") })),
			).toThrow(/already exists/);
		} finally {
			cryptoState.fixedHex = null;
		}
		expect(fs.readFileSync(existing, "utf8")).toBe("existing file");
		expect(count(chronicle, "assets")).toBe(0);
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
		const rows = opened.read((db) => db.prepare("SELECT * FROM assets ORDER BY id").all()) as { path: string }[];
		expect(rows).toHaveLength(sources.length);
		expect(new Set(rows.map((row) => row.path)).size).toBe(sources.length);
		for (const row of rows) expect(row.path).toMatch(assetPattern(entry.id, "txt"));
		const contents = rows.map((row) => fs.readFileSync(path.join(dir, row.path), "utf8"));
		expect(contents.sort()).toEqual(sources.map((source) => fs.readFileSync(source, "utf8")).sort());
	}, 20_000);
});

describe("deleting", () => {
	test("removes one asset, its file, and never reuses its id", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: [a1, a2] } = writeWithAssets(chronicle, (_db, actions) => [
			actions.attach({ entryId: entry.id, file: makeFile("one.png") }),
			actions.attach({ entryId: entry.id, file: makeFile("two.png") }),
		]);
		const removed = removeAsset(chronicle, a1!.id);
		expect(removed).toEqual({ result: a1, undeleted: [] });
		expect(fs.existsSync(a1!.file)).toBe(false);
		expect(fs.existsSync(a2!.file)).toBe(true);
		expect(chronicle.read((db) => listAssets(db, entry.id))).toEqual([a2]);
		const { result: a3 } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: makeFile("three.png") }));
		expect(a3.id).toBeGreaterThan(a2!.id);
		expect(a3.path).not.toBe(a1!.path);
		removeAsset(chronicle, a3.id);
		const { result: a4 } = writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entry.id, file: makeFile("four.png") }));
		expect(a4.id).toBeGreaterThan(a3.id);
		expect(a4.path).not.toBe(a3.path);
		expect(pendingPaths(chronicle)).toEqual([]);
		expect(assetFiles(dir)).toHaveLength(2);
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

	test("reports undeletable files with their path and retries them on a later write", async () => {
		const { chronicle } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: locked } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("locked.png") }),
		);
		const folder = path.dirname(locked.file);
		fs.chmodSync(folder, 0o500);
		try {
			const removed = removeAsset(chronicle, locked.id);
			expect(removed.result).toEqual(locked);
			expect(removed.undeleted).toHaveLength(1);
			expect(removed.undeleted[0]).toMatchObject({ path: locked.path, file: locked.file });
			expect(removed.undeleted[0]!.reason).toMatch(/EACCES|permission/i);
			expect(fs.existsSync(locked.file)).toBe(true);
			expect(pendingPaths(chronicle)).toEqual([locked.path]);
		} finally {
			fs.chmodSync(folder, 0o700);
		}
		const nextWrite = writeWithAssets(chronicle, () => "next write");
		expect(nextWrite).toEqual({ result: "next write", undeleted: [] });
		expect(fs.existsSync(locked.file)).toBe(false);
		expect(pendingPaths(chronicle)).toEqual([]);

		const { result: replaced } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("was-file.png") }),
		);
		fs.unlinkSync(replaced.file);
		fs.mkdirSync(replaced.file);
		const failedDir = removeAsset(chronicle, replaced.id);
		expect(failedDir.undeleted).toHaveLength(1);
		expect(failedDir.undeleted[0]).toMatchObject({ path: replaced.path, file: replaced.file });
		expect(failedDir.undeleted[0]!.reason).toMatch(/EISDIR|directory/i);
		fs.rmdirSync(replaced.file);
		expect(retryPendingDeletions(chronicle)).toEqual([]);
	});

	test("a failing transaction leaves rows, files and pending deletions untouched", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = chronicle.write((db) =>
			createEntry(db, entryInput({ workedAt: "2025-11-15", links: [{ kind: "url", target: "https://example.test" }] }), fixedClock),
		);
		const { result: attached } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("keep.png") }),
		);
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => {
				actions.removeAsset(attached.id);
				throw new Error("stop the delete");
			}),
		).toThrow("stop the delete");
		expect(chronicle.read((db) => listAssets(db, entry.id))).toEqual([attached]);
		expect(fs.existsSync(attached.file)).toBe(true);
		expect(pendingPaths(chronicle)).toEqual([]);
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => {
				actions.removeEntry(entry.id);
				throw new Error("stop the entry delete");
			}),
		).toThrow("stop the entry delete");
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM links WHERE entry_id = ?").get(entry.id))).toEqual({ n: 1 });
		expect(assetFiles(dir)).toHaveLength(1);
	});

	test("removes an entry with its links and several assets, and search no longer finds it", async () => {
		const { chronicle, dir } = await openedChronicle();
		const word = faker.string.alpha({ length: 16, casing: "lower" });
		const entry = chronicle.write((db) => {
			const project = createProject(db, { name: `P ${faker.string.alphanumeric(8)}` });
			const thread = createThread(db, { projectId: project.id, title: `Thread ${faker.string.alphanumeric(8)}` });
			return createEntry(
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
		});
		const { result: assets } = writeWithAssets(chronicle, (_db, actions) => [
			actions.attach({ entryId: entry.id, file: makeFile("one.png") }),
			actions.attach({ entryId: entry.id, file: makeFile("two.pdf") }),
		]);
		expect(chronicle.read((db) => searchThreads(db, { query: word, projectId: entry.projectId ?? undefined }))).toHaveLength(1);
		const removed = removeEntry(chronicle, entry.id);
		expect(removed.undeleted).toEqual([]);
		expect(removed.result).toMatchObject({ entryId: entry.id, assets, links: entry.links });
		expect(chronicle.read((db) => searchThreads(db, { query: word, projectId: entry.projectId ?? undefined }))).toEqual([]);
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM entries WHERE id = ?").get(entry.id))).toEqual({ n: 0 });
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM links WHERE entry_id = ?").get(entry.id))).toEqual({ n: 0 });
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM assets WHERE entry_id = ?").get(entry.id))).toEqual({ n: 0 });
		expect(assetFiles(dir)).toEqual([]);
		expect(pendingPaths(chronicle)).toEqual([]);
	});

	test("works in an archived thread for deletion but refuses attaching", async () => {
		const { chronicle } = await openedChronicle();
		const { entries, threadId } = chronicle.write((db) => {
			const project = createProject(db, { name: `P ${faker.string.alphanumeric(6)}` });
			const thread = createThread(db, { projectId: project.id, title: faker.hacker.phrase() });
			return {
				entries: [
					createEntry(db, entryInput({ threadId: thread.id }), fixedClock),
					createEntry(db, entryInput({ threadId: thread.id }), fixedClock),
				],
				threadId: thread.id,
			};
		});
		const { result: assets } = writeWithAssets(chronicle, (_db, actions) => [
			actions.attach({ entryId: entries[0]!.id, file: makeFile("a.png") }),
			actions.attach({ entryId: entries[1]!.id, file: makeFile("b.png") }),
		]);
		chronicle.write((db) => updateThread(db, threadId, { status: "archived" }));
		expect(() =>
			writeWithAssets(chronicle, (_db, actions) => actions.attach({ entryId: entries[0]!.id, file: makeFile("c.png") })),
		).toThrow(/archived/);
		expect(removeAsset(chronicle, assets[0]!.id).undeleted).toEqual([]);
		expect(removeEntry(chronicle, entries[1]!.id).undeleted).toEqual([]);
		expect(fs.existsSync(assets[0]!.file)).toBe(false);
		expect(fs.existsSync(assets[1]!.file)).toBe(false);
		expect(count(chronicle, "entries")).toBe(1);
	});

	test("never unlinks a path that still has an assets row; a missing assets folder keeps pending and reports", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const { result: live } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("live.png") }),
		);
		chronicle.write((db) => db.prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(live.path));
		expect(retryPendingDeletions(chronicle)).toEqual([]);
		expect(fs.existsSync(live.file)).toBe(true);
		expect(pendingPaths(chronicle)).toEqual([]);

		const { result: pending } = writeWithAssets(chronicle, (_db, actions) =>
			actions.attach({ entryId: entry.id, file: makeFile("pending.png") }),
		);
		chronicle.write((db) => {
			db.prepare("DELETE FROM assets WHERE id = ?").run(pending.id);
			db.prepare("INSERT INTO pending_deletions (path) VALUES (?)").run(pending.path);
		});
		const assets = path.join(dir, "assets");
		const moved = path.join(dir, "assets-moved");
		fs.renameSync(assets, moved);
		const failures = retryPendingDeletions(chronicle);
		expect(failures).toHaveLength(1);
		expect(failures[0]).toMatchObject({ path: pending.path });
		expect(failures[0]!.reason).toMatch(/assets folder.*missing/i);
		expect(pendingPaths(chronicle)).toEqual([pending.path]);
		fs.renameSync(moved, assets);
		expect(retryPendingDeletions(chronicle)).toEqual([]);
		expect(fs.existsSync(pending.file)).toBe(false);
		expect(pendingPaths(chronicle)).toEqual([]);
	});

	test("refuses symlinked folder segments and hand-edited paths without touching outside files", async () => {
		const { chronicle, dir } = await openedChronicle();
		const entry = addEntry(chronicle, { workedAt: "2025-11-15" });
		const outside = temporaryDir();
		const outsideMonth = path.join(outside, "11");
		fs.mkdirSync(outsideMonth);
		const outsideFile = path.join(outsideMonth, `${entry.id}-deadbeef.png`);
		fs.writeFileSync(outsideFile, "outside");
		fs.mkdirSync(path.join(dir, "assets"), { mode: 0o700 });
		fs.symlinkSync(outside, path.join(dir, "assets", "2025"), "dir");
		const badId = chronicle.write((db) =>
			(
				db
					.prepare("INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, 'image', ?, '', NULL) RETURNING id")
					.get(entry.id, `assets/2025/11/${entry.id}-deadbeef.png`) as { id: number }
			).id,
		);
		expect(() => removeAsset(chronicle, badId)).toThrow(/outside/);
		expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside");
		expect(chronicle.read((db) => db.prepare("SELECT count(*) AS n FROM assets WHERE id = ?").get(badId))).toEqual({ n: 1 });

		const editedFile = path.join(dir, "assets", "notes.txt");
		fs.writeFileSync(editedFile, "keep me");
		const editedId = chronicle.write((db) =>
			(
				db
					.prepare("INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, 'text', 'assets/notes.txt', '', NULL) RETURNING id")
					.get(entry.id) as { id: number }
			).id,
		);
		expect(() => removeAsset(chronicle, editedId)).toThrow(/not in the form/);
		expect(fs.readFileSync(editedFile, "utf8")).toBe("keep me");

		fs.unlinkSync(path.join(dir, "assets", "2025"));
		fs.mkdirSync(path.join(dir, "assets", "2025", "11"), { recursive: true });
		const linkPath = path.join(dir, "assets", "2025", "11", `${entry.id}-cafebabe.png`);
		fs.symlinkSync(outsideFile, linkPath);
		const linkId = chronicle.write((db) =>
			(
				db
					.prepare("INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, 'image', ?, '', NULL) RETURNING id")
					.get(entry.id, `assets/2025/11/${entry.id}-cafebabe.png`) as { id: number }
			).id,
		);
		expect(() => removeAsset(chronicle, linkId)).toThrow(/symbolic link/);
		expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside");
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
		expect(outcome.undeleted[0]!.reason).toMatch(/Another session is busy|could not retry|pending/i);
		expect(fs.existsSync(asset.file)).toBe(true);
		expect(pendingPaths(chronicle)).toEqual([asset.path]);
		expect(retryPendingDeletions(chronicle)).toEqual([]);
		expect(fs.existsSync(asset.file)).toBe(false);
		expect(path.basename(dir)).toMatch(/^chronicler-/);
	});
});

describe("validation and documentation", () => {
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

	test("SCHEMA.md says backups still hold deleted entries", () => {
		const text = fs.readFileSync(schemaDoc, "utf8");
		expect(text).toMatch(/Backups made before an update still hold a deleted entry or asset/);
	});
});

