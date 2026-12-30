# pi-chronicler

A [pi](https://pi.dev) extension that gives agents tools and skills to log the
work they have done, so you can later ask what happened and when.

**Status:** early development. Changes are listed in the
[changelog](https://github.com/ellnix/pi-chronicler/blob/main/CHANGELOG.md).

## Install

With Node 22.19 or later:

```sh
pi install npm:pi-chronicler      # the extension and its skill
npm install -g pi-chronicler      # the chronicle command, if you want it
```

From a checkout there is nothing to build: `pi install /path/to/pi-chronicler`,
and `npm link` in it for the command.

## Tools

| Tool | Does |
|---|---|
| `chronicle_search` | Finds entries, threads and projects |
| `chronicle_log` | Logs work as an entry, or updates one |
| `chronicle_thread` | Archives, reopens, renames, retags or moves a thread |
| `chronicle_delete` | Deletes an entry or asset that the same session logged |

The `chronicle-logging` skill tells agents what to log and when, so they do it
without being asked. A pi-quartermaster crew member gets neither tools nor skill.

The log is an SQLite database with a folder of assets beside it, in
`~/.local/share/chronicler` (or `$XDG_DATA_HOME/chronicler`; `CHRONICLER_DIR`
overrides both). It can be read without chronicler: see [SCHEMA.md](SCHEMA.md).

## CLI

`chronicle` reads and writes the same log from a terminal, for logging your own
work and for what the tools leave out.

| Command | Does |
|---|---|
| `chronicle entries [words]` | Lists today's entries; `--all`, `--day`, `--from`, `--to` for others |
| `chronicle threads [words]`, `projects [words]` | Lists them with their ids |
| `chronicle show <entry>` | One entry in full |
| `chronicle add <headline>` | Logs work as your own |
| `chronicle thread archive <id>`, `thread reopen <id>` | Closes a thread, or opens it again |
| `chronicle thread move <id> <project>` | Moves a thread and its entries to another project |
| `chronicle thread merge <from> <into>` | Moves one thread's entries to another and removes it |
| `chronicle project edit <id>` | Renames, describes, marks private, changes aliases |
| `chronicle delete entry <id>`, `delete asset <id>` | Deletes for good |
| `chronicle clean` | Deletes files in `assets/` that nothing refers to |

`--help` shows each command's options, and the reading commands and `add` take
`--json`. `delete`, `thread merge` and `clean` show what will go and ask first. They need a
terminal, and there is no flag to skip the question.

## Development

Needs Node 22.19 or later. `mise install` gets the pinned one.

| Command | Does |
|---|---|
| `npm test` | Runs the tests |
| `npm run check` | Type-checks |
| `npm run migration:new <name>` | Creates an empty migration |
| `npm run db:reset` | Recreates the throwaway database in `.dev/` |

Tests build their data with the factories in `tests/helpers/factories.ts`.
Failures print a seed; `SEED=<n> npm test` repeats the same data. Never put
data from a real log in this repository.

## License

MIT
