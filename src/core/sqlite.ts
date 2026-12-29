import type { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;

export function isBusy(error: unknown): boolean {
	// The low byte is the kind of error, the rest a detail of it.
	return ((error as { errcode?: number } | null)?.errcode ?? 0) % 256 === SQLITE_BUSY;
}

/**
 * Transactions are synchronous. Async work would carry on after its
 * transaction had ended, outside the lock and beyond any rollback.
 */
export function refuseAsync(result: unknown): void {
	if (typeof (result as PromiseLike<unknown> | null)?.then !== "function") return;
	Promise.resolve(result).catch(() => {}); // It may fail too, once the transaction is gone.
	throw new Error("it is async, so it would outlive the transaction it runs in");
}

/** Rows read one by one would be read after the transaction, and block others until then. */
function refuseIterator(result: unknown): void {
	const iterator = result as Iterator<unknown> | null;
	if (typeof iterator?.next !== "function") return;
	iterator.return?.(); // Once started, it holds on to what it saw even after a rollback.
	throw new Error("Return rows, not an iterator over them.");
}

/** Undoes everything if `work` throws. Cannot be nested. */
export function transaction<T>(db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", work: () => T): T {
	if (db.isTransaction) throw new Error("A read or write is already under way; use the database it was given.");
	db.exec(begin);
	try {
		const result = work();
		refuseAsync(result);
		refuseIterator(result);
		db.exec("COMMIT");
		return result;
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}
