# pi-chronicler

A [pi](https://pi.dev) extension that gives agents tools and skills to log the
work they have done, so you can later ask what happened and when.

**Status:** early development. The extension and its tools work; the skills and
the command line do not exist yet.

## Install

From a checkout, with Node 22.19 or later; nothing to build or `npm install`:

```sh
pi install /path/to/pi-chronicler
```

## Tools

| Tool | Does |
|---|---|
| `chronicle_search` | Finds entries, threads and projects |
| `chronicle_log` | Logs work as an entry, or updates one |
| `chronicle_thread` | Archives, reopens, renames, retags or moves a thread |
| `chronicle_delete` | Deletes an entry or asset that the same session logged |

A pi-quartermaster crew member gets none of them.

The log is an SQLite database with a folder of assets beside it, in
`~/.local/share/chronicler` (or `$XDG_DATA_HOME/chronicler`; `CHRONICLER_DIR`
overrides both). It can be read without chronicler: see [SCHEMA.md](SCHEMA.md).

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
