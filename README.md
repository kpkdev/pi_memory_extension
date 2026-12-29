# Memory extension for Pi

The `memory` extension stores user-curated facts, preferences, and decisions in SQLite. It never saves memories implicitly: session startup, context injection, recall, and staleness checks only read existing records. Only an explicit commit creates a memory.

## Requirements

- Pi with Node.js 22.19 or newer
- Node.js built-in `node:sqlite` support
- The `@earendil-works/pi-coding-agent` package for extension types and loader APIs

## Install

Run the included installer from this repository:

```bash
./install.sh
```

For a one-off Pi launch, use:

```bash
pi -e ./index.ts
```

The installer adds the local package to Pi's user package settings. It does not copy memory data into Markdown or prose files. Runtime memory data remains in SQLite only.

## Database location

By default, memories are stored in:

```text
~/.pi/agent/memory.db
```

Set `MEMORY_DB` to override the database path. Use `:memory:` for an in-memory test database:

```bash
MEMORY_DB=/tmp/memory-test.db pi
MEMORY_DB=:memory: pi
```

The `MEMORY_STALE_DAYS` environment variable controls staleness age. It defaults to `90` days and must be a positive number when supplied.

## Commands

### Store a memory

```text
/remember <text> [--kind fact|preference|decision] [--tag TAG]... [--global]
```

Examples:

```text
/remember Prefer concise answers --kind preference --global
/remember Use SQLite for this project --kind decision --tag storage
```

When Pi has an interactive UI, `/remember` asks for confirmation before persisting the memory.

### List memories

```text
/memory list
/memory list --all
```

`/memory list` lists memories for the current project. `--all` also includes global memories.

### Remove a memory

```text
/memory forget <id>
```

Forgetting a memory is explicit and removes the identified row.

## Tools

The extension registers these Pi tools:

- `memory_commit`: explicitly commit a fact, preference, or decision to memory. It requests confirmation when a UI is available.
- `memory_recall`: recall stored memories filtered by project, tags, kind, and limit. It returns JSON.

## Session context and staleness

On session start, the extension registers the canonical current working directory as the current project. On the first context event of that session, it injects at most five current-project and global memories as one compact `Remembered:` message. Injection occurs only once per session.

After a successful commit with an interactive UI, the extension runs a staleness sweep. It considers current-project and global memories whose age is based on `reviewed_at` when present, otherwise `created_at`, and selects at most ten memories older than `MEMORY_STALE_DAYS`. For each selected memory, choose:

- `Keep`: sets `reviewed_at` to the current time.
- `Drop`: deletes the memory.
- Cancel or timeout: leaves the memory unchanged.

Headless sessions skip the sweep silently. The sweep runs after the commit and does not block the commit.

## Development

```bash
npm install
npm test
npm run typecheck
npm run lint
npm run build
```

The extension entry point is `index.ts`. It must continue to default-export its factory function because the Pi extension loader requires a default factory.