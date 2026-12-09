---

title: Transactions and Multi
group: Reference
---

# Transactions and Multi

`repo.transact(fn)` runs `fn` with `tx`, a Repo bound to the transaction. Return
`{ ok: true, ... }` to commit and `{ ok: false, ... }` to roll back; either is returned. A thrown
error rolls back and is rethrown.

As in Ecto, a `transact` inside another runs in the outer transaction. When it fails, by throwing
or returning `{ ok: false }`, the outer transaction can only roll back: its later queries throw
"transaction rolling back", and when its function returns `{ ok: true }` the transaction rolls back
anyway and `transact` returns `{ ok: false, error: "rollback" }`. To undo part of a transaction
and carry on, give the write [`{ savepoint: true }`](#carrying-on-after-a-failed-write) instead.

Use `tx` inside the function, not `repo`: `repo` runs its queries on another connection, outside the
transaction. A Repo with one connection, as on SQLite, has no other and throws.
That includes work the function starts and does not await, such as a timer or a listener, while
the transaction is still open: start it after `transact` returns.

```ts
const result = await repo.transact(async (tx) => {
  const user = await tx.insert(changeset(User.new(), params));
  if (!user.ok) return user;
  const post = await tx.insert(
    buildAssoc(user.value, "posts", { title: "Hello" }),
  );
  return post.ok
    ? { ok: true, value: { user: user.value, post: post.value } }
    : post;
});
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/multi-dark.svg">
  <img alt="A Multi is a list of named steps; repo.transact runs them in one transaction, passing each step the results so far, and either commits them all or rolls back at the first failure" src="../../.github/assets/multi-light.svg">
</picture>

A `Multi` describes named operations as data; nothing runs until `repo.transact(multi)`. Later
steps receive the results of earlier ones, and the first failure rolls everything back:

```ts
import { Multi } from "ekto";

const multi = Multi.new<DB>()
  .insert("user", changeset(User.new(), params))
  .insert("post", ({ user }) =>
    buildAssoc(user, "posts", { title: "Hello" }),
  )
  .run("welcome", async (tx, { user }) => {
    await sendWelcome(user);
    return { ok: true, value: null };
  });

const result = await repo.transact(multi);
if (result.ok) {
  result.value.user;
} else {
  result.step; // "user", "post" or "welcome"
  result.error; // the invalid changeset, or what run returned
  result.changesSoFar; // results of the earlier steps, rolled back
}
```

A Multi also has `update`, `delete`, `insertOrUpdate`, `insertAll`, `updateAll`, `deleteAll`,
`all`, `one`, `exists`, `put`, `error`, `merge`, `append` and `prepend`.

## Carrying on after a failed write

PostgreSQL aborts a transaction when a statement in it fails: after an insert that came back with
a constraint error, every other query fails until the transaction ends. Give the write
`{ savepoint: true }` to keep the transaction usable:

```ts
await repo.transact(async (tx) => {
  const claim = await tx.insert(slotChangeset(task, params), {
    savepoint: true,
  });
  if (!claim.ok) {
    await tx.insert(eventChangeset(task, "refused"));
    return { ok: true, value: "refused" } as const;
  }
  return claim;
});
```

`insert`, `update`, `delete` and `insertOrUpdate` take it. The write runs in a savepoint, which is
two more statements, so use it where the code carries on after a failure. Outside a transaction and
on SQLite, where a failed statement leaves the transaction as it was, the option adds nothing. In
the [test sandbox](../testing/testing-with-ekto.md) these writes get a savepoint without asking.

## Transaction modes on SQLite

A Repo on SQLite has one connection, so its own transactions run one after the other. The modes
matter when another process, or another Repo, writes to the same file. SQLite has one writer at a
time. A transaction begins `deferred` by default: it takes no lock
until its first statement, and the write lock only when it first writes. When two such
transactions read and then write, the second to write holds a view of the database that is out of
date, so SQLite refuses its write with `SQLITE_BUSY` at once, whatever the `busyTimeout`.

`{ mode: "immediate" }` takes the write lock when the transaction begins, waiting up to
`busyTimeout` for it. Transactions that check something and then write then run one after the
other, and each sees what the one before it wrote:

```ts
const result = await repo.transact(
  async (tx) => {
    const taken = await tx.aggregate(Seat, "count");
    if (taken >= room.seats)
      return { ok: false, error: "full" } as const;
    return tx.insert(seatChangeset(Seat.new(), params));
  },
  { mode: "immediate" },
);
```

Use it for transactions that write; a transaction that only reads is better left `deferred`, where
it does not wait for writers or make them wait. `repo.transact(multi, { mode })` takes the mode as
well.

With the `node:sqlite` driver the wait for the write lock blocks the process, as every query on
that driver does. Keep `busyTimeout` short there, or use the default driver.

`transactionMode: "immediate"` in the Repo's configuration makes it the default, also for
transactions started on `repo.kysely` and for migrations; `{ mode: "deferred" }` then opts one
transaction out.

A transaction inside another has the outer one's mode. Asking for `immediate`
inside a `deferred` transaction throws, as the outer transaction has begun and can no longer take
the lock first: give the mode to the outermost `transact`. In the
[test sandbox](../testing/testing-with-ekto.md), where every transaction of the code under test is
a savepoint, the same rule holds and no transaction is begun.

PostgreSQL has no such modes and ignores the option: the same code runs there, but its
transactions still overlap, so a check followed by a write needs a [row lock](#locking-a-row) or a
constraint.

## Locking a row

On PostgreSQL, transactions that check something and then write are kept apart by locking a row
they all read first. The lock goes on the query, with Kysely's `forUpdate()`:

```ts
const result = await repo.transact(
  async (tx) => {
    const room = await tx.getOrThrow(from(Room).forUpdate(), roomId);
    const taken = await tx.aggregate(seatsOf(room), "count");
    if (taken >= room.seats)
      return { ok: false, error: "full" } as const;
    return tx.insert(seatChangeset(room, params));
  },
  { mode: "immediate" },
);
```

The second transaction waits at `getOrThrow` until the first ends, then counts. A query with a lock
throws outside a transaction, where the lock would be released as soon as it was taken.

SQLite has no row locks, and an `immediate` transaction needs none: there the query runs without
the lock clause. In any other transaction on SQLite it throws. So the code above runs on both
databases: the lock does the work on PostgreSQL, the mode on SQLite.

`forUpdate()` is the lock most databases have. PostgreSQL's own `forNoKeyUpdate()`, `forShare()`,
`skipLocked()` and `noWait()` follow the same rules. On SQLite they are dropped with the lock: the
transaction has waited for the write lock at its start, so nothing is skipped and nothing fails at
once.
