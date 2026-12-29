/** @param {import("node:sqlite").DatabaseSync} db */
export function up(db) {
	db.exec(`
		CREATE TABLE projects (
		  id INTEGER PRIMARY KEY AUTOINCREMENT,          -- never reused, here and below
		  name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (trim(name) <> ''),  -- as the user would say it
		  description TEXT NOT NULL,                     -- one line
		  private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1))  -- 1 = every entry in it is private
		) STRICT;

		CREATE TABLE project_aliases (
		  project_id INTEGER NOT NULL REFERENCES projects(id),
		  kind TEXT NOT NULL CHECK (kind IN ('remote', 'path', 'name')),
		  value TEXT NOT NULL CHECK (trim(value) <> ''),  -- remote: host/owner/repo; path: absolute folder
		  PRIMARY KEY (kind, value)
		) STRICT;
		-- Names ignore case, as in projects. Paths and remotes do not.
		CREATE UNIQUE INDEX project_aliases_name ON project_aliases(value COLLATE NOCASE) WHERE kind = 'name';

		-- An effort within one project, made of one or more entries.
		CREATE TABLE threads (
		  id INTEGER PRIMARY KEY AUTOINCREMENT,
		  project_id INTEGER NOT NULL REFERENCES projects(id),
		  title TEXT NOT NULL CHECK (trim(title) <> ''),
		  summary TEXT NOT NULL,                         -- one line: what this effort is
		  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'archived')),
		  UNIQUE (id, project_id)                        -- target of the foreign key in entries
		) STRICT;

		CREATE TABLE thread_tags (
		  thread_id INTEGER NOT NULL REFERENCES threads(id),
		  tag TEXT NOT NULL CHECK (tag <> '' AND tag NOT GLOB '*[^a-z0-9-]*'),  -- lowercase, hyphenated
		  PRIMARY KEY (thread_id, tag)
		) STRICT;

		-- One goal, like a pull request: not one per step taken towards it.
		CREATE TABLE entries (
		  id INTEGER PRIMARY KEY AUTOINCREMENT,
		  project_id INTEGER REFERENCES projects(id),    -- NULL = belongs to no project
		  thread_id INTEGER,                             -- NULL = one-off work
		  headline TEXT NOT NULL CHECK (trim(headline) <> ''),
		  why TEXT,                                      -- why it mattered
		  detail TEXT,
		  status TEXT NOT NULL CHECK (status IN ('done', 'in_progress', 'abandoned', 'reverted')),
		  private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1)),  -- 1 = ask before sharing
		  source TEXT NOT NULL CHECK (source IN ('agent', 'user')),      -- user = reported by the user
		  started_on TEXT NOT NULL CHECK (started_on IS date(started_on)),  -- the user's calendar day work began
		  local_date TEXT NOT NULL CHECK (local_date IS date(local_date)),  -- the user's calendar day of happened_at
		  happened_at TEXT NOT NULL CHECK (happened_at IS strftime('%Y-%m-%dT%H:%M:%SZ', happened_at)),  -- UTC, latest work
		  logged_at TEXT NOT NULL CHECK (logged_at IS strftime('%Y-%m-%dT%H:%M:%SZ', logged_at)),        -- UTC
		  updated_at TEXT NOT NULL CHECK (updated_at IS strftime('%Y-%m-%dT%H:%M:%SZ', updated_at)),     -- UTC
		  session_id TEXT,                               -- pi session that logged it
		  CHECK (started_on <= local_date),
		  CHECK (thread_id IS NULL OR project_id IS NOT NULL),
		  -- An entry's thread is always in the entry's project.
		  FOREIGN KEY (thread_id, project_id) REFERENCES threads(id, project_id) ON UPDATE CASCADE
		) STRICT;
		CREATE INDEX entries_local_date ON entries(local_date);
		CREATE INDEX entries_project ON entries(project_id, local_date);
		CREATE INDEX entries_thread ON entries(thread_id, project_id, local_date);

		CREATE TABLE assets (
		  id INTEGER PRIMARY KEY AUTOINCREMENT,
		  entry_id INTEGER NOT NULL REFERENCES entries(id),
		  type TEXT NOT NULL CHECK (type IN ('image', 'video', 'document', 'text')),
		  path TEXT NOT NULL UNIQUE CHECK (path GLOB 'assets/*' AND path NOT GLOB '*..*'),  -- relative to the database's folder
		  caption TEXT NOT NULL,
		  role TEXT CHECK (role IN ('before', 'after'))  -- NULL = neither
		) STRICT;
		CREATE INDEX assets_entry ON assets(entry_id);

		CREATE TABLE links (
		  entry_id INTEGER NOT NULL REFERENCES entries(id),
		  kind TEXT NOT NULL CHECK (kind IN ('commit', 'pr', 'url', 'file')),
		  target TEXT NOT NULL,
		  PRIMARY KEY (entry_id, kind, target)
		) STRICT;

		-- What may go in anything shown to other people.
		CREATE VIEW reportable AS
		SELECT
		  e.id, p.name AS project, t.title AS thread, e.headline, e.why, e.detail, e.status,
		  e.source, e.started_on, e.local_date, e.happened_at, e.project_id, e.thread_id
		FROM entries e
		LEFT JOIN projects p ON p.id = e.project_id
		LEFT JOIN threads t ON t.id = e.thread_id
		WHERE e.status <> 'reverted' AND e.private = 0 AND coalesce(p.private, 0) = 0;
	`);
}
