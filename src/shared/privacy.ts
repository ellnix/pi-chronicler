import type { DatabaseSync } from "node:sqlite";
import { projectSummary } from "../core/search.ts";

/** What has to be said after a thread has moved, if that made its entries less private. */
export function exposureWarning(db: DatabaseSync, fromProject: number, toProject: number): string | undefined {
	if (!projectSummary(db, fromProject).private || projectSummary(db, toProject).private) return undefined;
	return "It left a private project: its entries are no longer private unless marked so themselves.";
}
