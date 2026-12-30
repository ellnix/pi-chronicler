import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Chronicle } from "./chronicle.ts";
import { nextUpdatedAt, type Link } from "./entries.ts";
import { isBusy } from "./sqlite.ts";

export type AssetType = "image" | "video" | "document" | "text";
export type AssetRole = "before" | "after";

export interface StoredAsset {
	id: number;
	entryId: number;
	type: AssetType;
	/** Relative to the chronicle's folder, with forward slashes. */
	path: string;
	caption: string;
	role: AssetRole | null;
}

export interface Asset extends StoredAsset {
	/** Absolute path. */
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
	removeAsset(assetId: number): StoredAsset;
	removeEntry(entryId: number): RemovedEntry;
}

export interface RemovedEntry {
	entryId: number;
	assets: StoredAsset[];
	links: Link[];
}

export interface AssetDeletionFailure {
	/** Stored path when the failure concerns one file. */
	path?: string;
	file?: string;
	reason: string;
}

export interface WriteResult<T> {
	result: T;
	/** Files whose rows are gone but which could not be unlinked; delete them by hand. */
	undeleted: AssetDeletionFailure[];
}

const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_EXTENSION = 16;
const OWN_ASSET_PATH = /^assets\/\d{4}\/\d{2}\/\d+-[0-9a-f]{8}(\.[a-z0-9]{1,16})?$/;
const IMAGE_EXTENSIONS = new Set("png jpg jpeg gif webp bmp tif tiff svg avif heic ico".split(" "));
const VIDEO_EXTENSIONS = new Set("mp4 m4v mov webm mkv avi mpg mpeg ogv 3gp wmv flv".split(" "));
const TEXT_EXTENSIONS = new Set(
	"txt text md markdown rst log csv tsv json jsonl yaml yml toml ini cfg conf xml html htm css scss less js mjs cjs jsx ts tsx py rb go rs java c h cpp hpp cs php sh bash zsh fish ps1 bat sql graphql tex".split(
		" ",
	),
);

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

/**
 * Runs `work` in one Chronicle write. Files attached through `actions.attach`
 * are removed if the write throws, including COMMIT failure. Row deletions
 * record their paths in pending_deletions in the same transaction and unlink
 * after commit; retries happen here and in retryPendingDeletions. After commit
 * this never throws: files that remain are returned in `undeleted`.
 */
export function writeWithAssets<T>(chronicle: Chronicle, work: (db: DatabaseSync, actions: AssetActions) => T): WriteResult<T> {
	const created = new Set<string>();
	let result: T;
	try {
		result = chronicle.write((db): unknown => {
			let active = true;
			let failure: unknown;
			const ensureActive = () => {
				if (!active) throw new Error("This asset write has already ended, or the callback returned a promise; start another writeWithAssets call.");
			};
			const run = <A>(action: () => A): A => {
				if (failure !== undefined) throw failure;
				if (!db.isTransaction) {
					failure = new Error("The write transaction was rolled back; this write is finished. Start a new writeWithAssets call.");
					throw failure;
				}
				try {
					return action();
				} catch (error) {
					failure = error;
					throw error;
				}
			};
			const actions: AssetActions = {
				attach: (input) => {
					ensureActive();
					return run(() => attachAsset(db, input, created));
				},
				removeAsset: (assetId) => {
					ensureActive();
					return run(() => removeAssetFromDb(db, assetId));
				},
				removeEntry: (entryId) => {
					ensureActive();
					return run(() => removeEntryFromDb(db, entryId));
				},
			};
			try {
				const value = work(db, actions);
				if (failure !== undefined) throw failure;
				return value;
			} finally {
				active = false;
			}
		}) as T;
	} catch (error) {
		for (const file of created) unlinkQuietly(file);
		throw error;
	}
	const undeleted = drainPendingDeletions(chronicle);
	return { result, undeleted };
}

export function removeAsset(chronicle: Chronicle, assetId: number): WriteResult<StoredAsset> {
	return writeWithAssets(chronicle, (_db, actions) => actions.removeAsset(assetId));
}

export function removeEntry(chronicle: Chronicle, entryId: number): WriteResult<RemovedEntry> {
	return writeWithAssets(chronicle, (_db, actions) => actions.removeEntry(entryId));
}

/** Retries files whose rows were deleted but whose unlink failed or was interrupted. */
export function retryPendingDeletions(chronicle: Chronicle): AssetDeletionFailure[] {
	return drainPendingDeletions(chronicle);
}

export interface OrphanedFile {
	/** Relative to the chronicle's folder, with forward slashes. */
	path: string;
	/** Absolute path. */
	file: string;
	bytes: number;
}

/**
 * Files named like our assets that no row refers to and that are not already
 * waiting to be deleted. Symlinks are not followed. Call it inside
 * `chronicle.write`: a file being attached is on disk before its row is
 * committed, and only the write lock keeps that from being seen.
 */
export function findOrphanedFiles(db: DatabaseSync): OrphanedFile[] {
	const known = new Set(
		db
			.prepare("SELECT path FROM assets UNION SELECT path FROM pending_deletions")
			.all()
			.map((row) => String(row.path)),
	);
	const dir = chronicleFolder(db);
	return filesBelow(dir, "assets")
		.filter((stored) => OWN_ASSET_PATH.test(stored) && !known.has(stored))
		.sort()
		.map((stored) => {
			const file = path.join(dir, ...stored.split("/"));
			return { path: stored, file, bytes: fs.lstatSync(file).size };
		});
}

export interface OrphanRemoval {
	removed: string[];
	/** Asked for but no longer orphaned, so left alone. */
	kept: string[];
	undeleted: AssetDeletionFailure[];
}

/** Deletes those of `paths` that are still orphaned once nothing else can write. */
export function removeOrphanedFiles(chronicle: Chronicle, paths: string[]): OrphanRemoval {
	return chronicle.write((db) => {
		const orphans = new Set(findOrphanedFiles(db).map((orphan) => orphan.path));
		const dir = chronicleFolder(db);
		const removal: OrphanRemoval = { removed: [], kept: [], undeleted: [] };
		for (const stored of paths) {
			if (!orphans.has(stored)) {
				removal.kept.push(stored);
				continue;
			}
			try {
				fs.unlinkSync(assetFile(dir, stored));
				removal.removed.push(stored);
			} catch (error) {
				removal.undeleted.push({ path: stored, file: path.join(dir, ...stored.split("/")), reason: errorMessage(error) });
			}
		}
		return removal;
	});
}

/** The assets of an entry, in the order they were attached. A file may be missing. */
export function listAssets(db: DatabaseSync, entryId: number): Asset[] {
	const id = requireId(entryId, "entry id", "nothing was listed");
	requireEntry(db, id, "nothing was listed");
	const rows = db
		.prepare("SELECT id, entry_id, type, path, caption, role FROM assets WHERE entry_id = ? ORDER BY id")
		.all(id) as unknown as AssetRow[];
	if (rows.length === 0) return [];
	const dir = chronicleFolder(db);
	return rows.map((row) => ({ ...assetFields(row), file: path.join(dir, ...row.path.split("/")) }));
}

export function getAsset(db: DatabaseSync, assetId: number): Asset {
	const id = requireId(assetId, "asset id", "nothing was read");
	const row = db.prepare("SELECT id, entry_id, type, path, caption, role FROM assets WHERE id = ?").get(id) as unknown as AssetRow | undefined;
	if (!row) throw new Error(`There is no asset with id ${id}. List the entry's assets to see the ids.`);
	return { ...assetFields(row), file: path.join(chronicleFolder(db), ...row.path.split("/")) };
}

function attachAsset(db: DatabaseSync, input: AttachAssetInput, created: Set<string>): Asset {
	const entryId = requireId(input.entryId, "entryId", "nothing was attached");
	const source = requireSource(input.file);
	const caption = requireCaption(input.caption);
	const role = requireRole(input.role);
	const target = attachTarget(db, entryId);
	const { raw, stored } = extensionOf(source);
	const type = assetTypeFor(raw);
	const dir = chronicleFolder(db);
	const year = target.local_date.slice(0, 4);
	const month = target.local_date.slice(5, 7);
	const monthDir = path.join(dir, "assets", year, month);
	try {
		fs.mkdirSync(monthDir, { recursive: true, mode: 0o700 });
	} catch (error) {
		throw new Error(`Could not create the asset folder "${monthDir}": ${errorMessage(error)}. Nothing was attached.`, { cause: error });
	}
	const name = `${entryId}-${randomBytes(4).toString("hex")}${stored ? `.${stored}` : ""}`;
	const storedPath = `assets/${year}/${month}/${name}`;
	const file = path.join(monthDir, name);
	let fd: number;
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
	try {
		fd = fs.openSync(file, flags, 0o600);
	} catch (error) {
		throw new Error(`Could not create "${file}": ${errorMessage(error)}. Nothing was attached. Try attaching again.`, { cause: error });
	}
	created.add(file);
	try {
		fs.fchmodSync(fd, 0o600);
		copyAssetFile(source, fd, file);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	const row = db
		.prepare("INSERT INTO assets (entry_id, type, path, caption, role) VALUES (?, ?, ?, ?, ?) RETURNING id, entry_id, type, path, caption, role")
		.get(entryId, type, storedPath, caption, role) as unknown as AssetRow;
	touchEntry(db, entryId);
	return { id: Number(row.id), entryId, type, path: storedPath, caption, role, file };
}

function copyAssetFile(source: string, destFd: number, target: string): void {
	let sourceFd: number;
	try {
		sourceFd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new Error(`The file "${source}" does not exist; nothing was attached. Check the path, then try again.`);
		if (code === "EISDIR") throw new Error(`"${source}" is a directory, not a regular file; nothing was attached. Give the path of the file itself.`);
		throw new Error(`Could not read "${source}": ${errorMessage(error)}. Nothing was attached. Check that it is readable, then try again.`, { cause: error });
	}
	try {
		const info = fs.fstatSync(sourceFd);
		if (!info.isFile()) {
			const kind = info.isDirectory() ? "a directory" : info.isFIFO() ? "a named pipe" : info.isCharacterDevice() || info.isBlockDevice() ? "a device" : "not a regular file";
			throw new Error(`Only regular files can be attached; "${source}" is ${kind}. Nothing was attached. Point to a regular file instead.`);
		}
		const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
		let total = 0;
		while (true) {
			const want = Math.min(buffer.length, MAX_ASSET_BYTES + 1 - total);
			let read: number;
			try {
				read = fs.readSync(sourceFd, buffer, 0, want, null);
			} catch (error) {
				throw new Error(`Could not read "${source}": ${errorMessage(error)}. Nothing was attached. Check the file, then try again.`, { cause: error });
			}
			if (read === 0) break;
			total += read;
			if (total > MAX_ASSET_BYTES) {
				let size = Math.max(total, info.size);
				try {
					size = Math.max(size, fs.fstatSync(sourceFd).size);
				} catch {
					// Keep the size already known.
				}
				throw new Error(
					`The file "${source}" is ${size} bytes, larger than the 10 MB limit (${MAX_ASSET_BYTES} bytes); nothing was attached. ` +
						`Crop it, compress it or make a smaller sample, then try again.`,
				);
			}
			try {
				fs.writeFileSync(destFd, buffer.subarray(0, read));
			} catch (error) {
				const reason = `Could not write "${target}": ${errorMessage(error)}. Nothing was attached. Free disk space or check permissions, then try again.`;
				throw new Error(reason, { cause: error });
			}
		}
	} finally {
		fs.closeSync(sourceFd);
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
		const message = `Thread ${row.thread_id} "${row.thread_title}" is archived; nothing was attached. Reopen it with updateThread(db, ${row.thread_id}, { status: "open" }).`;
		throw new Error(message);
	}
	return row;
}

function removeAssetFromDb(db: DatabaseSync, assetId: number): StoredAsset {
	const id = requireId(assetId, "asset id", "nothing was removed");
	const row = db.prepare("SELECT id, entry_id, type, path, caption, role FROM assets WHERE id = ?").get(id) as unknown as AssetRow | undefined;
	if (!row) throw new Error(`There is no asset with id ${id}; nothing was removed. List the entry's assets to see the ids.`);
	const asset = assetFields(row);
	db.prepare("DELETE FROM assets WHERE id = ?").run(id);
	stagePending(db, row.path);
	touchEntry(db, row.entry_id);
	return asset;
}

function removeEntryFromDb(db: DatabaseSync, entryId: number): RemovedEntry {
	const id = requireId(entryId, "entry id", "nothing was removed");
	requireEntry(db, id, "nothing was removed");
	const assetRows = db.prepare("SELECT id, entry_id, type, path, caption, role FROM assets WHERE entry_id = ? ORDER BY id").all(id) as unknown as AssetRow[];
	const assets = assetRows.map(assetFields);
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
}

function stagePending(db: DatabaseSync, storedPath: string): void {
	db.prepare("INSERT INTO pending_deletions (path) VALUES (?) ON CONFLICT DO NOTHING").run(storedPath);
}

function touchEntry(db: DatabaseSync, entryId: number): void {
	const row = db.prepare("SELECT updated_at FROM entries WHERE id = ?").get(entryId) as { updated_at: string } | undefined;
	if (!row) return;
	db.prepare("UPDATE entries SET updated_at = ? WHERE id = ?").run(nextUpdatedAt(row.updated_at), entryId);
}

function drainPendingDeletions(chronicle: Chronicle): AssetDeletionFailure[] {
	let pending: string[];
	try {
		pending = chronicle.read((db) =>
			db
				.prepare("SELECT path FROM pending_deletions ORDER BY path")
				.all()
				.map((row) => String(row.path)),
		);
	} catch (error) {
		return [{ reason: errorMessage(error) }];
	}
	if (pending.length === 0) return [];
	const failures: AssetDeletionFailure[] = [];
	try {
		chronicle.write((db) => {
			const rows = db.prepare("SELECT path FROM pending_deletions ORDER BY path").all();
			if (rows.length === 0) return;
			const dir = chronicleFolder(db);
			const clear = db.prepare("DELETE FROM pending_deletions WHERE path = ?");
			for (const row of rows) {
				const stored = String(row.path);
				try {
					const file = assetFile(dir, stored);
					try {
						fs.unlinkSync(file);
						clear.run(stored);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") clear.run(stored);
						else failures.push({ path: stored, file, reason: errorMessage(error) });
					}
				} catch (error) {
					failures.push({ path: stored, reason: errorMessage(error) });
				}
			}
		});
	} catch (error) {
		failures.length = 0;
		const busy = isBusy(error) || isBusy((error as { cause?: unknown } | null)?.cause);
		const reason = busy
			? "Another session is busy, so the pending file was not deleted yet; try again later."
			: `Could not delete the pending file: ${errorMessage(error)}`;
		for (const stored of pending) failures.push({ path: stored, reason });
	}
	return failures;
}

/** The regular files under `relative`, also relative. A missing folder has none. */
function filesBelow(dir: string, relative: string): string[] {
	let items: fs.Dirent[];
	try {
		items = fs.readdirSync(path.join(dir, relative), { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new Error(`Could not read "${path.join(dir, relative)}": ${errorMessage(error)}.`, { cause: error });
	}
	return items.flatMap((item) => {
		const name = `${relative}/${item.name}`;
		if (item.isDirectory()) return filesBelow(dir, name);
		return item.isFile() ? [name] : [];
	});
}

function assetFields(row: AssetRow): StoredAsset {
	return {
		id: Number(row.id),
		entryId: Number(row.entry_id),
		type: row.type,
		path: row.path,
		caption: row.caption,
		role: row.role,
	};
}

function assetFile(dir: string, storedPath: string): string {
	if (!OWN_ASSET_PATH.test(storedPath)) {
		throw new Error(`Asset path "${storedPath}" is not in the form assets/YYYY/MM/<entry>-<8 hex>[.ext]; refusing to use it.`);
	}
	const assets = path.join(dir, "assets");
	let realRoot: string;
	try {
		realRoot = fs.realpathSync(assets);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`The assets folder "${assets}" is missing (the disk may be unmounted); leaving pending deletions in place.`);
		}
		throw new Error(`Could not inspect the assets folder "${assets}": ${errorMessage(error)}.`);
	}
	const file = path.join(dir, ...storedPath.split("/"));
	let realFolder: string;
	try {
		realFolder = fs.realpathSync(path.dirname(file));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return file;
		throw new Error(`Could not inspect "${path.dirname(file)}": ${errorMessage(error)}.`);
	}
	const relative = path.relative(realRoot, realFolder);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error(`Asset path "${storedPath}" leads outside the assets folder; refusing to use it.`);
	}
	return file;
}

function extensionOf(source: string): { raw: string; stored: string | null } {
	const base = path.basename(source);
	const dot = base.lastIndexOf(".");
	const raw = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
	return { raw, stored: raw.length > 0 && raw.length <= MAX_EXTENSION && /^[a-z0-9]+$/.test(raw) ? raw : null };
}

function assetTypeFor(extension: string): AssetType {
	return IMAGE_EXTENSIONS.has(extension) ? "image" : VIDEO_EXTENSIONS.has(extension) ? "video" : TEXT_EXTENSIONS.has(extension) ? "text" : "document";
}

function chronicleFolder(db: DatabaseSync): string {
	const location = db.location();
	if (typeof location !== "string" || location === "" || location === ":memory:") {
		throw new Error("The chronicle is in memory, so it has no folder for assets; open it with openChronicle({ dir }).");
	}
	return path.dirname(path.resolve(location));
}

function requireSource(value: unknown): string {
	if (typeof value !== "string" || value.trim() === "") throw new Error("file must be a non-empty path to a regular file; nothing was attached.");
	return value;
}

function requireCaption(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value !== "string") throw new Error("caption must be text; nothing was attached. Leave it out for an empty caption.");
	return value;
}

function requireRole(value: unknown): AssetRole | null {
	if (value === undefined || value === null) return null;
	if (value !== "before" && value !== "after") throw new Error(`role "${String(value)}" is not one of before, after; nothing was attached. Leave it out for no role.`);
	return value;
}

function requireId(value: unknown, label: string, outcome: string): number {
	if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`${label} must be a positive integer id; got ${String(value)}; ${outcome}.`);
	return value as number;
}

function requireEntry(db: DatabaseSync, id: number, outcome: string): void {
	if (db.prepare("SELECT 1 FROM entries WHERE id = ?").get(id)) return;
	throw new Error(`There is no entry with id ${id}; ${outcome}. Check the entry id, or search for the entry first.`);
}

function unlinkQuietly(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch {
		// The failed write is the error to report.
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
