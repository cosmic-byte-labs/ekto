---

title: Configuration
group: Reference
---

# Configuration

## PostgreSQL

```ts
import { postgres } from "ekto/postgres";

const repo = createRepo<DB>({
  adapter: postgres(),
  url: "postgres://user:pass@localhost/app_dev",
  // or hostname, port, database, username, password, socketDir, ssl
  poolSize: 10,
});
```

## SQLite

```ts
import { sqlite } from "ekto/sqlite";

const repo = createRepo<DB>({
  adapter: sqlite(),
  database: "app.db", // or ":memory:"
  journalMode: "wal", // the default
  busyTimeout: 2000, // ms, the default
  foreignKeys: true, // the default
  transactionMode: "deferred", // the default; or "immediate"
});
```

`transactionMode` is how a transaction begins when `repo.transact` names no mode; see
[transaction modes on SQLite](transactions-and-multi.md#transaction-modes-on-sqlite).

A Repo on SQLite has one connection: its queries run one after the other, and a transaction makes
the others wait until it ends, so two transactions of one Repo never overlap. A `poolSize` other
than 1 throws, as Kysely gives out one SQLite connection at a time. node-sqlite3 runs queries on
libuv's thread pool, so a query waiting up to `busyTimeout` for the write lock of another process
does not block the event loop.

Adding and dropping check constraints in a migration needs SQLite 3.53; `sqlite3` 6.0.1 bundles
3.52, which adds them but cannot drop them.

`sqlite({ driver: "node:sqlite" })` connects with Node's built-in `node:sqlite` instead, so
nothing needs installing or building (Node prints that it is experimental). It runs each query on
the event loop's thread: a long query, or a wait of up to `busyTimeout` for a write lock another
process holds, stops everything else in the process meanwhile.

```ts
const repo = createRepo<DB>({
  adapter: sqlite({ driver: "node:sqlite" }),
  database: "app.db",
});
```

## Pool and other options

| Option          | Default                     | Meaning                                                                                                  |
| --------------- | --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `poolSize`      | 10 (PostgreSQL), 1 (SQLite) | Connections the Repo keeps.                                                                              |
| `queueTarget`   | 50                          | How long a query should wait for a connection, in ms.                                                    |
| `queueInterval` | 2000                        | The window `queueTarget` is checked in, in ms.                                                           |
| `idleInterval`  | 1000                        | How often idle connections are pinged, in ms.                                                            |
| `idleLimit`     | `poolSize`                  | How many idle connections are pinged per interval.                                                       |
| `maxLifetime`   | none                        | `[min, max]` ms after which a connection is closed and replaced.                                         |
| `plugins`       |                             | Kysely plugins for `repo.kysely` and the queries the Repo runs.                                          |
| `onQuery`       |                             | Called after every query, transaction statements included, with its SQL, params, duration and any error. |

When every checkout in a `queueInterval` waits longer than `queueTarget`, requests waiting more than
twice `queueTarget` fail with a `ConnectionError` instead of queueing on. On SQLite, queries wait
their turn for the one connection without this limit. `repo.config` returns the configuration with
its defaults.
