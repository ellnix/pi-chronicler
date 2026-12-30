# Changelog

## [Unreleased]

## [0.1.0]
First release.
### Added
- A permanent log of finished work: an SQLite database with a folder of
  assets beside it, in `~/.local/share/chronicler`. Entries belong to
  projects and threads, and can hold links and files of up to 10 MB each.
  The database is backed up before a migration, and `SCHEMA.md` describes
  it for other programs (#1, #9, #10, #11, #12, #13).
- A pi extension with four tools: `chronicle_search`, `chronicle_log`,
  `chronicle_thread` and `chronicle_delete`, which only deletes what the same
  session logged. Each session is told the date and which project its
  directory belongs to. pi-quartermaster crew members get none of this (#14).
- The `chronicle-logging` skill, which tells agents what to log and when, so
  that they do it without being asked (#15).
- The `chronicle` command, for reading and adding to the log from a terminal,
  and for what the tools leave out: merging threads, editing projects,
  deleting any entry or asset, and cleaning up unused files. Whatever deletes
  or merges asks first (#16).
