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

ekto is a data layer for TypeScript and Node, on PostgreSQL and SQLite. It is modelled on
[Ecto](https://hexdocs.pm/ecto), the library Elixir applications use to talk to their database,
and it is built on [Kysely](https://kysely.dev), so every query is typed SQL.

What it adds to a query builder is the rest of the work: taking input you cannot trust and
turning it into either a saved record or a list of errors per field, loading related records,
running steps in one transaction, and tests that leave no data behind. Records are plain
objects, and one object, the Repo, is the only thing that talks to the database.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pieces-dark.svg">
  <img alt="A changeset is written and a query is read through the Repo, the only part that touches the database; both come back as plain values typed by the schema" src=".github/assets/pieces-light.svg">
</picture>

## Why ekto

### Bad input is a value, not an exception

Most of the work around a database is deciding what to do with input you cannot trust: a form,
a JSON body, a CSV row. In ekto that input goes through a changeset, which says which fields may
change, casts them to the right types, and collects every problem it finds:

```ts
function changeset(user: User | New<typeof User>, params: unknown) {
  return cast(user, params, ["email", "name"])
    .validateRequired(["email"])
    .validateFormat("email", /@/)
    .uniqueConstraint("email");
}

const result = await repo.insert(changeset(User.new(), params));
if (!result.ok) {
  result.changeset.traverseErrors();
  // { email: ["has already been taken"] }
}
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/changeset-dark.svg">
  <img alt="Params are cast and validated, the Repo inserts, and the result is either the record or the changeset with its errors" src=".github/assets/changeset-light.svg">
</picture>

Two things are worth noticing. The write returns a result and does not throw for invalid input, so
the unhappy path is ordinary code and not a `catch` block. And "has already been taken" did not
come from a validation: it came from the unique index in the database, the only place that can
really know. Elsewhere that arrives as a thrown database error, and you catch it, compare its
code and work out which field it was about. ekto turns it into an error on the `email` field,
next to the others, ready to show beside the form.

Validations can also be any [Standard Schema](https://standardschema.dev) validator, so the Zod,
Valibot or ArkType schemas you already have still work.

### Tests that clean up after themselves

One line makes every test run inside a transaction that is rolled back when the test ends. The
code under test keeps using its Repo and needs no changes, and there are no tables to truncate:

```ts
sandbox(repo);

test("creates a user", async () => {
  await createUser({ email: "ann@example.com" });
  assert.equal((await repo.all(User)).length, 1);
}); // the user is gone again
```

### Queries are SQL you already know

ekto has no query language of its own. A query is a Kysely builder, typed against your tables,
so anything SQL can do, you can write, and the compiler checks the column names:

```ts
const published = from(Post)
  .where("status", "=", "published")
  .orderBy("inserted_at", "desc");

const posts = await repo.all(published); // Post[]
```

A query is a value. It does nothing until a Repo runs it, so you build queries out of small
functions and combine them, and the same query runs in a transaction or in a test without
knowing about either:

```ts
const recent = await repo.all(published.limit(10));
const count = await repo.aggregate(published, "count");
```

When a query builder is in the way, there is a `sql` tag that binds every value as a parameter.

### Records are plain data

A record is a plain object with the fields of its row, and nothing else. It has no `save()`, it
is not attached to a connection, and reading it never runs a query. Every read and every write
is a call on the Repo, so when you read a function you can see whether it talks to the database:

```ts
const user = await repo.getOrThrow(User, 1); // a query
const posts = await repo.all(repo.assoc(user, "posts")); // a query
user.name.toUpperCase(); // not a query, ever
```

Related records are loaded when you ask for them, for all the records at once. That is what
keeps a page from running into the N+1 problem, which is this loop, in any library:

```ts
const users = await repo.all(User); // 1 query
for (const user of users) {
  const posts = await repo.all(repo.assoc(user, "posts")); // 1 more, for every user
}
// a thousand users: 1,001 queries
```

A preload loads the posts of all the users in one query:

```ts
const users = await repo.all(from(User, { preload: "posts" }));
// a thousand users: 2 queries
users[0]?.posts; // Post[], and a type error if you had not asked
```

Preloads compose like the rest of a query. A function that builds a query can add the
associations it needs, another can add more, and an association can also be loaded from a join
when you want to filter or order by it.

### Your types come from your code

A schema is a few lines of TypeScript, and the type of its records is inferred from it. There is
no generation step to run and no generated client to keep in sync:

```ts
const User = schema("users", {
  id: t.id(),
  email: t.string(),
  name: t.string({ nullable: true }),
});
type User = Infer<typeof User>; // { id: number; email: string; name: string | null }
```

Since a schema is a claim about a table, `ekto check` compares the two and fails your CI when a
column is missing, has another type, or may be `null` where the schema says it is not, or when the
primary keys differ.

### Steps that succeed or fail together

Signing someone up might insert a user, create their first project and record an event. `Multi`
describes those steps by name, runs them in one transaction, and tells you which one failed:

```ts
const result = await repo.transact(
  Multi.new<DB>()
    .insert("user", changeset(User.new(), params))
    .insert("project", ({ user }) =>
      buildAssoc(user, "projects", { name: "My first project" }),
    ),
);
if (!result.ok) result.step; // "user" or "project"; nothing was written
```

### Migrations you can roll back

The database changes with the code, in files that sit beside it. A migration says what to
create, and ekto works out how to undo it:

```ts
// migrations/20260115103000_create_users.ts
import { migration, table, uniqueIndex } from "ekto/migrate";

export default migration({
  change(m) {
    m.create(table("users"), (t) => {
      t.add("id", "bigserial", { primaryKey: true });
      t.add("email", "string", { null: false });
      t.add("name", "string");
      t.timestamps();
    });
    m.create(uniqueIndex("users", ["email"]));
  },
});
```

```bash
npx ekto gen.migration create_users  # write an empty migration
npx ekto migrate                     # run what has not run yet
npx ekto rollback                    # undo the last one: drops the index, then the table
```

Each migration runs in a transaction, so one that fails halfway leaves nothing behind. The
guides cover changing a busy PostgreSQL database safely.

### And the rest of what an application needs

Upserts, bulk writes and optimistic locking. Embedded schemas, for records kept as JSON
inside another, cast and validated with it. A connection pool the Repo owns. Schemas
generated from a database you already have. All of it is in the [documentation](#documentation).

## How it compares

**Query builders**, Kysely and Drizzle among them, give you typed SQL, and some load related
rows too. What is left is the part every application then writes by hand: deciding which input
may change what, validating it, reporting errors per field, turning constraint violations into
those errors, grouping writes into one transaction, isolating tests. ekto is that part, on top
of Kysely and not in place of it. You keep the query builder, and can always reach the Kysely
instance underneath.

**Schema-first tools with a generated client**, such as Prisma, give excellent types from a
schema file in their own language, and a query API of their own. ekto's schemas are TypeScript,
the types are inferred as you type with nothing to generate, and queries are SQL-shaped, so
what you know about SQL carries over.

**Classic ORMs**, where a record saves itself and loads its relations when you touch them, are
the model ekto leaves behind: records here are data, and the Repo does the work.

## Status

ekto is at 1.0, for PostgreSQL and SQLite on Node 24.3 or later. It is released on
[GitHub Releases](https://github.com/cosmic-byte-labs/ekto/releases), not on the npm registry:
install it from the release tarball, as below. It is inspired by Ecto and not affiliated with it.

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
(see [Configuration](guides/reference/configuration.md#sqlite)).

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

The `users` table comes from a migration; see
[Migrations and the `ekto` command](guides/migrations/migrations-and-the-ekto-command.md).

## Documentation

The guides and the API reference are one site: **<https://cosmic-byte-labs.github.io/ekto/>**.
The guides are also readable here:

**Introduction**

- [Getting started](guides/introduction/getting-started.md): a Repo, a schema and a migration,
  then inserting, querying, updating and deleting records.
- [Coming from Ecto](guides/introduction/coming-from-ecto.md): what maps directly and where
  ekto differs.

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

- [Migrations and the `ekto` command](guides/migrations/migrations-and-the-ekto-command.md):
  writing a migration, and migrating, generating and checking from the command line.
- [Anatomy of a migration](guides/migrations/anatomy-of-a-migration.md): what a migration runs,
  in which transaction, and with which locks and timeouts.
- [Safe migrations](guides/migrations/safe-migrations.md): changing a PostgreSQL database while
  the application keeps running.
- [Backfilling data](guides/migrations/backfilling-data.md): changing many rows in batches.
- [Squashing migrations](guides/migrations/squashing-migrations.md): replacing old migrations
  with a dump of the schema.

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
