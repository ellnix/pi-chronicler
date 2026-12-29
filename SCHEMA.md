# Reading the chronicle

`chronicle.db` is a log of work done, in SQLite. Read it with any SQLite
client; `sqlite3 -readonly chronicle.db .schema` shows every table, with
comments on the columns.

**Do not write to it directly.** Chronicler's own tools keep dates, projects
and asset files consistent.

## What is in it

- **entries**: the log itself. One entry is one goal, like a pull request.
- **projects**: codebases, clients or areas of life. An entry may have none.
- **threads**: a larger effort within one project, made of several entries.
- **assets**: files belonging to an entry. `path` is relative to the folder
  this document is in.
- **links**: commits, pull requests, URLs and files an entry refers to.
- **project_aliases**: git remotes, folders and other names of a project.
- **thread_tags**: words to find a thread by.
- **migrations**: changes made to the schema so far. Of no interest to readers.
- **pending_deletions**: internal, paths whose asset rows are gone but whose
  files still need deleting. Never write to it.
- **thread_search**, **project_search** (and the tables SQLite keeps behind
  them), **stale_threads**, **stale_projects**: internal, kept up to date by
  triggers. Never write to them. You may search with `thread_search MATCH`,
  where `rowid` is the thread's id.

## Rules

- **Use the `reportable` view for anything other people will see.** It leaves
  out private and reverted work.
- **Private is a request, not a lock.** Like a do-not-track header, it relies on
  the reader to respect it. Ask the user before showing private work to anyone
  else. An entry is private if it or its project is marked so.
- **Use `local_date` for days**, not `happened_at`, which is in UTC.
- **Work can span days.** It began on `started_on` and was last worked on on
  `local_date`, so a day or range matches if it overlaps the two.
- **Look at `status`.** Only `done` means finished.

## Examples

What was done today:

```sql
SELECT p.name AS project, e.headline, e.status
FROM entries e LEFT JOIN projects p ON p.id = e.project_id
WHERE date('now', 'localtime') BETWEEN e.started_on AND e.local_date
ORDER BY p.name, e.happened_at;
```

Finished work from December that can be shown to others, with its images:

```sql
SELECT r.project, r.headline, r.why, a.path, a.caption, a.role
FROM reportable r LEFT JOIN assets a ON a.entry_id = r.id AND a.type = 'image'
WHERE r.status = 'done' AND r.started_on <= '2026-12-31' AND r.local_date >= '2026-12-01'
ORDER BY r.happened_at, r.id;
```

When each thread was last active:

```sql
SELECT t.title, t.status, max(e.local_date) AS last_active
FROM threads t LEFT JOIN entries e ON e.thread_id = t.id
GROUP BY t.id ORDER BY last_active DESC;
```

## Backups

Before an update changes the schema, a copy goes in `backups/`, named after the
first change it was made for. If that update was tried again later, the newest
copy ends in `.latest.db`. To restore one, close every session that uses
chronicler, delete `chronicle.db-wal` and `chronicle.db-shm`, and replace
`chronicle.db` with the copy.

Backups made before an update still hold a deleted entry or asset: restoring
one brings those rows back, though the deleted files do not come back. Deleting
removes rows and files and overwrites deleted row content in the database, but
backups and an uncheckpointed WAL can still hold old bytes, and deleted
headlines may remain in full-text index segments until they are rewritten.
