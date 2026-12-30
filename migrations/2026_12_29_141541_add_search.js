/**
 * Full-text indexes of threads and projects, one row per thread or project
 * with the same id.
 *
 * Triggers on the tables only name the thread or project that changed, by
 * adding it to stale_threads or stale_projects. A trigger on those indexes it
 * anew from what the tables then say. So a migration that rebuilds a table has
 * to drop and recreate no more than index_thread or index_project, whichever
 * reads it, and the table's own triggers.
 *
 * Each entry that changes has its whole thread indexed anew, so changing
 * thousands of one thread's in a single write, as in merging threads, is slow.
 *
 * INSERT OR REPLACE fires no trigger for the row it deletes. Taking over an
 * alias or a project's name that way is provided for; replacing an entry by its
 * id with one in another thread is not. ON CONFLICT DO UPDATE is always safe.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function up(db) {
	db.exec(`
		CREATE VIRTUAL TABLE thread_search USING fts5(title, summary, tags, headlines, tokenize = 'porter unicode61');
		CREATE VIRTUAL TABLE project_search USING fts5(name, description, aliases, tokenize = 'porter unicode61');
		INSERT INTO thread_search (thread_search, rank) VALUES ('secure-delete', 1);
		INSERT INTO project_search (project_search, rank) VALUES ('secure-delete', 1);

		CREATE TABLE stale_threads (id INTEGER) STRICT;   -- always empty: index_thread handles a row as it comes in
		CREATE TABLE stale_projects (id INTEGER) STRICT;  -- the same, for index_project

		CREATE TRIGGER index_thread AFTER INSERT ON stale_threads BEGIN
		  DELETE FROM thread_search WHERE rowid = NEW.id;
		  INSERT INTO thread_search (rowid, title, summary, tags, headlines)
		  SELECT id, title, summary,
		    (SELECT group_concat(tag, char(10)) FROM (SELECT tag FROM thread_tags WHERE thread_id = NEW.id ORDER BY tag)),
		    (SELECT group_concat(headline, char(10)) FROM (SELECT headline FROM entries WHERE thread_id = NEW.id ORDER BY id))
		  FROM threads WHERE id = NEW.id;
		  DELETE FROM stale_threads;
		END;

		CREATE TRIGGER index_project AFTER INSERT ON stale_projects BEGIN
		  DELETE FROM project_search WHERE rowid = NEW.id;
		  INSERT INTO project_search (rowid, name, description, aliases)
		  SELECT id, name, description,
		    (SELECT group_concat(value, char(10)) FROM (SELECT value FROM project_aliases WHERE project_id = NEW.id ORDER BY kind, value))
		  FROM projects WHERE id = NEW.id;
		  DELETE FROM stale_projects;
		END;

		CREATE TRIGGER threads_inserted AFTER INSERT ON threads BEGIN
		  INSERT INTO stale_threads VALUES (NEW.id);
		END;
		CREATE TRIGGER threads_updated AFTER UPDATE OF id, title, summary ON threads BEGIN
		  INSERT INTO stale_threads SELECT OLD.id UNION SELECT NEW.id;
		END;
		CREATE TRIGGER threads_deleted AFTER DELETE ON threads BEGIN
		  INSERT INTO stale_threads VALUES (OLD.id);
		END;

		CREATE TRIGGER thread_tags_inserted AFTER INSERT ON thread_tags BEGIN
		  INSERT INTO stale_threads VALUES (NEW.thread_id);
		END;
		CREATE TRIGGER thread_tags_updated AFTER UPDATE ON thread_tags BEGIN
		  INSERT INTO stale_threads SELECT OLD.thread_id UNION SELECT NEW.thread_id;
		END;
		CREATE TRIGGER thread_tags_deleted AFTER DELETE ON thread_tags BEGIN
		  INSERT INTO stale_threads VALUES (OLD.thread_id);
		END;

		CREATE TRIGGER entries_inserted AFTER INSERT ON entries BEGIN
		  INSERT INTO stale_threads VALUES (NEW.thread_id);
		END;
		-- Moving a thread to another project sets thread_id too, to what it was, in each of its entries.
		CREATE TRIGGER entries_updated AFTER UPDATE OF id, thread_id, headline ON entries
		WHEN OLD.id IS NOT NEW.id OR OLD.thread_id IS NOT NEW.thread_id OR OLD.headline IS NOT NEW.headline BEGIN
		  INSERT INTO stale_threads SELECT OLD.thread_id UNION SELECT NEW.thread_id;
		END;
		CREATE TRIGGER entries_deleted AFTER DELETE ON entries BEGIN
		  INSERT INTO stale_threads VALUES (OLD.thread_id);
		END;

		-- Those that look in the index find the project that REPLACE took a name or alias from.
		CREATE TRIGGER projects_inserted AFTER INSERT ON projects BEGIN
		  INSERT INTO stale_projects SELECT NEW.id
		  UNION SELECT rowid FROM project_search WHERE name = NEW.name COLLATE NOCASE;
		END;
		CREATE TRIGGER projects_updated AFTER UPDATE OF id, name, description ON projects BEGIN
		  INSERT INTO stale_projects SELECT OLD.id UNION SELECT NEW.id
		  UNION SELECT rowid FROM project_search WHERE name = NEW.name COLLATE NOCASE;
		END;
		CREATE TRIGGER projects_deleted AFTER DELETE ON projects BEGIN
		  INSERT INTO stale_projects VALUES (OLD.id);
		END;

		CREATE TRIGGER project_aliases_inserted AFTER INSERT ON project_aliases BEGIN
		  INSERT INTO stale_projects SELECT NEW.project_id
		  UNION SELECT rowid FROM project_search WHERE instr(lower(aliases), lower(NEW.value));
		END;
		CREATE TRIGGER project_aliases_updated AFTER UPDATE ON project_aliases BEGIN
		  INSERT INTO stale_projects SELECT OLD.project_id UNION SELECT NEW.project_id
		  UNION SELECT rowid FROM project_search WHERE instr(lower(aliases), lower(NEW.value));
		END;
		CREATE TRIGGER project_aliases_deleted AFTER DELETE ON project_aliases BEGIN
		  INSERT INTO stale_projects VALUES (OLD.project_id);
		END;

		INSERT INTO stale_threads SELECT id FROM threads;
		INSERT INTO stale_projects SELECT id FROM projects;
	`);
}
