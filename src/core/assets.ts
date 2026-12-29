import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Chronicle } from "./chronicle.ts";
import type { Link } from "./entries.ts";
import { utcTimestamp } from "./time.ts";

export type AssetType = "image" | "video" | "document" | "text";
export type AssetRole = "before" | "after";

export interface Asset {
	id: number;
	entryId: number;
	type: AssetType;
	/** Relative to the chronicle's folder, with forward slashes. */
	path: string;
	caption: string;
	role: AssetRole | null;
	/** Absolute path, checked to lie inside the chronicle's assets folder. */
	file: string;
}

export interface AttachAssetInput {
	entryId: number;
	/** Path of a regular file to copy. The original is left alone. */
	file: string;
	caption?: string;
	role?: AssetRole | null;
}

export interface AssetActions {
	attach(input: AttachAssetInput): Asset;
	removeAsset(assetId: number): Asset;
	removeEntry(entryId: number): RemovedEntry;
}

export interface RemovedEntry {
	entryId: number;
	assets: Asset[];
	links: Link[];
}

export interface AssetDeletionFailure {
	path: string;
	file?: string;
	reason: string;
}

export interface WriteResult<T> {
	result: T;
	/** Files whose rows are gone but which could not be unlinked yet. */
	undeleted: AssetDeletionFailure[];
}

const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_NUMBERING_ATTEMPTS = 10_000;
const OWN_ASSET_PATH = /^assets\/(\d{4})\/(\d{2})\/(\d+)-(\d+)(\.[a-z0-9]{1,16})?$/;
const MAX_EXTENSION = 16;
const SAVEPOINT = "chronicler_asset_action";

const IMAGE_EXTENSIONS = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"bmp",
	"tif",
	"tiff",
	"svg",
	"avif",
	"heic",
	"heif",
	"ico",
]);
const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm", "mkv", "avi", "mpg", "mpeg", "ogv", "3gp", "wmv", "flv"]);
const TEXT_EXTENSIONS = new Set([
	"txt",
	"text",
	"md",
	"markdown",
	"rst",
	"log",
	"csv",
	"tsv",
	"json",
	"jsonl",
	"yaml",
	"yml",
	"toml",
	"ini",
	"cfg",
	"conf",
	"xml",
	"html",
	"htm",
	"css",
	"scss",
	"sass",
	"less",
	"js",
	"mjs",
	"cjs",
	"jsx",
	"ts",
	"tsx",
	"py",
	"rb",
	"go",
	"rs",
	"java",
	"kt",
	"swift",
	"c",
	"h",
	"cpp",
	"hpp",
	"cc",
	"cs",
	"php",
	"sh",
	"bash",
	"zsh",
	"fish",
	"ps1",
	"bat",
	"sql",
	"graphql",
	"gql",
	"tex",
	"vue",
	"svelte",
]);

interface AssetRow {
	id: number;
	entry_id: number;
	type: AssetType;
	path: string;
	caption: string;
	role: AssetRole | null;
}

interface EntryTargetRow {
	id: number;
	local_date: string;
	thread_id: number | null;
	thread_status: "open" | "archived" | null;
	thread_title: string | null;
}

type Resolution = { ok: true; file: string } | { ok: false; reason: string; retry: boolean };

/**
 * Runs `work` in one Chronicle write. Files attached through `actions.attach`
 * are removed if the write throws, including when COMMIT fails. Row deletions
 * record their paths in the same transaction and unlink only after commit; a
 * pending deletion left by a crash or failed unlink is retried here and by
 * retryPendingDeletions. After commit this never throws: files that remain are
 * returned in `undeleted`.
 */
export function writeWithAssets<T>(chronicle: Chronicle, work: (db: DatabaseSync, actions: AssetActions) => T): WriteResult<T> {
	const created = new Map<string, string>();
	const discarded = new Map<string, string>();
	let touchedPending = false;
	let result: T;
	try {
		result = chronicle.write((db): unknown => {
			let active = true;
			const ensureActive = () => {
				if (!active) {
					throw new Error(
						"This asset write has already ended, or the callback returned a promise; start another writeWithAssets call to work on assets.",
					);
				}
			};
			const actions: AssetActions = {
				attach: (input) => {
					ensureActive();
					return attachAsset(db, input, created, discarded);
				},
				removeAsset: (assetId) => {
					ensureActive();
					const asset = removeAssetFromDb(db, assetId);
					touchedPending = true;
					return asset;
				},
				removeEntry: (entryId) => {
					ensureActive();
					const removed = removeEntryFromDb(db, entryId);
					touchedPending = true;
					return removed;
				},
			};
			try {
				return work(db, actions);
			} finally {
				active = false;
			}
		}) as T;
	} catch (error) {
		for (const file of created.keys()) unlinkQuietly(file);
		for (const file of discarded.keys()) unlinkQuietly(file);
		throw error;
	}

	const undeleted = unlinkDiscarded(discarded);
	undeleted.push(...drainPendingDeletions(chronicle, touchedPending));
	return { result, undeleted };
}

export function removeAsset(chronicle: Chronicle, assetId: number): WriteResult<Asset> {
	return writeWithAssets(chronicle, (_db, actions) => actions.removeAsset(assetId));
}

export function removeEntry(chronicle: Chronicle, entryId: number): WriteResult<RemovedEntry> {
	return writeWithAssets(chronicle, (_db, actions) => actions.removeEntry(entryId));
}

/** Retries files whose rows were deleted but whose unlink failed or was interrupted. */
export function retryPendingDeletions(chronicle: Chronicle): AssetDeletionFailure[] {
	return drainPendingDeletions(chronicle, false);
}

/** The assets of an entry, in attachment order, with validated absolute paths. */
export function listAssets(db: DatabaseSync, entryId: number): Asset[] {
	const id = requireId(entryId, "entry id", "nothing was listed");
	requireEntry(db, id, "nothing was listed");
	const rows = db
		.prepare("SELECT id, entry_id, type, path, caption, role FROM assets WHERE entry_id = ? ORDER BY id")
		.all(id) as unknown as AssetRow[];
	if (rows.length === 0) return [];
	const dir = chronicleFolder(db);
	return rows.map((row) => assetFromRow(dir, row));
}

function attachAsset(
	db: DatabaseSync,
	input: AttachAssetInput,
	created: Map<string, string>,
	discarded: Map<string, string>,
): Asset {
	const entryId = requireId(input.entryId, "entryId", "nothing was attached");
	const source = requireSource(input.file);
	const caption = requireCaption(input.caption);
	const role = requireRole(input.role);
	return runAction(db, () => {
		const target = attachTarget(db, entryId);
		const { raw, stored } = extensionOf(source);
		const type = assetTypeFor(raw);
		const dir = chronicleFolder(db);
		const year = target.local_date.slice(0, 4);
		const month = target.local_date.slice(5, 7);
		const monthDir = ensureAssetMonthDir(dir, year, month);

		let targetFile: string | null = null;
		let storedPath = "";
		let fd: number | null = null;
		for (let attempt = 0; attempt < MAX_NUMBERING_ATTEMPTS; attempt++) {
			const allocated = db
				.prepare("UPDATE entries SET next_asset = next_asset + 1 WHERE id = ? RETURNING next_asset - 1 AS n")
				.get(entryId) as { n: number } | undefined;
			if (!allocated) throw new Error(`There is no entry with id ${entryId}; nothing was attached. Check the entry id first.`);
			const n = Number(allocated.n);
			const name = `${entryId}-${n}${stored ? `.${stored}` : ""}`;
			const candidatePath = `assets/${year}/${month}/${name}`;
			if (db.prepare("SELECT 1 FROM pending_deletions WHERE path = ?").get(candidatePath)) continue;
			const candidate = path.join(monthDir, name);
			if (lstatOrNull(candidate)) continue;
			try {
				fd = fs.openSync(
					candidate,
					fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
					0o600,
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
				throw new Error(
					`Could not create the asset file "${candidate}": ${errorMessage(error)}. Nothing was attached. ` +
						`Check the assets folder's permissions, then try again.`,
					{ cause: error },
				);
			}
			created.set(candidate, candidatePath);
			targetFile = candidate;
			storedPath = candidatePath;
			break;
		}
		if (targetFile === null || fd === null) {
			throw new Error(
				`Could not find a free asset file name for entry ${entryId} after ${MAX_NUMBERING_ATTEMPTS} attempts; nothing was attached. ` +
					`Check the assets/${year}/${month} folder for stray files or folders, then try again.`,
			);
		}

		try {
			fs.fchmodSync(fd, 0o600);
			copyAssetFile(source, fd, targetFile);
			fs.fsyncSync(fd);
			fs.closeSync(fd);
			fd = null;
			fsyncDirectory(path.dirname(targetFile));
			const row = db
				.prepare(
					"INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, ?, ?, ?, ?) RETURNING id, entry_id, type, path, caption, role",
				)
				.get(entryId, type, storedPath, caption, role) as unknown as AssetRow;
			touchEntry(db, entryId);
			return {
				id: Number(row.id),
				entryId,
				type,
				path: storedPath,
				caption,
				role,
				file: targetFile,
			};
		} catch (error) {
			if (fd !== null) {
				try {
					fs.closeSync(fd);
				} catch {
					// The original failure is what matters.
				}
			}
			created.delete(targetFile);
			if (!unlinkQuietly(targetFile)) discarded.set(targetFile, storedPath);
			throw error;
		}
	});
}

function copyAssetFile(source: string, destFd: number, target: string): void {
	let sourceFd: number;
	try {
		sourceFd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			throw new Error(`The file "${source}" does not exist; nothing was attached. Check the path, then try again.`);
		}
		if (code === "EISDIR") {
			throw new Error(`"${source}" is a directory, not a regular file; nothing was attached. Give the path of the file itself.`);
		}
		throw new Error(`Could not read "${source}": ${errorMessage(error)}. Nothing was attached. Check that it is readable, then try again.`, {
			cause: error,
		});
	}

	try {
		const info = fs.fstatSync(sourceFd);
		if (!info.isFile()) {
			const kind = info.isDirectory()
				? "a directory"
				: info.isFIFO()
					? "a named pipe"
					: info.isCharacterDevice() || info.isBlockDevice()
						? "a device"
						: "not a regular file";
			throw new Error(
				`Only regular files can be attached; "${source}" is ${kind}. Nothing was attached. Point to a regular file instead.`,
			);
		}
		const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
		let total = 0;
		while (true) {
			const want = Math.min(buffer.length, MAX_ASSET_BYTES + 1 - total);
			let read: number;
			try {
				read = fs.readSync(sourceFd, buffer, 0, want, null);
			} catch (error) {
				throw new Error(`Could not read "${source}": ${errorMessage(error)}. Nothing was attached. Check the file, then try again.`, {
					cause: error,
				});
			}
			if (read === 0) break;
			total += read;
			if (total > MAX_ASSET_BYTES) {
				throw new Error(
					`The file "${source}" is larger than the 10 MB limit (${MAX_ASSET_BYTES} bytes): ${total} bytes were read before stopping; ` +
						`nothing was attached. Crop it, compress it or make a smaller sample, then try again.`,
				);
			}
			try {
				writeAll(destFd, buffer, read);
			} catch (error) {
				throw new Error(
					`Could not write the asset file "${target}": ${errorMessage(error)}. Nothing was attached. ` +
						`Free some disk space or check the assets folder's permissions, then try again.`,
					{ cause: error },
				);
			}
		}
	} finally {
		fs.closeSync(sourceFd);
	}
}

function writeAll(fd: number, buffer: Buffer, length: number): void {
	let offset = 0;
	while (offset < length) {
		const written = fs.writeSync(fd, buffer, offset, length - offset);
		if (written <= 0) throw new Error("the write made no progress");
		offset += written;
	}
}

function attachTarget(db: DatabaseSync, entryId: number): EntryTargetRow {
	const row = db
		.prepare(
			`SELECT e.id, e.local_date, e.thread_id, t.status AS thread_status, t.title AS thread_title
			 FROM entries e LEFT JOIN threads t ON t.id = e.thread_id
			 WHERE e.id = ?`,
		)
		.get(entryId) as unknown as EntryTargetRow | undefined;
	if (!row) {
		throw new Error(`There is no entry with id ${entryId}; nothing was attached. Create the entry first, or check its id.`);
	}
	if (row.thread_status === "archived") {
		throw new Error(
			`Thread ${row.thread_id} "${row.thread_title}" is archived; nothing was attached. ` +
				`Reopen it with updateThread(db, ${row.thread_id}, { status: "open" }) or start another thread.`,
		);
	}
	return row;
}

function removeAssetFromDb(db: DatabaseSync, assetId: number): Asset {
	const id = requireId(assetId, "asset id", "nothing was removed");
	return runAction(db, () => {
		const row = db
			.prepare("SELECT id, entry_id, type, path, caption, role FROM assets WHERE id = ?")
			.get(id) as unknown as AssetRow | undefined;
		if (!row) {
			throw new Error(`There is no asset with id ${id}; nothing was removed. List the entry's assets to see the ids.`);
		}
		const dir = chronicleFolder(db);
		const asset = assetFromRow(dir, row);
		db.prepare("DELETE FROM assets WHERE id = ?").run(id);
		stagePending(db, row.path);
		touchEntry(db, row.entry_id);
		return asset;
	});
}

function removeEntryFromDb(db: DatabaseSync, entryId: number): RemovedEntry {
	const id = requireId(entryId, "entry id", "nothing was removed");
	return runAction(db, () => {
		requireEntry(db, id, "nothing was removed");
		const assetRows = db
			.prepare("SELECT id, entry_id, type, path, caption, role FROM assets WHERE entry_id = ? ORDER BY id")
			.all(id) as unknown as AssetRow[];
		const dir = assetRows.length > 0 ? chronicleFolder(db) : null;
		const assets = assetRows.map((row) => assetFromRow(dir!, row));
		const links = db
			.prepare("SELECT kind, target FROM links WHERE entry_id = ? ORDER BY kind, target")
			.all(id)
			.map((row) => ({ kind: String(row.kind) as Link["kind"], target: String(row.target) }));

		for (const row of assetRows) {
			stagePending(db, row.path);
			db.prepare("DELETE FROM assets WHERE id = ?").run(row.id);
		}
		db.prepare("DELETE FROM links WHERE entry_id = ?").run(id);
		db.prepare("DELETE FROM entries WHERE id = ?").run(id);
		return { entryId: id, assets, links };
	});
}

function runAction<T>(db: DatabaseSync, work: () => T): T {
	db.exec(`SAVEPOINT ${SAVEPOINT}`);
	try {
		const result = work();
		db.exec(`RELEASE ${SAVEPOINT}`);
		return result;
	} catch (error) {
		try {
			db.exec(`ROLLBACK TO ${SAVEPOINT}`);
			db.exec(`RELEASE ${SAVEPOINT}`);
		} catch {
			// The original failure is what the caller needs.
		}
		throw error;
	}
}

function stagePending(db: DatabaseSync, storedPath: string): void {
	db.prepare("INSERT INTO pending_deletions (path) VALUES (?) ON CONFLICT DO NOTHING").run(storedPath);
}

function touchEntry(db: DatabaseSync, entryId: number): void {
	const row = db.prepare("SELECT updated_at FROM entries WHERE id = ?").get(entryId) as { updated_at: string } | undefined;
	if (!row) return;
	const now = utcTimestamp();
	const next = now > row.updated_at ? now : utcTimestamp(new Date(Date.parse(row.updated_at) + 1000));
	db.prepare("UPDATE entries SET updated_at = ? WHERE id = ?").run(next, entryId);
}

function drainPendingDeletions(chronicle: Chronicle, touched: boolean): AssetDeletionFailure[] {
	const failures: AssetDeletionFailure[] = [];
	let hasPending = false;
	try {
		hasPending = chronicle.read((db) => db.prepare("SELECT 1 FROM pending_deletions LIMIT 1").get() !== undefined);
	} catch {
		if (!touched) return failures;
		hasPending = true;
	}
	if (!hasPending) return failures;

	try {
		chronicle.write((db) => {
			const rows = db.prepare("SELECT path FROM pending_deletions ORDER BY path").all();
			if (rows.length === 0) return;
			const dir = chronicleFolder(db);
			const hasAsset = db.prepare("SELECT 1 FROM assets WHERE path = ?");
			const clear = db.prepare("DELETE FROM pending_deletions WHERE path = ?");
			for (const row of rows) {
				const stored = String(row.path);
				if (hasAsset.get(stored)) {
					clear.run(stored);
					continue;
				}
				const resolution = inspectAssetFile(dir, stored);
				if (!resolution.ok) {
					failures.push({ path: stored, reason: resolution.reason });
					if (!resolution.retry) clear.run(stored);
					continue;
				}
				try {
					fs.unlinkSync(resolution.file);
					clear.run(stored);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") {
						clear.run(stored);
					} else {
						failures.push({ path: stored, file: resolution.file, reason: errorMessage(error) });
					}
				}
			}
		});
	} catch (error) {
		const reason = `could not retry pending deletions: ${errorMessage(error)}`;
		let pending: string[] = [];
		try {
			pending = chronicle.read((db) => db.prepare("SELECT path FROM pending_deletions ORDER BY path").all().map((row) => String(row.path)));
		} catch {
			pending = [];
		}
		for (const stored of pending) {
			if (!failures.some((failure) => failure.path === stored)) failures.push({ path: stored, reason });
		}
		if (pending.length === 0 && failures.length === 0) failures.push({ path: "pending_deletions", reason });
	}
	return failures;
}

function unlinkDiscarded(discarded: Map<string, string>): AssetDeletionFailure[] {
	const failures: AssetDeletionFailure[] = [];
	for (const [file, storedPath] of discarded) {
		try {
			fs.unlinkSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				failures.push({ path: storedPath, file, reason: errorMessage(error) });
			}
		}
	}
	return failures;
}

function unlinkQuietly(file: string): boolean {
	try {
		fs.unlinkSync(file);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function assetFromRow(dir: string, row: AssetRow): Asset {
	const resolution = inspectAssetFile(dir, row.path, true);
	if (!resolution.ok) throw new Error(resolution.reason);
	return {
		id: Number(row.id),
		entryId: Number(row.entry_id),
		type: row.type,
		path: row.path,
		caption: row.caption,
		role: row.role,
		file: resolution.file,
	};
}

function inspectAssetFile(dir: string, storedPath: string, allowMissingRoot = false): Resolution {
	const match = OWN_ASSET_PATH.exec(storedPath);
	if (!match) {
		return {
			ok: false,
			retry: false,
			reason: `Asset path "${storedPath}" is not in the form assets/YYYY/MM/<entry>-<n>[.ext]; refusing to use it. Fix the asset row or remove it by hand.`,
		};
	}
	const assets = path.join(dir, "assets");
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(assets);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			if (allowMissingRoot) return { ok: true, file: path.join(dir, ...storedPath.split("/")) };
			const link = lstatOrNull(assets);
			if (link?.isSymbolicLink()) {
				return {
					ok: false,
					retry: true,
					reason: `The assets folder "${assets}" is a dangling symbolic link; leaving the pending deletion in place. Restore the folder, then retry.`,
				};
			}
			return {
				ok: false,
				retry: true,
				reason: `The assets folder "${assets}" is missing (the disk may be unmounted); leaving the pending deletion in place. Restore the folder, then retry.`,
			};
		}
		return {
			ok: false,
			retry: true,
			reason: `Could not inspect the assets folder "${assets}": ${errorMessage(error)}.`,
		};
	}

	let current = assets;
	for (const segment of [String(match[1]), String(match[2])]) {
		current = path.join(current, segment);
		const existing = lstatOrNull(current);
		if (!existing) break;
		if (existing.isSymbolicLink()) {
			return {
				ok: false,
				retry: false,
				reason: `Asset path "${storedPath}" goes through a symbolic link at "${current}"; refusing to use it. Restore the folder or remove the link by hand.`,
			};
		}
		if (!existing.isDirectory()) {
			return {
				ok: false,
				retry: false,
				reason: `Asset path "${storedPath}" goes through "${current}", which is not a folder; refusing to use it. Check the assets folder.`,
			};
		}
		const real = fs.realpathSync(current);
		if (!isInside(realRoot, real)) {
			return {
				ok: false,
				retry: false,
				reason: `Asset path "${storedPath}" leads outside the assets folder (${current}); refusing to use it.`,
			};
		}
	}

	const file = path.join(dir, ...storedPath.split("/"));
	const found = lstatOrNull(file);
	if (found?.isSymbolicLink()) {
		return {
			ok: false,
			retry: false,
			reason: `Asset path "${storedPath}" is a symbolic link; refusing to use it. A regular asset file was expected.`,
		};
	}
	return { ok: true, file };
}

function ensureAssetMonthDir(dir: string, year: string, month: string): string {
	const assets = path.join(dir, "assets");
	ensureAssetRoot(assets);
	const realRoot = fs.realpathSync(assets);
	ensureChildAssetDir(path.join(assets, year), realRoot);
	const monthDir = path.join(assets, year, month);
	ensureChildAssetDir(monthDir, realRoot);
	return monthDir;
}

function ensureAssetRoot(assets: string): void {
	const existing = lstatOrNull(assets);
	if (!existing) {
		try {
			fs.mkdirSync(assets, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new Error(`Could not create the assets folder "${assets}": ${errorMessage(error)}. Nothing was attached.`, {
					cause: error,
				});
			}
		}
		fs.chmodSync(assets, 0o700);
		fsyncDirectory(path.dirname(assets));
		return;
	}
	let followed: fs.Stats;
	try {
		followed = fs.statSync(assets);
	} catch (error) {
		throw new Error(`Could not inspect the assets path "${assets}": ${errorMessage(error)}. Nothing was attached.`, { cause: error });
	}
	if (!followed.isDirectory()) {
		throw new Error(`The assets path "${assets}" is not a folder; nothing was attached. Move it out of the way or open the chronicle elsewhere.`);
	}
	fs.chmodSync(assets, 0o700);
}

function ensureChildAssetDir(target: string, realRoot: string): void {
	const existing = lstatOrNull(target);
	if (existing) {
		if (existing.isSymbolicLink()) {
			throw new Error(
				`The asset folder "${target}" is a symbolic link, not a real folder; nothing was attached. Replace it with a folder, then try again.`,
			);
		}
		if (!existing.isDirectory()) {
			throw new Error(`The asset path "${target}" is not a folder; nothing was attached. Move it out of the way, then try again.`);
		}
		fs.chmodSync(target, 0o700);
	} else {
		try {
			fs.mkdirSync(target, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new Error(`Could not create the asset folder "${target}": ${errorMessage(error)}. Nothing was attached.`, {
					cause: error,
				});
			}
		}
		const made = lstatOrNull(target);
		if (!made || made.isSymbolicLink() || !made.isDirectory()) {
			throw new Error(`The asset path "${target}" is not a real folder; nothing was attached. Check the assets folder.`);
		}
		fs.chmodSync(target, 0o700);
		fsyncDirectory(path.dirname(target));
	}
	const real = fs.realpathSync(target);
	if (!isInside(realRoot, real)) {
		throw new Error(`The asset folder "${target}" leads outside the assets folder; nothing was attached. Check the assets folder.`);
	}
}

function fsyncDirectory(dir: string): void {
	const fd = fs.openSync(dir, fs.constants.O_RDONLY);
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function extensionOf(source: string): { raw: string; stored: string | null } {
	const base = path.basename(source);
	const dot = base.lastIndexOf(".");
	const raw = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
	const stored = raw.length > 0 && raw.length <= MAX_EXTENSION && /^[a-z0-9]+$/.test(raw) ? raw : null;
	return { raw, stored };
}

function assetTypeFor(extension: string): AssetType {
	if (IMAGE_EXTENSIONS.has(extension)) return "image";
	if (VIDEO_EXTENSIONS.has(extension)) return "video";
	if (TEXT_EXTENSIONS.has(extension)) return "text";
	return "document";
}

function chronicleFolder(db: DatabaseSync): string {
	const location = db.location();
	if (typeof location !== "string" || location === "" || location === ":memory:") {
		throw new Error(
			"The chronicle is in memory, so it has no folder for assets; open it with openChronicle({ dir }) and use that folder.",
		);
	}
	return path.dirname(path.resolve(location));
}

function requireSource(value: unknown): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error("file must be a non-empty path to a regular file; nothing was attached.");
	}
	if (value.includes("\0")) throw new Error("file contains a null byte, so it cannot be a path; nothing was attached.");
	return value;
}

function requireCaption(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value !== "string") throw new Error("caption must be text; nothing was attached. Leave it out for an empty caption.");
	return value;
}

function requireRole(value: unknown): AssetRole | null {
	if (value === undefined || value === null) return null;
	if (value !== "before" && value !== "after") {
		throw new Error(`role "${String(value)}" is not one of before, after; nothing was attached. Leave it out for no role.`);
	}
	return value;
}

function requireId(value: unknown, label: string, outcome: string): number {
	if (!Number.isInteger(value) || (value as number) < 1) {
		throw new Error(`${label} must be an existing row's positive integer id; got ${String(value)}. ${capitalise(outcome)}.`);
	}
	return value as number;
}

function requireEntry(db: DatabaseSync, id: number, outcome: string): void {
	if (db.prepare("SELECT 1 FROM entries WHERE id = ?").get(id)) return;
	throw new Error(`There is no entry with id ${id}; ${outcome}. Check the entry id, or search for the entry first.`);
}

function lstatOrNull(file: string): fs.Stats | null {
	return fs.lstatSync(file, { throwIfNoEntry: false }) ?? null;
}

function isInside(folder: string, candidate: string): boolean {
	const relative = path.relative(folder, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function capitalise(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}
