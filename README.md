<h1 align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
  <img alt="ekto" src=".github/assets/logo-light.svg" width="270">
</picture>
</h1>

<p align="center">
  Schemas, changesets, composable queries and a Repo for TypeScript.
</p>

<p align="center">
  <a href="https://github.com/cosmic-byte-labs/ekto/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/cosmic-byte-labs/ekto/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 24.3 or later" src="https://img.shields.io/badge/node-%E2%89%A5%2024.3-5A6474">
</p>

Your records are plain objects. Input goes through a changeset, which says what may change and,
when it can't, why. Queries are Kysely builders you compose like any other function. And one
thing, the Repo, talks to the database, so you always know where the side effects are.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pieces-dark.svg">
  <img alt="A changeset is written and a query is read through the Repo, the only part that touches the database; both come back as plain values typed by the schema" src=".github/assets/pieces-light.svg">
</picture>

ekto is split into four pieces:

- **Repo**: the only part of your code that touches the database. Inserts, updates, deletes,
  reads, transactions and preloads all go through it.
- **Schema**: maps a table to plain records with typed fields.
- **Changeset**: filters, casts and validates input before it is written, and turns database
  constraint violations into field errors.
- **Query**: queries are [Kysely](https://kysely.dev) query builders (or ekto's `sql` tag),
  composed as ordinary functions and run by the Repo, which loads the rows into records.

Around them: associations and preloads, `Multi` for operations that run together in one
transaction, migrations with an `ekto` command, and a test sandbox that rolls back every test.

**Status:** 1.0. ekto is released on [GitHub Releases](https://github.com/cosmic-byte-labs/ekto/releases),
not on the npm registry: install it from the release tarball (see [Install](#install)).

## Guides

**Introduction**

- [Getting started](guides/introduction/getting-started.md): a Repo, a schema and a migration,
  then inserting, querying, updating and deleting records.

**How-to's**

- [Aggregates and subqueries](guides/howtos/aggregates-and-subqueries.md): counts, sums and
  queries inside queries.
- [Constraints and upserts](guides/howtos/constraints-and-upserts.md): database constraints as
  changeset errors, and inserts that update on conflict.
- [Data mapping and validation](guides/howtos/data-mapping-and-validation.md): changesets for
  forms that don't map one to one to a table.
- [Dynamic queries](guides/howtos/dynamic-queries.md): building conditions and ordering from
  user input.
- [Preloading associations](guides/howtos/preloading-associations.md): loading associated
  records with a query, from a join, through other associations or with a loader of your own.
- [Self-referencing many to many](guides/howtos/self-referencing-many-to-many.md): records
  related to records of the same table.
- [Test factories](guides/howtos/test-factories.md): building and inserting test data.

**Testing**

- [Testing with ekto](guides/testing/testing-with-ekto.md): tests that each run in a
  transaction that is rolled back.

**Migrations**

- [Anatomy of a migration](guides/migrations/anatomy-of-a-migration.md): what a migration runs,
  in which transaction, and with which locks and timeouts.
- [Safe migrations](guides/migrations/safe-migrations.md): changing a PostgreSQL database while
  the application keeps running.
- [Backfilling data](guides/migrations/backfilling-data.md): changing many rows in batches.
- [Squashing migrations](guides/migrations/squashing-migrations.md): replacing old migrations
  with a dump of the schema.

## Features

**Schemas are plain objects, with types inferred** for records and for Kysely's tables. See
[Schemas](#schemas).

```ts
const User = schema("users", { id: t.id(), email: t.string() });
type User = Infer<typeof User>; // { id: number; email: string }
type DB = KyselyDB<[typeof User, typeof Post]>;
```

**Changesets cast and validate input**, with built-in validations or any Standard Schema validator
(Zod, Valibot, ArkType), and turn constraint violations into field errors. See
[Changesets](#changesets).

```ts
import { z } from "zod";

const cs = cast(User.new(), params, ["email", "name"])
  .validateRequired(["email"])
  .validateWith("email", z.email())
  .uniqueConstraint("email");
```

**Writes return a result instead of throwing on invalid input**, each with an `…OrThrow`
variant. Also upserts, bulk writes and optimistic locking. See [Repo](#repo).

```ts
const result = await repo.insert(cs);
if (!result.ok) result.changeset.traverseErrors();
// { email: ["has already been taken"] }

await repo.insertAll(User, rows, { onConflict: "nothing" });
```

**Queries are typed Kysely builders that belong to no Repo**: a Repo runs them with its dialect, in
its transaction or test sandbox, and loads their rows as records. See [Queries](#queries).

```ts
const published = from(Post).where("status", "=", "published");

await repo.all(published); // Post[]
repo.toSql(published);
// { sql: 'select … where "status" = $1', params: ["published"] }
```

**Associations are loaded explicitly**, one query per association, never lazily: `belongsTo`,
`hasMany`, `hasOne` and `manyToMany`. See [Preloads](#preloads).

```ts
const users = await repo.all(from(User, { preload: "posts" }));
const withPosts = await repo.preload(user, { posts: "author" });

const comments = await repo.all(repo.assoc(post, "comments"));
```

**Transactions, and `Multi` for named steps** that see each other's results and commit or roll
back together. See [Transactions and Multi](#transactions-and-multi).

```ts
const result = await repo.transact(
  Multi.new<DB>()
    .insert("user", changeset(User.new(), params))
    .insert("post", ({ user }) =>
      buildAssoc(user, "posts", { title: "Hello" }),
    ),
);
```

**Migrations and an `ekto` command** that generates schemas and migrations, migrates and rolls
back. See [Migrations](#migrations).

```bash
npx ekto gen.schema Post posts title body:text author_id:references:users
npx ekto migrate
```

**A test sandbox** that runs each test in a transaction and rolls it back, while your code keeps
using its Repo. See [Testing](#testing).

```ts
sandbox(repo);
```

**PostgreSQL and SQLite**, through node-postgres and node-sqlite3 (or `node:sqlite`), with a
connection pool owned by the Repo. See [Configuration](#configuration).

```ts
createRepo<DB>({ adapter: postgres(), url: process.env.DATABASE_URL });
createRepo<DB>({ adapter: sqlite(), database: "app.db" });
```

## Install

ekto runs on Node 24.3 or later, and needs `kysely` and the driver of your database. ekto itself
comes from the tarball of a [GitHub release](https://github.com/cosmic-byte-labs/ekto/releases)
(change `1.0.0` in the URL for another version).

```bash
# PostgreSQL
npm install kysely pg \
  https://github.com/cosmic-byte-labs/ekto/releases/download/v1.0.0/ekto-1.0.0.tgz

# SQLite
npm install kysely sqlite3 \
  https://github.com/cosmic-byte-labs/ekto/releases/download/v1.0.0/ekto-1.0.0.tgz
```

The docs use npm; pnpm, yarn and bun work the same way (`pnpm add`, `yarn add` or `bun add`, and
`pnpm ekto`, `yarn ekto` or `bunx ekto` where the docs write `npx ekto`).

`pg` and `sqlite3` are optional peer dependencies: install the one you use. `sqlite3` is a native
addon, so installing it runs a build script; pnpm asks you to approve that first
(`pnpm approve-builds`). SQLite can also use Node's built-in `node:sqlite`, which needs no package
(see [SQLite](#sqlite)).

## Quickstart

Define a schema and a changeset function:

```ts
// src/schemas/user.ts
import {
  type Changeset,
  cast,
  type Infer,
  type New,
  schema,
  t,
} from "ekto";

export const User = schema("users", {
  id: t.id(),
  email: t.string(),
  name: t.string({ nullable: true }),
  ...t.timestamps(),
});
export type User = Infer<typeof User>;

export function changeset<D extends User | New<typeof User>>(
  user: D | Changeset<D>,
  attrs: unknown,
): Changeset<D> {
  return cast(user, attrs, ["email", "name"])
    .validateRequired(["email"])
    .validateFormat("email", /@/)
    .uniqueConstraint("email");
}
```

Create a Repo:

```ts
// src/repo.ts
import { createRepo, queries } from "ekto";
import { type KyselyDB, postgres } from "ekto/postgres";
import { User } from "./schemas/user.ts";

export type DB = KyselyDB<[typeof User]>;

export const repo = createRepo<DB>({
  adapter: postgres(),
  url: process.env.DATABASE_URL,
  poolSize: 10,
});

// The query builders of this database; see Queries.
export const { from, kysely } = queries<DB>();
```

Insert a record and read it back:

```ts
import { repo } from "./repo.ts";
import { changeset, User } from "./schemas/user.ts";

const result = await repo.insert(
  changeset(User.new(), { email: "ann@example.com", name: "Ann" }),
);

if (result.ok) {
  console.log(result.value.id); // the generated id
} else {
  console.log(result.changeset.traverseErrors());
  // { email: ["has already been taken"] }
}

const ann = await repo.getBy(User, { email: "ann@example.com" });
const all = await repo.all(User);

await repo.stop();
```

The `users` table comes from a migration; see [Migrations](#migrations).

## Repo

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

Bulk writes skip changesets: values are dumped through the field types, but not validated, and
nothing is generated (no timestamps).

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

Upserts use `onConflict` (`"raise"`, `"nothing"`, `"replaceAll"`, `{ replace: [...] }` or
`{ replaceAllExcept: [...] }`) with `conflictTarget`, on `insert` and `insertAll`.

## Schemas

`schema(table, fields)` defines a schema. Field names are the column names; there is no renaming
or case conversion. Records are plain objects: `User.new()` builds one, and the Repo loads them.

```ts
import { schema, t, type Infer } from "ekto";

export const Post = schema("posts", {
  id: t.id(), // integer primary key generated by the database
  title: t.string(),
  body: t.string({ nullable: true }),
  status: t.enum(["draft", "published"], { default: "draft" }),
  tags: t.array(t.string, { default: [] }),
  // a database default, read back after writes
  views: t.integer({ readAfterWrites: true }),
  author_id: t.integer(),
  ...t.timestamps(), // inserted_at and updated_at
});
export type Post = Infer<typeof Post>;
```

The field builders are `t.id`, `integer`, `float`, `decimal`, `boolean`, `string`, `binary`, `map`,
`uuid`, `date`, `time`, `utcDatetime`, `utcDatetimeMsec`, `any`, `array`, `enum`, `custom` and
`timestamps`. Each takes its options as an object: `nullable`, `default`, `virtual`, `redact`,
`primaryKey`, `autogenerate` (`true`, or a function) and `readAfterWrites`. A UUID primary key is
`t.uuid({ primaryKey: true, autogenerate: true })`, and `t.array(t.string)` is an array of strings.
A `default` must fit the field's type (one of the values of an enum), and options that cannot go
together fail type checking: a virtual field cannot be a primary key, autogenerated or read after
writes, and an autogenerated field has no default.

`KyselyDB` from `ekto/postgres` or `ekto/sqlite` derives the Kysely database type from schemas,
typed with what the driver returns:

```ts
type DB = KyselyDB<[typeof User, typeof Post]>;
```

### Associations

A schema with associations is a class extending `schema(...)`, so that schemas can refer to each
other:

```ts
import { belongsTo, hasMany, schema, t } from "ekto";

export class User extends schema("users", {
  id: t.id(),
  email: t.string(),
}) {
  static associations = {
    posts: hasMany(() => Post, { foreignKey: "author_id" }),
  };
}

export class Post extends schema("posts", {
  id: t.id(),
  title: t.string(),
  author_id: t.integer(),
}) {
  static associations = {
    author: belongsTo(() => User), // foreign key author_id
  };
}
```

`belongsTo` does not define the foreign key field: declare it with the other fields.
`manyToMany(() => Tag, { joinThrough: "posts_tags", joinKeys: { post_id: "id", tag_id: "id" } })`
goes through a join table. `buildAssoc(user, "posts", { title: "Hi" })` builds a post with
`author_id` set.

`hasMany` and `hasOne` take `through` instead of keys, for records reached through other
associations (Ecto's `has_many :through`):

```ts
class User extends schema("users", { id: t.id() }) {
  static associations = {
    posts: hasMany(() => Post, { foreignKey: "author_id" }),
    // The comments of the user's posts.
    comments: hasMany(() => Comment, {
      through: ["posts", "comments"],
    }),
  };
}
```

A `through` association is read only, and only preloaded: `repo.preload(users, "comments")`
preloads `posts` and their `comments`, each with a query, and sets `comments` to the comments
reached, each once. The associations on the way are loaded on the records too.

### Checking schemas against the database

A schema says what its table's columns hold, and TypeScript trusts it: a field declared
`t.string()` gives records a `string`, even when the column may be `null` or is an `integer`.
`checkSchemas` compares schemas with their tables and returns what does not match:

```ts
import { checkSchemas } from "ekto";

const mismatches = await checkSchemas(repo, [User, Post]);
// [{ kind: "nullability", severity: "error", schema: User, table: "users", column: "name",
//    message: "users.name: the column may be null, but the field is not nullable" }]
```

For every stored field it checks that the table and the column exist, that the column's type can
hold the field's, and that both agree on `null`:

| Kind               | Severity | Meaning                                                         |
| ------------------ | -------- | --------------------------------------------------------------- |
| `missingTable`     | error    | The schema's table does not exist.                              |
| `missingColumn`    | error    | The table has no column for a field.                            |
| `incompatibleType` | error    | The column's type cannot hold the field's values.               |
| `nullability`      | error    | The column may be `null`, but the field is not `nullable`.      |
| `nullability`      | warning  | The field is `nullable`, but the column is `NOT NULL`.          |
| `extraColumn`      | error    | The schema has no field for a column. Only with `strict: true`. |

A schema may cover some of its table's columns unless you pass `{ strict: true }`. Types are
compared by adapter: on PostgreSQL an `integer` field fits `int2`, `int4` and `int8`, a `string`
field fits `text`, `varchar`, `char`, `citext` and enum types, a `map` fits `json` and `jsonb`; on
SQLite, where columns have affinities, a column fits when its affinity stores the values unchanged
or its declared type names the type (`DATE`, `JSON`, `UUID`). A custom type is checked by the
primitive type it is stored as, `t.any()` fits every column, and virtual fields are not checked.
The schemas `ekto gen.schemas` writes and the tables ekto's migrations create pass.

Nothing runs the check for you. Run it in a test or in CI with [`ekto check`](#the-ekto-command),
which exits with 1 when there are errors.

## Changesets

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/changeset-dark.svg">
  <img alt="The quickstart's changeset: params are cast and validated, the Repo inserts, and the result is either the record or the changeset with its errors" src=".github/assets/changeset-light.svg">
</picture>

A changeset holds the changes to a record, the errors found so far and the constraints to check
when it is written. `cast` or `change` starts one, and everything after that is a method on it. A
changeset is never changed in place: each step returns a new one, so the steps chain:

```ts
import { cast } from "ekto";

const cs = cast(Post.new(), params, [
  "title",
  "body",
  "status",
  "author_id",
])
  .validateRequired(["title", "author_id"])
  .validateLength("title", { min: 3, max: 120 })
  .validateInclusion("status", ["draft", "published"]);

cs.valid; // false when there are errors
cs.changes; // { title: "Hello", ... }
cs.errors; // [{ field, message, meta }], newest first
cs.getField("title"); // the change, or else the record's value
```

`cast` keeps only the permitted fields and casts each value to the field's type; a value that
cannot be cast gets an `"is invalid"` error. `change(record, changes)` builds a changeset from
trusted data without casting.

Each error is a message template and its metadata, so it can be translated or reworded.
`traverseErrors` turns them into messages per field:

```ts
cs.traverseErrors();
// {
//   title: ["should be at least 3 character(s)"],
//   author_id: ["can't be blank"],
// }
```

Other validations: `validateFormat`, `validateNumber`, `validateExclusion`, `validateSubset`,
`validateConfirmation`, `validateAcceptance` and `validateWith` (any synchronous Standard Schema
validator). `schemaless(types, data)` makes a changeset over plain data, such as a search form.

### Your own validations

`validateChange` checks one field with a function of yours, which returns the errors to add. It
runs only when the field has a change that is not `null`:

```ts
const cs = cast(Post.new(), params, ["title"]).validateChange(
  "title",
  (field, title) =>
    title.endsWith("!") ? [[field, "must not shout"]] : [],
);
```

A rule over several fields, or a group of steps to reuse, is a function from a changeset to a
changeset. `pipe` calls it in the chain, so it reads in order with the built-in steps:

```ts
import { type Changeset, cast, type New } from "ekto";

// A published post needs a body
function validatePublished<D extends Post | New<typeof Post>>(
  cs: Changeset<D>,
): Changeset<D> {
  if (cs.getField("status") !== "published") return cs;
  return cs.validateRequired("body", {
    message: "is needed to publish",
  });
}

const cs = cast(Post.new(), params, ["title", "body", "status"])
  .validateRequired("title")
  .pipe(validatePublished)
  .uniqueConstraint("title");
```

`pipe(fn)` is `fn(changeset)`, and nothing more: a step is a plain function, to be tested and
shared like any other. A step that takes options is a function that returns the step, such as
a `maxWords(field, max)` of yours: `.pipe(maxWords("title", 12))`.

### Constraints

Validations run in memory. Constraints are checked by the database, and the changeset says how
to report them:

```ts
const cs = cast(Post.new(), params, ["title", "author_id"])
  .uniqueConstraint("title") // index posts_title_index
  .foreignKeyConstraint("author_id") // constraint posts_author_id_fkey
  .checkConstraint("views", { name: "views_must_be_positive" });

const result = await repo.insert(cs);
if (!result.ok) result.changeset.traverseErrors();
// { author_id: ["does not exist"] }
```

Unique and foreign key constraint names default to `<table>_<column>_index` and
`<table>_<column>_fkey`; pass `name` when yours differ. Check constraints always need a `name`.
SQLite reports unique violations by column, which ekto maps to the conventional index name, and
foreign key violations without a name, so on SQLite those are always thrown. A violation the
changeset does not declare is thrown as `ConstraintError`.

`change(user).optimisticLock("lock_version")` makes updates and deletes match only while the
version is unchanged, and throws `StaleEntryError` otherwise. `cs.prepareChanges(fn)` runs `fn`
inside the write's transaction, with `changeset.repo` set.

## Queries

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

## Preloads

Associations are loaded explicitly, one query per association: in a query, with
`from(Schema, { preload })` or `preload(spec)`, or into records already loaded, with
`repo.preload`:

```ts
const published = await repo.all(
  from(Post, { preload: "author" }).where("status", "=", "published"),
);
published[0]?.author; // User | null

// added to a query built elsewhere (import { preload } from "ekto")
const drafts = from(Post).where("status", "=", "draft");
const withComments = await repo.all(
  drafts.$call(preload({ comments: "author" })),
);
withComments[0]?.comments[0]?.author; // User | null

const user = await repo.getOrThrow(User, 1);
const withPosts = await repo.preload(user, "posts");
withPosts.posts; // Post[]

const posts = await repo.preload(await repo.all(Post), "author");
posts[0]?.author; // User | null

// posts ordered by a query, then each post's author
const users = await repo.preload(await repo.all(User), {
  posts: [(q) => q.orderBy("id", "desc"), "author"],
});
```

A preload spec is an association name, an array of specs, or an object whose values are `true`,
a nested spec, a function refining the query, or `[refine, nested]`. A query's preloads run when
`repo.all`, `one` or `oneOrThrow` loads its records, after the query and in its transaction, and
are kept as the query is refined. `preload(spec)` adds to the preloads of a `from(Schema)` or
`repo.assoc` query, in `query.$call(preload(spec))` or as `preload(query, spec)`: it returns a
new query, and its spec is merged with those the query already has. `repo.preload` keeps associations already loaded unless
`{ force: true }` is passed. The queries of sibling associations run concurrently outside a
transaction; `{ inParallel: false }` runs them one after another, on one connection at a time.
`repo.assoc(user, "posts")` returns the query of
the associated records, a `from(Post)` query to refine and run:
`repo.all(repo.assoc(user, "posts").orderBy("id"))` loads posts.

An association can filter and order its records itself (Ecto's `:where` and `:preload_order`):

```ts
class Post extends schema("posts", { id: t.id(), title: t.string() }) {
  static associations = {
    comments: hasMany(() => Comment, {
      foreignKey: "post_id",
      where: { status: { in: ["public", "pinned"] }, deleted_at: null },
      preloadOrder: { pinned_at: "desc", id: "asc" },
    }),
  };
}
```

`where` takes fields of the related schema: a value is compared with `=`, `null` with `IS NULL`,
`{ in: [...] }` with a list and `{ not: null }` with `IS NOT NULL`. All four kinds of association
take it, and both preloads and `repo.assoc` apply it; `buildAssoc` does not set its values.
`preloadOrder`, of `hasMany` and `manyToMany`, orders the records of a preload, unless the
preload's own query has an order.

The query a refinement receives selects the columns of the related schema's fields, as
`from(Schema)` does. A column it selects under the name of a virtual field sets that field,
loaded with the field's type.

### Join preloads

An association can also be loaded by the query itself, from a join, instead of with a
query of its own (Ecto's `preload: [author: a]` of a joined binding). `autoJoin()` has the Repo
add the join, a left join on the association's keys and `where`:

```ts
// import { autoJoin, joinAssoc, joined, preload } from "ekto"
const posts = await repo.all(
  from(Post, { preload: { author: autoJoin() } }),
);
posts[0]?.author; // User | null, from the same query
```

`joined(alias)` loads the association from a join the query already has, so the query can filter
and order by it, and the join decides what is loaded: an inner join leaves out the posts without
an author.

```ts
const byJosé = await repo.all(
  from(Post)
    .$call(joinAssoc("author", { as: "a" }))
    .where("a.name", "like", "José%")
    .orderBy("a.name")
    .$call(preload({ author: joined("a") })),
);
```

Both take nested preloads as a second argument, `autoJoin({ profile: autoJoin() })` or
`joined("a", "posts")`: `joined` and `autoJoin` values there are further joins of the query, and
anything else is preloaded with a query of its own. A join preload goes at the root of a query's
preloads or under another join preload, and only in a query: `repo.preload` rejects it.

The join of `autoJoin()` exists only where the records are loaded (`repo.all`, `one`,
`oneOrThrow`) and in `repo.toSql`; `repo.aggregate`, `repo.exists` and subqueries run the query
as written. That is why it is always a left join, which leaves the rows of the query as they
are, and why the query cannot refer to it: to filter by an association, join it yourself. A
query with a join preload cannot use `groupBy`, `distinct` or a set operation.

A join of a `hasMany` or `manyToMany` association gives a row for each related record. The Repo
merges the rows of a record by its primary key, as Ecto does: `repo.all` returns each record
once, in the order of its first row, with its related records in the order of their rows, and
`repo.one` counts the records, not the rows. A `hasOne` association takes the record of the last
row. So the schema of the query needs a primary key, and so does the related schema of a
`hasMany` or `manyToMany` association; a `belongsTo` association needs neither.

```ts
const users = await repo.all(
  from(User, {
    preload: { posts: autoJoin({ comments: autoJoin() }) },
  }),
);
users[0]?.posts[0]?.comments; // Comment[], all from one query
```

> [!WARNING]
> `limit` and `offset` count **rows**, not records. With a join preload of a `hasMany` or
> `manyToMany` association, `.limit(10)` gives the first ten rows of the join: fewer than ten
> records, the last of them with only some of its related records. ekto runs the query as it
> is written, as Ecto does. To page through records, preload the association with a query of
> its own (`preload: ["posts"]`), or limit in a subquery and join that.

Each to-many join also multiplies the rows: a user with 10 posts and 10 likes joined side by
side is 100 rows. One to-many join per query is the rule of thumb; preload the others with
queries of their own, which is the default for a reason.

### Through associations

A [`through` association](#associations) is preloaded by the associations it goes through:
`comments` through `posts` and `comments` runs the queries of `{ posts: "comments" }`, with
their `where` and `preloadOrder`, and what is nested in it is preloaded into the records at the
end. The records are told apart by primary key, which every schema on the way needs, and come
in the order they are reached; a `hasOne` through is the first of them. To refine one of the
queries, preload that association too: `{ comments: true, posts: (q) => q.where(...) }`. A
through association itself takes no query, join or loader, and `repo.assoc` and `joinAssoc` do
not take it: use the associations it goes through.

### Custom loaders

`customPreload(loader)` preloads an association with a function of your own instead of a query
of the Repo (Ecto's `preload: [posts: &load_posts/1]`): to load from a cache or another Repo,
or with SQL a preload query cannot express. The loader is called once with the keys of all the
records, and returns the related records, which are matched to their owners by their key:

```ts
// import { customPreload } from "ekto"
const users = await repo.preload(records, {
  posts: customPreload(async (ids: readonly number[]) =>
    archive.all(from(Post).where("author_id", "in", ids).orderBy("id")),
  ),
});
```

The related records of a `manyToMany` association do not have the key of their owner, so its
loader returns `[ownerKey, record]` pairs. The association's `where` and `preloadOrder` do not
apply to what a loader returns. Nested preloads are the second argument,
`customPreload(loader, "comments")`, and load into the returned records.

### Keys

The query of an association filters by the keys of all the records. On PostgreSQL several keys
are one array parameter, `"author_id" = ANY($1)`, as in Ecto: the SQL is the same for any number
of keys. On SQLite they are an `IN` list, and a preload of more keys than a statement takes
(32,766) runs one query per batch of keys.

## Transactions and Multi

`repo.transact(fn)` runs `fn` with `tx`, a Repo bound to the transaction. Return
`{ ok: true, ... }` to commit and `{ ok: false, ... }` to roll back; either is returned. A thrown
error rolls back and is rethrown. Nested calls use savepoints.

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
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/multi-dark.svg">
  <img alt="A Multi is a list of named steps; repo.transact runs them in one transaction, passing each step the results so far, and either commits them all or rolls back at the first failure" src=".github/assets/multi-light.svg">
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

## Migrations

Migrations live in `migrations/`, named `<version>_<name>.ts` (or `.js`), and default-export a
`migration()` from `ekto/migrate`:

```ts
// migrations/20260115103000_create_users.ts
import {
  migration,
  references,
  table,
  uniqueIndex,
} from "ekto/migrate";

export default migration({
  change(m) {
    m.create(table("users"), (t) => {
      t.add("id", "bigserial", { primaryKey: true });
      t.add("email", "string", { null: false });
      t.add("name", "string");
      t.timestamps();
    });
    m.create(uniqueIndex("users", ["email"]));

    m.create(table("posts"), (t) => {
      t.add("id", "bigserial", { primaryKey: true });
      t.add("title", "string", { null: false });
      const users = references("users", { onDelete: "deleteAll" });
      t.add("author_id", users, { null: false });
      t.timestamps();
    });
  },
});
```

`create(table(...))` adds no `id` column: declare the primary key like any other column, as schemas
do. Commands in `change` are reversed on rollback; write `up` and `down` for those that cannot be.
`m.alter`, `m.drop`, `m.rename`, `index`, `constraint`, `fragment` and `m.execute` (SQL, or a
function given the transaction's Kysely) cover the rest. Each migration runs in a transaction unless
it sets `disableDdlTransaction: true`. The
[migration guides](guides/migrations/anatomy-of-a-migration.md) cover what runs and how to change a
busy database safely.

### The `ekto` command

The command reads `ekto.config.ts` (or `.js`) in the working directory:

```ts
// ekto.config.ts
import type { EktoConfig } from "ekto/migrate";
import { postgres } from "ekto/postgres";

export default {
  repo: { adapter: postgres(), url: process.env.DATABASE_URL },
  migrationsFolder: "migrations",
} satisfies EktoConfig;
```

```bash
ekto migrate                  # run pending migrations
ekto rollback                 # roll back the last migration
ekto status                   # list migrations and whether they ran
ekto gen.migration add_posts  # create an empty migration
ekto gen.schema Post posts title body:text
                              # create a schema and its migration
ekto gen.schemas              # write schemas for an existing database
ekto check                    # compare schemas with their tables
```

`migrate` and `rollback` take `--step N`, `--to VERSION` or `--all`. `gen.migration` creates
`migrations/<timestamp>_add_posts.ts`, and `gen.schema` creates a schema with a changeset. With
`--js`, or `language: "js"` in the config, the generators write JavaScript files instead of
TypeScript.

`check` runs [`checkSchemas`](#checking-schemas-against-the-database) on the schemas exported by
the modules in `schemasFolder` (`src/schemas` by default; test files are skipped), on the config's
`schemas: [User, Post]` when it lists them, or on the files and folders you name:
`ekto check src/accounts src/blog/post.ts`. It prints one line per mismatch and exits with 1 when
any is an error; `--strict` also wants a field for every column.

```text
error   users.name: the column may be null, but the field is not nullable
warning posts.title: the field is nullable, but the column is NOT NULL
2 schemas checked: 1 error, 1 warning
```

`migrate`, `rollback` and `status` start the Repo with a pool of 2 (`--pool-size N`). On PostgreSQL
the migration lock holds one connection while another runs the migration, so a pool of one fails.
`migrationLock: "pgAdvisoryLock"` in the config takes a PostgreSQL advisory lock instead of locking
the migrations table in a transaction. Other options: `--config`, `--no-lock`, and
`--migrations-folder` and `--schemas-folder`, which override the config's `migrationsFolder` and
`schemasFolder`. For `gen.schema` there are `--binary-id` (UUID keys, or `binaryId: true` in the
config) and `--migration-format ekto|kysely|none` (`migrationFormat` in the config).
`ekto --help` lists them all.

Migrations can also run from code:

```ts
import { createMigrator, fileMigrations } from "ekto/migrate";

const migrator = createMigrator({
  repo,
  migrations: fileMigrations("migrations"),
});
await migrator.migrate();
await migrator.rollback({ step: 1 });
```

## Testing

`ekto/testing` runs each test in a transaction that is rolled back when the test ends. While the
sandbox is active, your application's Repo runs on it, so the code under test needs no changes.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/sandbox-dark.svg">
  <img alt="Each test runs in a transaction that is rolled back, so the users table is empty again after every test" src=".github/assets/sandbox-light.svg">
</picture>

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "ekto/testing";
import { repo } from "../src/repo.ts";

sandbox(repo); // each test runs in a transaction that is rolled back

test("creates a user", async () => {
  await createUser({ email: "ann@example.com" }); // uses repo
  assert.equal((await repo.all(User)).length, 1);
});
```

`sandbox` registers `node:test`'s `beforeEach` and `afterEach`; pass `{ beforeEach, afterEach }`
to use another runner. Tests in such a file must run one at a time. For concurrent tests, wrap
each in `withSandbox(repo, async () => { ... })`, which gives the sandbox only to that test's
async context. `checkout(repo)` returns a sandboxed Repo and `checkin()` for manual control.

## Configuration

### PostgreSQL

```ts
import { postgres } from "ekto/postgres";

const repo = createRepo<DB>({
  adapter: postgres(),
  url: "postgres://user:pass@localhost/app_dev",
  // or hostname, port, database, username, password, socketDir, ssl
  poolSize: 10,
});
```

### SQLite

```ts
import { sqlite } from "ekto/sqlite";

const repo = createRepo<DB>({
  adapter: sqlite(),
  database: "app.db", // or ":memory:", with poolSize: 1
  journalMode: "wal", // the default
  busyTimeout: 2000, // ms, the default
  foreignKeys: true, // the default
});
```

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

### Pool and other options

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

## Coming from Ecto

ekto is inspired by Elixir's [Ecto](https://hexdocs.pm/ecto) and not affiliated with it. Most names
map directly (`Repo.insert` is `repo.insert`, `{:ok, user}` is `{ ok: true, value }`, `insert!` is
`insertOrThrow`). Where ekto differs:

- Queries are Kysely builders, not `Ecto.Query`. `from p in Post` is `from(Post)`,
  `select_merge` is a `select` on it of the schema's fields, `Repo.to_sql` is `repo.toSql`, and
  `Ecto.assoc` is `repo.assoc`, on the Repo because it converts the keys for its database, and
  `join: c in assoc(p, :comments)` is `joinAssoc("comments", { as: "c" })`.
- `preload: [...]` in a query is `from(Post, { preload: [...] })` or
  `query.$call(preload([...]))`, and `Repo.preload` is `repo.preload`. Preloads run one query per
  association; a function as a preload, `preload: [posts: &load_posts/1]`, is
  `customPreload(loadPosts)`. A join preload, `preload: [author: a]` of a joined binding, is
  `preload({ author: joined("a") })`; `autoJoin()` adds the join itself.
- `has_many :comments, through: [:posts, :comments]` is
  `hasMany(() => Comment, { through: ["posts", "comments"] })`: the related schema is given, and
  it is preloaded but not joined.
- Field options are an object: `field :name, :string, default: "x"` is
  `name: t.string({ default: "x" })`.
- Migrations declare the primary key explicitly; `create(table(...))` adds no `id`.
- `belongsTo` does not define the foreign key field.
- Field names are column names; there is no `:source` renaming and no schema prefixes yet.
- The sandbox is tied to a test or an async context instead of a process.

## Development

Needs Node 26 (24.3+ works) and pnpm 12. Notes for coding agents are in [AGENTS.md](AGENTS.md).

```bash
pnpm install
pnpm check        # lint, typecheck, tests, build, API docs
pnpm test         # node --test over src/**/*.test.ts
pnpm format       # Biome: fix formatting and lint
pnpm docs:build   # API docs and guides with TypeDoc, in docs/api

# also run the Repo tests against PostgreSQL
EKTO_PG_URL=postgres://… pnpm test
```
