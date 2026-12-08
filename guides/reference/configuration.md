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
  database: "app.db", // or ":memory:", with poolSize: 1
  journalMode: "wal", // the default
  busyTimeout: 2000, // ms, the default
  foreignKeys: true, // the default
  transactionMode: "deferred", // the default; or "immediate"
});
```

`transactionMode` is how a transaction begins when `repo.transact` names no mode; see
[transaction modes on SQLite](transactions-and-multi.md#transaction-modes-on-sqlite).

The SQLite pool has five connections by default. node-sqlite3 runs queries on libuv's thread pool,
so a connection waiting up to `busyTimeout` for another's write lock does not block the event loop.
A `":memory:"` database must use a pool of one, as each connection would open its own.

Adding and dropping check constraints in a migration needs SQLite 3.53; `sqlite3` 6.0.1 bundles
3.52, which adds them but cannot drop them.

`sqlite({ driver: "node:sqlite" })` connects with Node's built-in `node:sqlite` instead, so
nothing needs installing or building (Node prints that it is experimental). It runs each query on
the event loop's thread: a long query, or a wait of up to `busyTimeout` for a write lock another
process holds, stops everything else in the process meanwhile. Its pool has one connection by
default, as with more, a connection waiting for another's lock would hold the thread the other
needs to commit.

```ts
const repo = createRepo<DB>({
  adapter: sqlite({ driver: "node:sqlite" }),
  database: "app.db",
});
```

## Pool and other options

| Option          | Default                     | Meaning                                                                |
| --------------- | --------------------------- | ---------------------------------------------------------------------- |
| `poolSize`      | 10 (PostgreSQL), 5 (SQLite) | Connections the Repo keeps; 1 with SQLite's `node:sqlite` driver.      |
| `queueTarget`   | 50                          | How long a query should wait for a connection, in ms.                  |
| `queueInterval` | 2000                        | The window `queueTarget` is checked in, in ms.                         |
| `idleInterval`  | 1000                        | How often idle connections are pinged, in ms.                          |
| `idleLimit`     | `poolSize`                  | How many idle connections are pinged per interval.                     |
| `maxLifetime`   | none                        | `[min, max]` ms after which a connection is closed and replaced.       |
| `plugins`       |                             | Kysely plugins for `repo.kysely` and the queries the Repo runs.        |
| `onQuery`       |                             | Called after every query with its SQL, params, duration and any error. |

When every checkout in a `queueInterval` waits longer than `queueTarget`, requests waiting more than
twice `queueTarget` fail with a `ConnectionError` instead of queueing on. `repo.config` returns the
configuration with its defaults.
