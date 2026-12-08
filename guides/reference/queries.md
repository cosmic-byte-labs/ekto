---

title: Queries
group: Reference
---

# Queries

ekto has no query language of its own. Queries are [Kysely](https://kysely.dev) builders, typed
with your `DB`, which `queries<DB>()` gives once, beside the Repo:

```ts
export const { from, kysely } = queries<DB>();
```

A query is data: it belongs to no Repo, and runs when given to one. `from(Post)` selects the
persisted columns of `Post` from its table, and the Repo loads its rows as records:

```ts
const query = from(Post)
  .where("status", "=", "published")
  .orderBy("inserted_at", "desc")
  .limit(10);

const posts = await repo.all(query); // Post[]
const first = await repo.one(query.limit(1)); // Post | null
```

Chained `where`s are combined with `and`; for `or` and nested conditions, `where` takes a function
of Kysely's expression builder:

```ts
from(Post).where((eb) =>
  eb.or([
    eb("status", "=", "published"),
    eb("author_id", "=", authorId),
  ]),
);
```

A value compared with a column of the schema's table (`=`, `<`, `in`, …) is cast and dumped with
the field's type, as `^value` is in Ecto, so a `Date` compares with a `t.utcDatetime` column on every
database. A value that cannot be cast throws a `CastError`. Kysely's types for SQLite describe what
the driver returns, so there they ask for ISO text and `1` for `true`: those are taken too. Values
compared with joined tables and in subqueries go to the driver as written, and so do `sql.val(…)`
values.

The columns are qualified with the table (`posts.id, posts.title, …`), so joins keep the schema's
columns. It may select more columns only for the schema's fields: one named after a field overrides
it, and one named after a virtual field sets it
(`.select((eb) => eb.fn.count("comments.id").as("comment_count"))`). Any other column fails type
checking, and it or `*` throws. A query that selects something else is a query of plain rows,
returned as the driver gives them: `from("posts")` (Kysely's `selectFrom`, of a table, an alias
such as `"posts as p"` or a subquery, selecting nothing yet), or `from(Post)` after
`clearSelect()`:

```ts
const counts = await repo.all(
  from("posts")
    .select(["status", (eb) => eb.fn.countAll().as("count")])
    .groupBy("status"),
); // { status: string; count: string | number | bigint }[]
```

`joinAssoc` joins an association of the query's schema on its keys (Ecto's
`join: c in assoc(p, :comments)`), with the association's `where` in the join's `ON`. A
`manyToMany` association joins its join table too:

```ts
// import { joinAssoc } from "ekto"
const commented = await repo.all(
  from(Post)
    .$call(joinAssoc("comments", { as: "c" }))
    .where("c.status", "=", "public")
    .distinct(),
);
const orphans = from(Post)
  .$call(joinAssoc("author", { type: "left", as: "a" }))
  .where("a.id", "is", null);
```

The join is inner unless `type` is `"left"`, and the related table has its own name in the query
unless `as` gives it an alias. It only joins: nothing is loaded into the records, and a record
comes once per matching row.

`kysely` is a Kysely instance without a database, for queries that do not start with a select,
such as writes or `with`; their `execute()` throws, as they run only through a Repo. The Repo
compiles every query with its own dialect and `plugins`, and runs it on its connection: in a
transaction, the transaction's, and in tests, the sandbox's.

`repo.toSql(query)` gives the SQL and parameters of a query as the Repo would run it, without
running it.

A query can also be given with a schema, `repo.all(Post, query)`, which loads any query that
selects every persisted column of the schema (otherwise a type error, and `SchemaMismatchError`
at runtime), such as a `kysely.selectFrom("posts").selectAll()` or the `sql` tag's.

Queries compose as functions, which Kysely's `$call` applies:

```ts
import type { SelectQueryBuilder } from "kysely";

const published = <O>(q: SelectQueryBuilder<DB, "posts", O>) =>
  q.where("status", "=", "published");
const byAuthor =
  (authorId: number) =>
  <O>(q: SelectQueryBuilder<DB, "posts", O>) =>
    q.where("author_id", "=", authorId);

const mine = await repo.all(
  from(Post).$call(published).$call(byAuthor(user.id)),
);
```

`repo.kysely` is the Kysely instance the Repo runs on (a transaction's, in a transaction), for
what the Repo does not run itself, such as Kysely's `execute()` or its schema builder.

ekto's `sql` tag binds every interpolated value as a parameter and works on both databases:

```ts
import { sql } from "ekto";

const rows = await repo.all(
  sql`SELECT * FROM users WHERE lower(email) = ${email}`,
);
const users = await repo.all(
  User,
  sql`SELECT * FROM users WHERE lower(email) = ${email}`,
);
```

`repo.query(q)` returns rows and a row count, and `repo.exec(q)` runs a write such as
`kysely.deleteFrom("posts")`, bypassing changesets. `repo.all` and `repo.query` reject writes.
