---

title: The Repo
group: Reference
---

# The Repo

A Repo is created with `createRepo<DB>(config)` and owns its connection pool. Connections open as
they are needed; `repo.stop()` closes them.

```ts
const user = await repo.get(User, 1); // or null
const same = await repo.getOrThrow(User, 1); // throws NoResultsError
const byEmail = await repo.getBy(User, { email: "ann@example.com" });
const users = await repo.all(User);
const hasUsers = await repo.exists(User);
const count = await repo.aggregate(User, "count");
```

`get` and `getBy` take a `from(Schema)` query in place of the schema, with its conditions, preloads
and [lock](transactions-and-multi.md#locking-a-row):

```ts
const post = await repo.get(from(Post, { preload: ["comments"] }), 1);
```

Writes take a changeset (or a record) and return a result instead of throwing on invalid input:

```ts
const updated = await repo.update(changeset(user, { name: "Ann B." }));
if (!updated.ok) console.log(updated.changeset.errors);

const deleted = await repo.delete(user);

// The …OrThrow variants throw InvalidChangesetError instead.
const created = await repo.insertOrThrow(changeset(User.new(), params));
```

Unexpected failures, such as a stale entry, a constraint the changeset did not declare
(`ConstraintError`) or a lost connection, are thrown.

Bulk writes skip changesets: values are dumped through the field types, but not validated. As in
Ecto, `insertAll` generates only a primary key declared with `autogenerate` (such as
`t.uuid({ primaryKey: true, autogenerate: true })`) that a row leaves out: no timestamps.

```ts
const now = new Date();
await repo.insertAll(
  User,
  [
    { email: "a@example.com", inserted_at: now, updated_at: now },
    { email: "b@example.com", inserted_at: now, updated_at: now },
  ],
  { onConflict: "nothing" },
);
await repo.updateAll(User, { set: { name: null } }, (q) =>
  q.where("id", ">", 100),
);
await repo.deleteAll(User, (q) =>
  q.where("email", "like", "%@spam.example"),
);
```

Each returns `{ count, rows }`. `rows` holds the records `insertAll` reads back with its
`returning` option, and those of a `returning` in the `updateAll` or `deleteAll` query, as with a
`select` in Ecto:

```ts
const { rows } = await repo.updateAll(
  User,
  { set: { name: null } },
  (q) => q.where("id", "=", 1).returningAll(),
);
```

Upserts use `onConflict` (`"raise"`, `"nothing"`, `"replaceAll"`, `{ replace: [...] }`,
`{ replaceAllExcept: [...] }`, or `set` and `inc` as in `updateAll`) with `conflictTarget`, on
`insert` and `insertAll`. `inc` adds to the existing row's value, as Ecto's
`on_conflict: [inc: ...]`:

```ts
await repo.insertAll(Counter, [{ name: "visits", count: 1 }], {
  onConflict: { inc: { count: 1 } },
  conflictTarget: ["name"],
});
```
