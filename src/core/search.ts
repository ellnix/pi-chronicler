import type { DatabaseSync } from "node:sqlite";
import { listAssets, type Asset } from "./assets.ts";
import type { EntryStatus, Link } from "./entries.ts";

const DEFAULT_LIMIT = 10;

export interface ProjectSearch {
	/** Any of its words may match. Without any, the most recently active come first. */
	query?: string;
	limit?: number;
}

export interface ThreadSearch extends ProjectSearch {
	projectId?: number;
}

export interface FoundThread {
	id: number;
	projectId: number;
	/** The project's name. */
	project: string;
	/** Its project is private: ask the user before showing any of this to others. */
	private: boolean;
	title: string;
	summary: string;
	tags: string[];
	status: "open" | "archived";
	/** The user's calendar day of the latest work, or null if there is none yet. */
	lastActivity: string | null;
}

export interface FoundProject {
	id: number;
	name: string;
	description: string;
	private: boolean;
	aliases: { kind: "remote" | "path" | "name"; value: string }[];
	/** As for a thread, counting entries outside threads too. */
	lastActivity: string | null;
}

export interface EntrySearch {
	entryId?: number;
	/** Every word must occur in the headline, why or detail, ignoring case. */
	query?: string;
	threadId?: number;
	projectId?: number;
	/** Calendar days, inclusive. Work matches if any of its days is in the range. */
	from?: string;
	to?: string;
	limit?: number;
}

export interface FoundEntry {
	id: number;
	headline: string;
	why: string | null;
	detail: string | null;
	status: EntryStatus;
	/** The entry or its project is private: ask the user before showing it to others. */
	private: boolean;
	startedOn: string;
	localDate: string;
	projectId: number | null;
	project: string | null;
	threadId: number | null;
	thread: string | null;
	threadStatus: "open" | "archived" | null;
	sessionId: string | null;
	links: Link[];
	assets: Asset[];
}

/** Newest first. `total` counts every match, also those past the limit. */
export function searchEntries(
	db: DatabaseSync,
	{ entryId, query = "", threadId, projectId, from, to, limit }: EntrySearch = {},
): { entries: FoundEntry[]; total: number } {
	if (projectId !== undefined) requireProject(db, projectId);
	if (threadId !== undefined && !db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId)) {
		throw new Error(`There is no thread with id ${threadId}. Search for the thread to get its id, or leave it out.`);
	}
	for (const day of [from, to]) if (day !== undefined) requireDay(day);
	if (from !== undefined && to !== undefined && from > to) throw new Error(`from ${from} is after to ${to}. Swap them.`);
	const size = checkedLimit(limit);
	const rows = db
		.prepare(`
			SELECT e.id, e.headline, e.why, e.detail, e.status, e.private OR coalesce(p.private, 0) AS private,
			  e.started_on AS startedOn, e.local_date AS localDate, e.project_id AS projectId, p.name AS project,
			  e.thread_id AS threadId, t.title AS thread, t.status AS threadStatus, e.session_id AS sessionId
			FROM entries e LEFT JOIN projects p ON p.id = e.project_id LEFT JOIN threads t ON t.id = e.thread_id
			WHERE (:entryId IS NULL OR e.id = :entryId)
			  AND (:threadId IS NULL OR e.thread_id = :threadId)
			  AND (:projectId IS NULL OR e.project_id = :projectId)
			  AND (:from IS NULL OR e.local_date >= :from)
			  AND (:to IS NULL OR e.started_on <= :to)
			ORDER BY e.happened_at DESC, e.id DESC
		`)
		.all({ entryId: entryId ?? null, threadId: threadId ?? null, projectId: projectId ?? null, from: from ?? null, to: to ?? null });
	// Matched here because SQLite folds the case of ASCII letters only.
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	const matching = rows.filter((row) => {
		const text = `${row.headline}\n${row.why ?? ""}\n${row.detail ?? ""}`.toLowerCase();
		return words.every((word) => text.includes(word));
	});
	const links = db.prepare("SELECT kind, target FROM links WHERE entry_id = ? ORDER BY kind, target");
	const entries = matching.slice(0, size).map(
		(row) =>
			({
				...row,
				private: row.private === 1,
				links: links.all(row.id as number).map((link) => ({ ...link })),
				assets: listAssets(db, row.id as number),
			}) as unknown as FoundEntry,
	);
	return { entries, total: matching.length };
}

export function projectSummary(db: DatabaseSync, id: number): { name: string; private: boolean } {
	const row = db.prepare("SELECT name, private FROM projects WHERE id = ?").get(id);
	return { name: String(row?.name ?? ""), private: row?.private === 1 };
}

/** An open thread of the project with this title, ignoring case and outer spaces. */
export function openThreadTitled(db: DatabaseSync, projectId: number, title: string): { id: number; lastActivity: string | null } | undefined {
	const wanted = title.trim().toLowerCase();
	const rows = db
		.prepare(`
			SELECT t.id, t.title, (SELECT max(local_date) FROM entries WHERE thread_id = t.id) AS lastActivity
			FROM threads t WHERE t.project_id = ? AND t.status = 'open' ORDER BY t.id
		`)
		.all(projectId);
	const found = rows.find((row) => String(row.title).trim().toLowerCase() === wanted);
	return found && { id: Number(found.id), lastActivity: found.lastActivity as string | null };
}

/** Undefined if there is no such thread. */
export function threadProject(db: DatabaseSync, id: number): number | undefined {
	const row = db.prepare("SELECT project_id FROM threads WHERE id = ?").get(id);
	return row ? Number(row.project_id) : undefined;
}

// Weights are in the order of the index's columns. A title says what a thread
// is about; one of its many headlines may only mention it.
const THREAD_RANK = "bm25(thread_search, 4, 2, 4, 1)";
// Paths fill the aliases with words like "home" that say little.
const PROJECT_RANK = "bm25(project_search, 4, 2, 1)";

export function searchThreads(db: DatabaseSync, { query, projectId, limit }: ThreadSearch = {}): FoundThread[] {
	if (projectId !== undefined) requireProject(db, projectId);
	const match = matchAnyWord(query);
	const rows = db
		.prepare(`
			SELECT t.id, t.project_id AS projectId, p.name AS project, p.private, t.title, t.summary, t.status,
			  (SELECT max(local_date) FROM entries WHERE thread_id = t.id) AS lastActivity
			FROM threads t JOIN projects p ON p.id = t.project_id
			${match ? "JOIN thread_search ON thread_search.rowid = t.id" : ""}
			WHERE t.project_id = coalesce(:projectId, t.project_id) ${match ? "AND thread_search MATCH :match" : ""}
			ORDER BY ${match ? THREAD_RANK : "t.status = 'archived'"}, lastActivity DESC, t.id DESC
			LIMIT :limit
		`)
		.all({ projectId: projectId ?? null, limit: checkedLimit(limit), ...(match && { match }) });
	const tags = db.prepare("SELECT tag FROM thread_tags WHERE thread_id = ? ORDER BY tag");
	return rows.map(
		(row) =>
			({
				...row,
				private: row.private === 1,
				tags: tags.all(row.id as number).map(({ tag }) => tag),
			}) as FoundThread,
	);
}

export function searchProjects(db: DatabaseSync, { query, limit }: ProjectSearch = {}): FoundProject[] {
	const match = matchAnyWord(query);
	const rows = db
		.prepare(`
			SELECT p.id, p.name, p.description, p.private,
			  (SELECT max(local_date) FROM entries WHERE project_id = p.id) AS lastActivity
			FROM projects p
			${match ? "JOIN project_search ON project_search.rowid = p.id WHERE project_search MATCH :match" : ""}
			ORDER BY ${match ? `${PROJECT_RANK}, ` : ""}lastActivity DESC, p.id DESC
			LIMIT :limit
		`)
		.all({ limit: checkedLimit(limit), ...(match && { match }) });
	const aliases = db.prepare("SELECT kind, value FROM project_aliases WHERE project_id = ? ORDER BY kind, value");
	return rows.map(
		(row) =>
			({
				...row,
				private: row.private === 1,
				aliases: aliases.all(row.id as number).map((alias) => ({ ...alias })),
			}) as FoundProject,
	);
}

/**
 * An FTS5 expression, or undefined if there is nothing to look for. Words are
 * split where the index splits them, so "offline-sync" also finds "sync while
 * offline". Quoted, none of them can be an operator.
 */
function matchAnyWord(query = ""): string | undefined {
	const words = query.match(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu);
	return words?.map((word) => `"${word}"`).join(" OR ");
}

/** SQLite would take a negative limit for no limit, and fail on a fraction without saying why. */
function checkedLimit(limit = DEFAULT_LIMIT): number {
	if (Number.isSafeInteger(limit) && limit > 0) return limit;
	throw new Error(`The limit must be a whole number of at least 1, not ${limit}. Leave it out for ${DEFAULT_LIMIT} results.`);
}

function requireDay(day: string): void {
	const parsed = new Date(`${day}T00:00:00Z`);
	if (/^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day)) return;
	throw new Error(`"${day}" is not a calendar day as YYYY-MM-DD.`);
}

/** No results would read as "this project has no threads", and invite a duplicate. */
function requireProject(db: DatabaseSync, id: number): void {
	if (db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)) return;
	throw new Error(`There is no project with id ${id}. Search for the project to get its id, or leave it out to search all projects.`);
}
