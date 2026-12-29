/**
 * Paths whose asset row was deleted in a committed write but whose file still
 * has to be unlinked. A crash or failed unlink leaves the path here so a later
 * write retries it; a row must never have a matching assets row.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function up(db) {
	db.exec(`
		CREATE TABLE pending_deletions (
		  path TEXT PRIMARY KEY CHECK (path GLOB 'assets/*' AND path NOT GLOB '*..*')
		) STRICT;
	`);
}
