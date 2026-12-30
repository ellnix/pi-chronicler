import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { clock, localDay, resolveWorkedAt, utcTimestamp, type Clock, type LocalMoment, type TimeOptions } from "./time.ts";

export type EntryStatus = "done" | "in_progress" | "abandoned" | "reverted";
export type EntrySource = "agent" | "user";
export type LinkKind = "commit" | "pr" | "url" | "file";

export interface Link {
	kind: LinkKind;
	target: string;
}

export interface CreateEntryInput {
	headline: string;
	why?: string | null;
	detail?: string | null;
	status?: EntryStatus;
	source?: EntrySource;
	private?: boolean;
	/** Omit or null for one-off work; a thread gives the entry its project. */
	threadId?: number | null;
	projectId?: number | null;
	/** The user's calendar day work began; defaults to the day of workedAt. */
	startedOn?: string;
	/** The user's local day, optionally with a time (YYYY-MM-DDTHH:MM); defaults to now. */
	workedAt?: string;
	links?: Link[];
	sessionId?: string | null;
}

/** What was recorded is wrong; these are the right values, set exactly. */
export interface DateCorrection {
	startedOn?: string;
	workedAt?: string;
}

export interface EntryChanges {
	headline?: string;
	why?: string | null;
	detail?: string | null;
	status?: EntryStatus;
	source?: EntrySource;
	private?: boolean;
	/** Omit to keep; null for one-off work. A new thread gives the entry its project. */
	threadId?: number | null;
	projectId?: number | null;
	/** Later work only: moves happened_at and local_date. Never moves started_on. */
	workedAt?: string;
	/** Fixes wrong dates, earlier or later. Use this instead of workedAt, not with it. */
	correctDates?: DateCorrection;
	/** Added, never replaced. */
	links?: Link[];
	/** The same write attaches files, so no field needs to differ. */
	attaching?: boolean;
}

export interface Entry {
	id: number;
	projectId: number | null;
	threadId: number | null;
	headline: string;
	why: string | null;
	detail: string | null;
	status: EntryStatus;
	private: boolean;
	source: EntrySource;
	startedOn: string;
	localDate: string;
	happenedAt: string;
	loggedAt: string;
	updatedAt: string;
	sessionId: string | null;
	links: Link[];
	/** Set when a given workedAt did not move the dates, saying why and what to do. */
	notice?: string;
}

type EntryRow = {
	id: number;
	project_id: number | null;
	thread_id: number | null;
	headline: string;
	why: string | null;
	detail: string | null;
	status: EntryStatus;
	private: number;
	source: EntrySource;
	started_on: string;
	local_date: string;
	happened_at: string;
	logged_at: string;
	updated_at: string;
	session_id: string | null;
};

type ThreadInfo = { id: number; project_id: number; title: string; status: "open" | "archived" };

const STATUSES: EntryStatus[] = ["done", "in_progress", "abandoned", "reverted"];
const SOURCES: EntrySource[] = ["agent", "user"];
const KINDS: LinkKind[] = ["commit", "pr", "url", "file"];

/** Timestamps have second resolution: a held or rewound clock still moves updated_at forward. */
export function nextUpdatedAt(current: string, now: string = utcTimestamp()): string {
	return now > current ? now : utcTimestamp(new Date(Date.parse(current) + 1000));
}

/** Creates one goal. The user's clock can be set with `options` (tests do). */
export function createEntry(db: DatabaseSync, input: CreateEntryInput, options: TimeOptions = {}): Entry {
	const zone = clock(options);
	const nowAt = zone.now();
	const now = utcTimestamp(nowAt);
	const moment = resolveWorkedAt(input.workedAt, { timeZone: zone.timeZone, now: nowAt });
	const startedOn = input.startedOn === undefined ? moment.localDate : requireDay(input.startedOn, moment.today, "startedOn");
	if (startedOn > moment.localDate) {
		throw new Error(`startedOn ${startedOn} is after the day worked (${moment.localDate}); nothing was changed. Give a day on or before it.`);
	}
	const headline = requireText(input.headline, "headline");
	const status = enumValue(input.status ?? "done", STATUSES, "status");
	const source = enumValue(input.source ?? "agent", SOURCES, "source");
	const isPrivate = requireBoolean(input.private ?? false);
	const wantedLinks = validatedLinks(input.links ?? []);
	const { threadId, projectId } = threadAndProjectForCreate(db, input);
	assertOpen(db, threadId);

	const row = db
		.prepare(
			`INSERT INTO entries
				(project_id, thread_id, headline, why, detail, status, private, source,
				 started_on, local_date, happened_at, logged_at, updated_at, session_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
		)
		.get(
			projectId,
			threadId,
			headline,
			nullableText(input.why, "why"),
			nullableText(input.detail, "detail"),
			status,
			isPrivate,
			source,
			startedOn,
			moment.localDate,
			moment.happenedAt,
			now,
			now,
			nullableText(input.sessionId, "sessionId"),
		) as unknown as EntryRow;
	addLinks(db, row.id, wantedLinks);
	return entryOf(db, row);
}

/**
 * Only the fields given change. `workedAt` is later work and moves happened_at
 * and local_date forward; `correctDates` sets what was recorded wrong exactly,
 * earlier or later; without either the dates stay as they are. A bare day on
 * the stored local_date means more work that day, not a move back. Links are
 * added, and updated_at moves on every successful update.
 */
export function updateEntry(db: DatabaseSync, id: number, changes: EntryChanges, options: TimeOptions = {}): Entry {
	requireId(id, "entry id");
	const row = entryRow(db, id);
	if (!row) throw new Error(`There is no entry with id ${id}; nothing was changed. Find the entry's id first, or create one.`);
	// An archived thread is read-only, including moving an entry out of it.
	assertOpen(db, row.thread_id);
	if (changes.threadId !== undefined && changes.threadId !== null) {
		requireId(changes.threadId, "threadId");
		assertOpen(db, changes.threadId);
	}

	if (changes.correctDates !== undefined && changes.workedAt !== undefined) {
		throw new Error(
			"workedAt records more work, but correctDates says what was recorded is wrong; give one or the other, not both. Nothing was changed.",
		);
	}
	if (changes.correctDates !== undefined && changes.correctDates.startedOn === undefined && changes.correctDates.workedAt === undefined) {
		throw new Error("correctDates is empty; give startedOn, workedAt or both as the right values. Nothing was changed.");
	}

	const zone = clock(options);
	const nowAt = zone.now();
	const now = utcTimestamp(nowAt);
	const columns: [string, SQLInputValue][] = [];
	const set = (column: string, value: SQLInputValue) => {
		if (row[column as keyof EntryRow] !== value) columns.push([column, value]);
	};
	if (changes.headline !== undefined) set("headline", requireText(changes.headline, "headline"));
	if (changes.why !== undefined) set("why", nullableText(changes.why, "why"));
	if (changes.detail !== undefined) set("detail", nullableText(changes.detail, "detail"));
	if (changes.status !== undefined) set("status", enumValue(changes.status, STATUSES, "status"));
	if (changes.source !== undefined) set("source", enumValue(changes.source, SOURCES, "source"));
	if (changes.private !== undefined) set("private", requireBoolean(changes.private));

	const placement = threadAndProjectForUpdate(db, row, changes);
	set("thread_id", placement.threadId);
	set("project_id", placement.projectId);

	let notice: string | undefined;
	if (changes.workedAt !== undefined) {
		const moment = resolveWorkedAt(changes.workedAt, { timeZone: zone.timeZone, now: nowAt });
		const dates = laterWork(moment, row, changes.workedAt);
		for (const [column, value] of dates.columns) set(column, value);
		notice = dates.notice;
	}
	if (changes.correctDates !== undefined) {
		for (const [column, value] of correctedDates(changes.correctDates, row, zone, nowAt)) set(column, value);
	}

	const newLinks = newLinksFor(db, row.id, changes.links ?? []);
	if (columns.length === 0 && newLinks.length === 0 && !changes.attaching) {
		throw new Error(
			`The update to entry ${id} changes nothing; nothing was written. Give a field whose value differs, ` +
				`links that are not attached yet, or later work after ${row.happened_at} on ${row.local_date}.`,
		);
	}

	const next = nextUpdatedAt(row.updated_at, now);
	columns.push(["updated_at", next]);
	const sql = `UPDATE entries SET ${columns.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ? RETURNING *`;
	const updated = db.prepare(sql).get(...columns.map(([, value]) => value), id) as unknown as EntryRow;
	for (const link of newLinks) {
		db.prepare("INSERT INTO links (entry_id, kind, target) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(id, link.kind, link.target);
	}
	return entryOf(db, updated, notice);
}

/**
 * Date columns follow the instant of the latest work, and never go back: a
 * clock moved west, or a repeated hour resolving to its first occurrence, can
 * put a later instant on an earlier local day. A wrong date is fixed with
 * updateEntry's correctDates, which this notice points to.
 */
function laterWork(moment: LocalMoment, row: EntryRow, workedAt: string): { columns: [string, string][]; notice?: string } {
	if (moment.happenedAt > row.happened_at && moment.localDate >= row.local_date) {
		return { columns: [["happened_at", moment.happenedAt], ["local_date", moment.localDate]] };
	}
	return {
		columns: [],
		notice:
			`Dates were left at ${row.happened_at} (local day ${row.local_date}): "${workedAt}" is not later work there. ` +
			`To fix a wrong date use correctDates: { workedAt: "..." }, with startedOn too if the work spanned days; ` +
			`to record more work give a later day or time, or omit workedAt for wording, status or links only.`,
	};
}

/**
 * Sets the recorded dates exactly. A bare day that is the stored local_date
 * keeps the recorded time. One-day work moves both days with workedAt; work
 * that spanned days keeps started_on, unless the correction goes before it,
 * which needs startedOn too.
 */
function correctedDates(correction: DateCorrection, row: EntryRow, zone: Clock, nowAt: Date): [string, string][] {
	const today = localDay(nowAt, zone);
	const startedOn = correction.startedOn === undefined ? undefined : requireDay(correction.startedOn, today, "correctDates.startedOn");
	const fixed = correction.workedAt;
	const moment = fixed === undefined ? undefined : resolveWorkedAt(fixed, { timeZone: zone.timeZone, now: nowAt });
	const localDate = moment?.localDate ?? row.local_date;
	const bareSameDay = fixed !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(fixed) && moment?.localDate === row.local_date;
	const happenedAt = bareSameDay || moment === undefined ? row.happened_at : moment.happenedAt;

	let newStart = startedOn ?? row.started_on;
	if (startedOn === undefined && moment !== undefined && moment.localDate !== row.local_date) {
		if (row.started_on === row.local_date) newStart = moment.localDate; // one day of work, moved
		else if (moment.localDate < row.started_on) {
			throw new Error(
				`correctDates.workedAt is ${moment.localDate}, before started_on ${row.started_on}; the work spanned ${row.started_on} to ${row.local_date}. ` +
					`Give correctDates.startedOn as well so both dates can be set. Nothing was changed.`,
			);
		}
	}
	if (newStart > localDate) {
		throw new Error(`correctDates.startedOn ${newStart} is after the day worked ${localDate}; nothing was changed. Give a day on or before it.`);
	}
	return [["started_on", newStart], ["local_date", localDate], ["happened_at", happenedAt]];
}

function entryOf(db: DatabaseSync, row: EntryRow, notice?: string): Entry {
	const links = db
		.prepare("SELECT kind, target FROM links WHERE entry_id = ? ORDER BY kind, target")
		.all(row.id)
		.map((link) => ({ kind: String(link.kind) as LinkKind, target: String(link.target) }));
	return {
		id: row.id,
		projectId: row.project_id,
		threadId: row.thread_id,
		headline: row.headline,
		why: row.why,
		detail: row.detail,
		status: row.status,
		private: row.private === 1,
		source: row.source,
		startedOn: row.started_on,
		localDate: row.local_date,
		happenedAt: row.happened_at,
		loggedAt: row.logged_at,
		updatedAt: row.updated_at,
		sessionId: row.session_id,
		links,
		...(notice ? { notice } : {}),
	};
}

function entryRow(db: DatabaseSync, id: number): EntryRow | undefined {
	return db.prepare("SELECT * FROM entries WHERE id = ?").get(id) as unknown as EntryRow | undefined;
}

function threadAndProjectForCreate(db: DatabaseSync, input: CreateEntryInput): { threadId: number | null; projectId: number | null } {
	const threadId = input.threadId ?? null;
	const projectId = input.projectId ?? null;
	if (threadId === null) return { threadId, projectId: optionalProject(db, projectId) };
	requireId(threadId, "threadId");
	const thread = threadInfo(db, threadId);
	if (projectId !== null && projectId !== thread.project_id) mismatchedProject(thread, projectId);
	return { threadId, projectId: thread.project_id };
}

function threadAndProjectForUpdate(db: DatabaseSync, row: EntryRow, changes: EntryChanges): { threadId: number | null; projectId: number | null } {
	let threadId = row.thread_id;
	let projectId = row.project_id;
	if (changes.threadId !== undefined) {
		if (changes.threadId === null) {
			threadId = null;
			projectId = changes.projectId === undefined ? row.project_id : optionalProject(db, changes.projectId);
		} else {
			requireId(changes.threadId, "threadId");
			const thread = threadInfo(db, changes.threadId);
			if (changes.projectId !== undefined && changes.projectId !== thread.project_id) mismatchedProject(thread, changes.projectId);
			threadId = thread.id;
			projectId = thread.project_id;
		}
	} else if (changes.projectId !== undefined) {
		if (threadId !== null) {
			const thread = threadInfo(db, threadId);
			if (changes.projectId !== thread.project_id) mismatchedProject(thread, changes.projectId);
		} else projectId = optionalProject(db, changes.projectId);
	}
	return { threadId, projectId };
}

function optionalProject(db: DatabaseSync, id: number | null): number | null {
	if (id === null) return null;
	requireId(id, "projectId");
	requireProject(db, id);
	return id;
}

function requireProject(db: DatabaseSync, id: number): void {
	if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)) {
		throw new Error(`There is no project with id ${id}; nothing was changed. Create it, or pass an id that exists.`);
	}
}

function threadInfo(db: DatabaseSync, id: number): ThreadInfo {
	const thread = db.prepare("SELECT id, project_id, title, status FROM threads WHERE id = ?").get(id) as unknown as ThreadInfo | undefined;
	if (!thread) throw new Error(`There is no thread with id ${id}; nothing was changed. Find the thread's id first, or create one.`);
	return thread;
}

function assertOpen(db: DatabaseSync, threadId: number | null): void {
	if (threadId === null) return;
	const thread = threadInfo(db, threadId);
	if (thread.status === "archived") {
		throw new Error(
			`Thread ${thread.id} "${thread.title}" is archived; nothing was written. ` +
				`Reopen it with updateThread(db, ${thread.id}, { status: "open" }) or start another thread.`,
		);
	}
}

function mismatchedProject(thread: ThreadInfo, given: number | null): never {
	throw new Error(
		`An entry in thread ${thread.id} must be in its project ${thread.project_id}, but project ${String(given)} was given; ` +
			`nothing was changed. Omit projectId, pass ${thread.project_id}, or move the thread with updateThread.`,
	);
}

function newLinksFor(db: DatabaseSync, entryId: number, links: Link[]): Link[] {
	const wanted = validatedLinks(links);
	const have = new Set(
		db.prepare("SELECT kind, target FROM links WHERE entry_id = ?").all(entryId).map((row) => `${row.kind}\0${row.target}`),
	);
	return wanted.filter((link) => !have.has(`${link.kind}\0${link.target}`));
}

function validatedLinks(links: Link[]): Link[] {
	if (!Array.isArray(links)) throw new Error("links must be an array of { kind, target }; nothing was changed.");
	const unique = new Map<string, Link>();
	for (const link of links) {
		if (!link || typeof link !== "object") throw new Error(`Each link needs a kind and a target; nothing was changed.`);
		if (!KINDS.includes(link.kind)) {
			throw new Error(`Link kind "${String(link.kind)}" is not one of ${KINDS.join(", ")}; nothing was changed.`);
		}
		if (typeof link.target !== "string" || link.target.trim() === "") {
			throw new Error(`A link of kind "${link.kind}" needs a target; nothing was changed.`);
		}
		unique.set(`${link.kind}\0${link.target}`, link);
	}
	return [...unique.values()];
}

function addLinks(db: DatabaseSync, entryId: number, links: Link[]): void {
	const insert = db.prepare("INSERT INTO links (entry_id, kind, target) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
	for (const link of links) insert.run(entryId, link.kind, link.target);
}

function enumValue<T extends string>(value: unknown, allowed: T[], label: string): T {
	if (!allowed.includes(value as T)) {
		throw new Error(`${label} "${String(value)}" is not one of ${allowed.join(", ")}; nothing was changed.`);
	}
	return value as T;
}

function requireBoolean(value: unknown): number {
	if (typeof value !== "boolean") throw new Error(`private must be true or false; nothing was changed.`);
	return value ? 1 : 0;
}

function nullableText(value: unknown, label: string): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") throw new Error(`${label} must be text or null; nothing was changed.`);
	return value;
}

function requireText(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`${label} must not be blank; give one line of text. Nothing was changed.`);
	}
	return value;
}

function requireId(id: unknown, label: string): void {
	if (!Number.isInteger(id) || (id as number) < 1) {
		throw new Error(`${label} must be the id of an existing row, a positive integer; got ${String(id)}. Nothing was changed.`);
	}
}

function requireDay(day: unknown, today: string, label: string): string {
	if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
		throw new Error(`${label} must be a local day as YYYY-MM-DD; got ${String(day)}. Nothing was changed.`);
	}
	const parsed = new Date(`${day}T00:00:00Z`);
	if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
		throw new Error(`${label} "${day}" is not a calendar day; nothing was changed.`);
	}
	if (day > today) throw new Error(`${label} ${day} is in the future (today is ${today}); nothing was changed.`);
	return day;
}
