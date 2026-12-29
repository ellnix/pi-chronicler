/** Each factory inserts a valid row, with `overrides` on top, and returns it. */

import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { faker } from "@faker-js/faker";
import { utcTimestamp } from "../../src/core/time.ts";

export type Row = Record<string, SQLInputValue>;

export function insert(db: DatabaseSync, table: string, row: Row): Row & { id: number } {
	const columns = Object.keys(row);
	const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) RETURNING *`;
	return db.prepare(sql).get(...Object.values(row)) as Row & { id: number };
}

export function createProject(db: DatabaseSync, overrides: Row = {}) {
	return insert(db, "projects", {
		name: `${faker.company.name()} ${faker.string.alphanumeric(6)}`,
		description: faker.company.catchPhrase(),
		...overrides,
	});
}

export function createThread(db: DatabaseSync, overrides: Row = {}) {
	return insert(db, "threads", {
		project_id: overrides.project_id ?? createProject(db).id,
		title: faker.hacker.phrase(),
		summary: faker.lorem.sentence(),
		...overrides,
	});
}

export function createEntry(db: DatabaseSync, overrides: Row = {}) {
	const happened = faker.date.recent({ days: 90 });
	const day = overrides.local_date ?? happened.toISOString().slice(0, 10);
	return insert(db, "entries", {
		headline: faker.git.commitMessage(),
		why: faker.helpers.maybe(() => faker.lorem.sentence()) ?? null,
		detail: faker.helpers.maybe(() => faker.lorem.paragraph()) ?? null,
		status: faker.helpers.arrayElement(["done", "in_progress", "abandoned"]),
		source: faker.helpers.arrayElement(["agent", "user"]),
		started_on: day,
		local_date: day,
		happened_at: utcTimestamp(happened),
		logged_at: utcTimestamp(happened),
		updated_at: utcTimestamp(happened),
		...overrides,
	});
}
