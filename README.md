# pi-chronicler

A [pi](https://pi.dev) extension that gives agents tools and skills to log the
work they have done, so you can later ask what happened and when.

**Status:** early development. The database exists; the extension does not yet.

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
