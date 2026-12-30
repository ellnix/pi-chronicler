import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { updateEntry } from "./entries.ts";

export type ThreadStatus = "open" | "archived";

export interface CreateThreadInput {
	projectId: number;
	title: string;
	summary?: string;
	/** Normalised to lowercase, hyphenated words. */
	tags?: string[];
}

export interface ThreadChanges {
	title?: string;
	summary?: string;
	/** Replaces the whole set. Omit it to keep the tags; [] clears them. */
	tags?: string[];
	status?: ThreadStatus;
	/** Moves the thread; every entry in it follows through ON UPDATE CASCADE. A thread cannot have none. */
	projectId?: number | null;
}

export interface Thread {
	id: number;
	projectId: number;
	title: string;
	summary: string;
	status: ThreadStatus;
	tags: string[];
}

type ThreadRow = {
	id: number;
	project_id: number;
	title: string;
	summary: string;
	status: ThreadStatus;
};

const STATUSES: ThreadStatus[] = ["open", "archived"];

export function createThread(db: DatabaseSync, input: CreateThreadInput): Thread {
	requireId(input.projectId, "projectId");
	requireProject(db, input.projectId);
	const title = requireText(input.title, "title");
	const summary = requireString(input.summary ?? "", "summary");
	const tags = normaliseTags(input.tags ?? []);
	const row = db
		.prepare("INSERT INTO threads (project_id, title, summary) VALUES (?, ?, ?) RETURNING id, project_id, title, summary, status")
		.get(input.projectId, title, summary) as unknown as ThreadRow;
	replaceTags(db, row.id, tags);
	return threadOf(db, row);
}

/**
 * Only the fields given change. `tags` replaces the set, `status: "archived"`
 * archives and `status: "open"` reopens, and `projectId` moves the thread
 * (the entries in it follow, so their project stays their thread's).
 */
export function updateThread(db: DatabaseSync, id: number, changes: ThreadChanges): Thread {
	requireId(id, "thread id");
	const row = threadRow(db, id);
	if (!row) throw new Error(`There is no thread with id ${id}; nothing was changed. Find the thread's id first, or create one.`);

	if (row.status === "archived" && changes.projectId !== undefined && changes.projectId !== row.project_id && changes.status !== "open") {
		throw new Error(
			`Thread ${id} "${row.title}" is archived; its entries cannot be moved with it. ` +
				`Reopen it in the same call with updateThread(db, ${id}, { status: "open", projectId: ${changes.projectId} }), or start another thread.`,
		);
	}

	const columns: [string, SQLInputValue][] = [];
	const set = (column: string, value: SQLInputValue) => {
		if (row[column as keyof ThreadRow] !== value) columns.push([column, value]);
	};
	if (changes.title !== undefined) set("title", requireText(changes.title, "title"));
	if (changes.summary !== undefined) set("summary", requireString(changes.summary, "summary"));
	if (changes.status !== undefined) {
		if (!STATUSES.includes(changes.status)) {
			throw new Error(`status "${String(changes.status)}" is not one of ${STATUSES.join(", ")}; nothing was changed.`);
		}
		set("status", changes.status);
	}
	if (changes.projectId !== undefined) {
		if (changes.projectId === null) throw new Error(`A thread must belong to a project; projectId cannot be null. Nothing was changed.`);
		requireId(changes.projectId, "projectId");
		requireProject(db, changes.projectId);
		set("project_id", changes.projectId);
	}

	let tags: string[] | undefined;
	if (changes.tags !== undefined) {
		tags = normaliseTags(changes.tags);
		if (tags.join("\0") !== threadTags(db, id).join("\0")) replaceTags(db, id, tags);
		else tags = undefined;
	}
	if (columns.length === 0 && tags === undefined) {
		throw new Error(`The update to thread ${id} changes nothing; nothing was written. Give at least one field that differs.`);
	}

	const sql = `UPDATE threads SET ${columns.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ? RETURNING id, project_id, title, summary, status`;
	const updated = columns.length > 0
		? (db.prepare(sql).get(...columns.map(([, value]) => value), id) as unknown as ThreadRow)
		: row;
	return threadOf(db, updated);
}

export function getThread(db: DatabaseSync, id: number): Thread {
	requireId(id, "thread id");
	const row = threadRow(db, id);
	if (!row) throw new Error(`There is no thread with id ${id}; nothing was changed. Find the thread's id first, or create one.`);
	return threadOf(db, row);
}

/** Both threads, if the first can be merged into the second; otherwise it throws why not. */
export function mergeableThreads(db: DatabaseSync, fromId: number, intoId: number): { from: Thread; into: Thread } {
	const from = getThread(db, fromId);
	const into = getThread(db, intoId);
	if (from.id === into.id) throw new Error(`Thread ${from.id} cannot be merged into itself; nothing was changed.`);
	if (from.projectId !== into.projectId) {
		throw new Error(
			`Thread ${from.id} is in project ${from.projectId} and thread ${into.id} in project ${into.projectId}; ` +
				`nothing was changed. Move a thread first with updateThread.`,
		);
	}
	for (const thread of [from, into]) {
		if (thread.status !== "archived") continue;
		throw new Error(
			`Thread ${thread.id} "${thread.title}" is archived; nothing was changed. ` +
				`Reopen it with updateThread(db, ${thread.id}, { status: "open" }).`,
		);
	}
	return { from, into };
}

/**
 * Moves every entry of one thread to another of the same project, gives that
 * one the tags of both and removes the emptied thread, with its title and
 * summary. Call it inside `chronicle.write`.
 */
export function mergeThreads(db: DatabaseSync, fromId: number, intoId: number): Thread {
	const { from, into } = mergeableThreads(db, fromId, intoId);
	for (const row of db.prepare("SELECT id FROM entries WHERE thread_id = ? ORDER BY id").all(from.id)) {
		updateEntry(db, Number(row.id), { threadId: into.id });
	}
	const tags = [...new Set([...into.tags, ...from.tags])];
	if (tags.length > into.tags.length) updateThread(db, into.id, { tags });
	db.prepare("DELETE FROM thread_tags WHERE thread_id = ?").run(from.id);
	db.prepare("DELETE FROM threads WHERE id = ?").run(from.id);
	return getThread(db, into.id);
}

function threadOf(db: DatabaseSync, row: ThreadRow): Thread {
	return {
		id: row.id,
		projectId: row.project_id,
		title: row.title,
		summary: row.summary,
		status: row.status,
		tags: threadTags(db, row.id),
	};
}

function threadRow(db: DatabaseSync, id: number): ThreadRow | undefined {
	return db.prepare("SELECT id, project_id, title, summary, status FROM threads WHERE id = ?").get(id) as unknown as ThreadRow | undefined;
}

function threadTags(db: DatabaseSync, id: number): string[] {
	return db.prepare("SELECT tag FROM thread_tags WHERE thread_id = ? ORDER BY tag").all(id).map((row) => String(row.tag));
}

function replaceTags(db: DatabaseSync, id: number, tags: string[]): void {
	db.prepare("DELETE FROM thread_tags WHERE thread_id = ?").run(id);
	const insert = db.prepare("INSERT INTO thread_tags (thread_id, tag) VALUES (?, ?)");
	for (const tag of tags) insert.run(id, tag);
}

/** "Front End", "front_end" and "front-end" are one word the schema can store. */
function normaliseTags(tags: string[]): string[] {
	if (!Array.isArray(tags)) throw new Error("tags must be an array of words; nothing was changed.");
	return [...new Set(tags.map(normaliseTag))];
}

function normaliseTag(raw: string): string {
	if (typeof raw !== "string") throw new Error(`Each tag must be a word, not ${String(raw)}; nothing was changed.`);
	let tag = "";
	// Programming-language signs get words, so C++, C# and C stay distinct.
	// A leading # is a hashtag, only a separator; c# and f# name a language.
	const readable = raw
		.toLowerCase()
		.replace(/\+/g, "-plus-")
		.replace(/([a-z])#/g, "$1-sharp-")
		.replace(/#/g, "-");
	for (const char of readable.normalize("NFD").replace(/\p{M}/gu, "")) {
		if (/^[a-z0-9]$/.test(char)) tag += char;
		else if (/\p{L}|\p{N}/u.test(char)) {
			throw new Error(
				`Tag "${raw}" cannot hold "${char}": threads store only lowercase ASCII letters, digits and hyphens. ` +
					`Give the whole tag romanised, in ASCII, instead.`,
			);
		} else tag += "-";
	}
	tag = tag.replace(/-+/g, "-").replace(/^-|-$/g, "");
	if (tag === "") {
		throw new Error(`Tag "${raw}" has no letters or digits after normalising; nothing was changed. Give a word made of ASCII letters or digits.`);
	}
	return tag;
}

function requireProject(db: DatabaseSync, id: number): void {
	if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)) {
		throw new Error(`There is no project with id ${id}; nothing was changed. Create it, or pass an id that exists.`);
	}
}

function requireId(id: unknown, label: string): void {
	if (!Number.isInteger(id) || (id as number) < 1) {
		throw new Error(`${label} must be the id of an existing row, a positive integer; got ${String(id)}. Nothing was changed.`);
	}
}

function requireText(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`${label} must not be blank; give one line of text. Nothing was changed.`);
	}
	return value;
}

function requireString(value: unknown, label: string): string {
	if (typeof value !== "string") throw new Error(`${label} must be text; nothing was changed.`);
	return value;
}
