import type { DatabaseSync } from "node:sqlite";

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

/** No results would read as "this project has no threads", and invite a duplicate. */
function requireProject(db: DatabaseSync, id: number): void {
	if (db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)) return;
	throw new Error(`There is no project with id ${id}. Search for the project to get its id, or leave it out to search the threads of all projects.`);
}
