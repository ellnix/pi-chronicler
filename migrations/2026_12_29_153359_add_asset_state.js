/**
 * Keeps asset ids and per-entry file numbers from being reused, and records
 * paths whose row is gone but whose file still needs deleting.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function up(db) {
	db.exec(`
		CREATE TABLE new_assets (
		  id INTEGER PRIMARY KEY AUTOINCREMENT,
		  entry_id INTEGER NOT NULL REFERENCES entries(id),
		  type TEXT NOT NULL CHECK (type IN ('image', 'video', 'document', 'text')),
		  path TEXT NOT NULL UNIQUE CHECK (path GLOB 'assets/*' AND path NOT GLOB '*..*'),
		  caption TEXT NOT NULL,
		  role TEXT CHECK (role IN ('before', 'after'))
		) STRICT;
		INSERT INTO new_assets (id, entry_id, type, path, caption, role)
		  SELECT id, entry_id, type, path, caption, role FROM assets;
		DROP TABLE assets;
		ALTER TABLE new_assets RENAME TO assets;
		CREATE INDEX assets_entry ON assets(entry_id);

		ALTER TABLE entries ADD COLUMN next_asset INTEGER NOT NULL DEFAULT 1;

		CREATE TABLE pending_deletions (
		  path TEXT PRIMARY KEY CHECK (path GLOB 'assets/*' AND path NOT GLOB '*..*')
		) STRICT;
	`);

	const next = new Map();
	for (const row of db.prepare("SELECT entry_id, path FROM assets").all()) {
		const match = /(?:^|\/)\d+-(\d+)(?:\.[^/]*)?$/.exec(String(row.path));
		if (!match) continue;
		const entryId = Number(row.entry_id);
		next.set(entryId, Math.max(next.get(entryId) ?? 1, Number(match[1]) + 1));
	}
	const update = db.prepare("UPDATE entries SET next_asset = ? WHERE id = ?");
	for (const [entryId, value] of next) update.run(value, entryId);
}
