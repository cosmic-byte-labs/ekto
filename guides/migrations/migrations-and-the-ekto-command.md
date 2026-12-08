---

title: Migrations and the ekto command
group: Migration Guides
---

# Migrations and the ekto command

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
[migration guides](anatomy-of-a-migration.md) cover what runs and how to change a
busy database safely.

## The ekto command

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

`check` runs [`checkSchemas`](../reference/schemas.md#checking-schemas-against-the-database) on the schemas exported by
the modules in `schemasFolder` (`src/schemas` by default; test files are skipped), on the config's
`schemas: [User, Post]` when it lists them, or on the files and folders you name:
`ekto check src/accounts src/blog/post.ts`. It prints one line per mismatch and exits with 1 when
any is an error; `--strict` also wants a field for every column.

```text
error   users.name: the column may be null, but the field is not nullable
warning posts.title: the field is nullable, but the column is NOT NULL
2 schemas checked: 1 error, 1 warning
```

`migrate`, `rollback` and `status` start the Repo with a pool of 2 (`--pool-size N`; 1 on SQLite). On PostgreSQL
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
