// Ported from ecto_sql's integration_test/sql/migration.exs (Ecto.Integration.MigrationTest).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { type Kysely, sql } from "kysely";
import { connectPg, skipWithoutPg } from "../postgres.test-helper.ts";
import { createRepo, type Repo } from "../repo.ts";
import { type AnySchema, putMeta, schema, t } from "../schema.ts";
import { sqlite } from "../sqlite/index.ts";
import {
  index,
  type Migration,
  type MigrationContext,
  migration,
  references,
  type TableBuilder,
  table,
  uniqueIndex,
} from "./dsl.ts";
import { createMigrator } from "./runner.ts";

// biome-ignore lint/suspicious/noExplicitAny: schemaless queries
type AnyKysely = Kysely<any>;

// Ecto's table/2 adds this primary key; ekto's does not.
const id = (t: TableBuilder) => t.add("id", "bigserial", { primaryKey: true });

const CreateMigration = migration({
  up(m) {
    m.create(table("create_table_migration"), (t) => {
      id(t);
      t.add("value", "integer");
    });
    m.create(index("create_table_migration", ["value"], { unique: true }));
  },
  down(m) {
    m.drop(index("create_table_migration", ["value"], { unique: true }));
    m.drop(table("create_table_migration"));
  },
});

const AddColumnMigration = migration({
  up(m) {
    m.create(table("add_col_migration"), (t) => {
      id(t);
      t.add("value", "integer");
    });
    m.alter(table("add_col_migration"), (t) => {
      t.add("to_be_added", "integer");
    });
    m.execute(
      "INSERT INTO add_col_migration (value, to_be_added) VALUES (1, 2)",
    );
  },
  down(m) {
    m.drop(table("add_col_migration"));
  },
});

const AlterColumnMigration = migration({
  up(m) {
    m.create(table("alter_col_migration"), (t) => {
      id(t);
      t.add("from_null_to_not_null", "integer");
      t.add("from_not_null_to_null", "integer", { null: false });
      t.add("from_default_to_no_default", "integer", { default: 0 });
      t.add("from_no_default_to_default", "integer");
    });
    m.alter(table("alter_col_migration"), (t) => {
      t.modify("from_null_to_not_null", "string", { null: false });
      t.modify("from_not_null_to_null", "string", { null: true });
      t.modify("from_default_to_no_default", "integer", { default: null });
      t.modify("from_no_default_to_default", "integer", { default: 0 });
    });
    m.execute(
      "INSERT INTO alter_col_migration (from_null_to_not_null) VALUES ('foo')",
    );
  },
  down(m) {
    m.drop(table("alter_col_migration"));
  },
});

const AlterColumnFromMigration = migration({
  change(m) {
    m.create(table("modify_from_products"), (t) => {
      id(t);
      t.add("value", "integer");
      t.add("nullable", "integer", { null: false });
    });
    if (m.direction === "up")
      m.execute(async (db) => {
        await db
          .insertInto("modify_from_products")
          .values({ value: 1, nullable: 1 })
          .execute();
      });
    m.alter(table("modify_from_products"), (t) => {
      t.modify("value", "bigint", { from: "integer" });
      t.modify("nullable", "bigint", {
        null: true,
        from: { type: "integer", null: false },
      });
    });
  },
});

const AlterColumnFromPkeyMigration = migration({
  change(m) {
    m.create(table("modify_from_authors"), (t) => {
      t.add("id", "integer", { primaryKey: true });
    });
    m.create(table("modify_from_posts"), (t) => {
      id(t);
      t.add(
        "author_id",
        references("modify_from_authors", { type: "integer" }),
      );
    });
    if (m.direction === "up")
      m.execute(async (db) => {
        await db.insertInto("modify_from_authors").values({ id: 1 }).execute();
        await db
          .insertInto("modify_from_posts")
          .values({ author_id: 1 })
          .execute();
      });
    m.alter(table("modify_from_posts"), (t) => {
      // removes the constraint modify_from_posts_author_id_fkey
      t.modify("author_id", "integer", {
        from: references("modify_from_authors", { type: "integer" }),
      });
    });
    m.alter(table("modify_from_authors"), (t) => {
      t.modify("id", "bigint", { from: "integer" });
    });
    m.alter(table("modify_from_posts"), (t) => {
      // adds the constraint modify_from_posts_author_id_fkey
      t.modify(
        "author_id",
        references("modify_from_authors", { type: "bigint" }),
        { from: "integer" },
      );
    });
  },
});

const alterForeignKeyMigration = (
  ref: ReturnType<typeof references>,
): Migration =>
  migration({
    up(m) {
      m.create(table("alter_fk_users"), id);
      m.create(table("alter_fk_posts"), (t) => {
        id(t);
        t.add("alter_fk_user_id", "id");
      });
      m.alter(table("alter_fk_posts"), (t) => {
        t.modify("alter_fk_user_id", ref);
      });
    },
    down(m) {
      m.drop(table("alter_fk_posts"));
      m.drop(table("alter_fk_users"));
    },
  });

const AlterForeignKeyOnDeleteMigration = alterForeignKeyMigration(
  references("alter_fk_users", { onDelete: "nilifyAll" }),
);

const AlterForeignKeyOnUpdateMigration = alterForeignKeyMigration(
  references("alter_fk_users", { onUpdate: "updateAll" }),
);

const DropColumnMigration = migration({
  up(m) {
    m.create(table("drop_col_migration"), (t) => {
      id(t);
      t.add("value", "integer");
      t.add("to_be_removed", "integer");
    });
    m.execute(
      "INSERT INTO drop_col_migration (value, to_be_removed) VALUES (1, 2)",
    );
    m.alter(table("drop_col_migration"), (t) => {
      t.remove("to_be_removed");
    });
  },
  down(m) {
    m.drop(table("drop_col_migration"));
  },
});

const RenameColumnMigration = migration({
  up(m) {
    m.create(table("rename_col_migration"), (t) => {
      id(t);
      t.add("to_be_renamed", "integer");
    });
    m.rename(table("rename_col_migration"), "to_be_renamed", {
      to: "was_renamed",
    });
    m.execute("INSERT INTO rename_col_migration (was_renamed) VALUES (1)");
  },
  down(m) {
    m.drop(table("rename_col_migration"));
  },
});

const OnDeleteMigration = migration({
  up(m) {
    m.create(table("parent1"), id);
    m.create(table("parent2"), id);
    m.create(table("ref_migration"), (t) => {
      id(t);
      t.add("parent1", references("parent1", { onDelete: "nilifyAll" }));
    });
    m.alter(table("ref_migration"), (t) => {
      t.add("parent2", references("parent2", { onDelete: "deleteAll" }));
    });
  },
  down(m) {
    m.drop(table("ref_migration"));
    m.drop(table("parent1"));
    m.drop(table("parent2"));
  },
});

const RenameIndexMigration = migration({
  change(m) {
    m.create(table("composite_parent"), (t) => {
      id(t);
      t.add("key_id", "integer");
    });
    m.create(
      uniqueIndex("composite_parent", ["id", "key_id"], {
        name: "old_index_name",
      }),
    );
    m.rename(
      index("composite_parent", ["id", "key_id"], { name: "old_index_name" }),
      { to: "new_index_name" },
    );
  },
});

const ReferencesRollbackMigration = migration({
  change(m) {
    m.create(table("parent"), (t) => {
      id(t);
      t.add("name", "string");
    });
    m.create(table("child"), (t) => {
      id(t);
      t.add("parent_id", references("parent"));
    });
  },
});

const RenameMigration = migration({
  up(m) {
    m.create(table("posts_migration"), id);
    m.rename(table("posts_migration"), { to: table("new_posts_migration") });
  },
  down(m) {
    m.drop(table("new_posts_migration"));
  },
});

const NoErrorTableMigration = migration({
  change(m) {
    m.createIfNotExists(table("existing"), (t) => {
      id(t);
      t.add("name", "string");
    });
    m.createIfNotExists(table("existing"), (t) => {
      id(t);
      t.add("name", "string");
    });
    m.createIfNotExists(table("existing"), id);
    m.dropIfExists(table("existing"));
    m.dropIfExists(table("existing"));
  },
});

const NoErrorIndexMigration = migration({
  change(m) {
    m.createIfNotExists(index("posts", ["title"]));
    m.createIfNotExists(index("posts", ["title"]));
    m.dropIfExists(index("posts", ["title"]));
    m.dropIfExists(index("posts", ["title"]));
  },
});

const InferredDropIndexMigration = migration({
  change(m) {
    m.create(index("posts", ["title"]));
  },
});

const AlterPrimaryKeyMigration = migration({
  change(m) {
    m.create(table("no_pk"), (t) => {
      t.add("dummy", "string");
    });
    m.alter(table("no_pk"), (t) => {
      t.add("id", "serial", { primaryKey: true });
    });
  },
});

const AddColumnIfNotExistsMigration = migration({
  up(m) {
    m.create(table("add_col_if_not_exists_migration"), id);
    m.alter(table("add_col_if_not_exists_migration"), (t) => {
      t.addIfNotExists("value", "integer");
      t.addIfNotExists("to_be_added", "integer");
    });
    m.execute(
      "INSERT INTO add_col_if_not_exists_migration (value, to_be_added) VALUES (1, 2)",
    );
  },
  down(m) {
    m.drop(table("add_col_if_not_exists_migration"));
  },
});

const DropColumnIfExistsMigration = migration({
  up(m) {
    m.create(table("drop_col_if_exists_migration"), (t) => {
      id(t);
      t.add("value", "integer");
      t.add("to_be_removed", "integer");
    });
    m.execute(
      "INSERT INTO drop_col_if_exists_migration (value, to_be_removed) VALUES (1, 2)",
    );
    m.alter(table("drop_col_if_exists_migration"), (t) => {
      t.removeIfExists("to_be_removed", "integer");
    });
  },
  down(m) {
    m.drop(table("drop_col_if_exists_migration"));
  },
});

const NoErrorOnConditionalColumnMigration = migration({
  up(m: MigrationContext) {
    m.create(table("no_error_on_conditional_column_migration"), id);
    m.alter(table("no_error_on_conditional_column_migration"), (t) => {
      t.addIfNotExists("value", "integer");
      t.addIfNotExists("value", "integer");
      t.removeIfExists("value", "integer");
      t.removeIfExists("value", "integer");
    });
  },
  down(m) {
    m.drop(table("no_error_on_conditional_column_migration"));
  },
});

// Schemas for reading the tables the migrations create (Ecto reads them
// schemaless, which loads integers as integers).
const Parent = schema("parent", { id: t.id() });
const Parent1 = schema("parent1", { id: t.id() });
const Parent2 = schema("parent2", { id: t.id() });
const RefMigration = schema("ref_migration", {
  id: t.id(),
  parent1: t.integer({ nullable: true }),
  parent2: t.integer({ nullable: true }),
});
const AddCol = schema("add_col_migration", {
  id: t.id(),
  to_be_added: t.integer({ nullable: true }),
});
const AlterCol = schema("alter_col_migration", {
  id: t.id(),
  from_null_to_not_null: t.string({ nullable: true }),
  from_not_null_to_null: t.string({ nullable: true }),
  from_default_to_no_default: t.integer({ nullable: true }),
  from_no_default_to_default: t.integer({ nullable: true }),
});
const ModifyFromProducts = schema("modify_from_products", {
  id: t.id(),
  value: t.integer({ nullable: true }),
});
const ModifyFromPosts = schema("modify_from_posts", {
  id: t.id(),
  author_id: t.integer({ nullable: true }),
});
const AlterFkUsers = schema("alter_fk_users", { id: t.id() });
const AlterFkPosts = schema("alter_fk_posts", {
  id: t.id(),
  alter_fk_user_id: t.integer({ nullable: true }),
});
const RenameCol = schema("rename_col_migration", {
  id: t.id(),
  was_renamed: t.integer({ nullable: true }),
});
const AddColIfNotExists = schema("add_col_if_not_exists_migration", {
  id: t.id(),
  to_be_added: t.integer({ nullable: true }),
});

// Children before parents, for SQLite, which drops without CASCADE.
const TABLES = [
  "create_table_migration",
  "add_col_migration",
  "alter_col_migration",
  "modify_from_products",
  "modify_from_posts",
  "modify_from_authors",
  "alter_fk_posts",
  "alter_fk_users",
  "drop_col_migration",
  "rename_col_migration",
  "ref_migration",
  "parent1",
  "parent2",
  "composite_parent",
  "child",
  "parent",
  "posts_migration",
  "new_posts_migration",
  "existing",
  "no_pk",
  "add_col_if_not_exists_migration",
  "drop_col_if_exists_migration",
  "no_error_on_conditional_column_migration",
  "posts",
  "schema_migrations",
];

const column = async <S extends AnySchema, K extends string>(
  repo: Repo,
  s: S,
  field: K,
) =>
  (await repo.all(s)).map(
    (row) => (row as unknown as Record<K, unknown>)[field],
  );

interface Backend {
  readonly name: string;
  readonly skip: string | false;
  readonly sqlite: boolean;
  connect(): { repo: Repo; cleanup: () => void };
}

const backends: Backend[] = [
  {
    name: "PostgreSQL",
    skip: skipWithoutPg,
    sqlite: false,
    connect: () => ({ repo: connectPg(), cleanup: () => {} }),
  },
  ...(["sqlite3", "node:sqlite"] as const).map(
    (driver): Backend => ({
      name: `SQLite (${driver})`,
      skip: false,
      sqlite: true,
      connect: () => {
        const dir = mkdtempSync(join(tmpdir(), "ekto-migration-"));
        return {
          repo: createRepo({
            adapter: sqlite({ driver }),
            database: join(dir, "test.db"),
          }),
          cleanup: () => rmSync(dir, { recursive: true, force: true }),
        };
      },
    }),
  ),
];

let migrationNumber = 1_000_000;

for (const backend of backends)
  describe(`MigrationTest on ${backend.name}`, { skip: backend.skip }, () => {
    let PoolRepo: Repo;
    let db: AnyKysely;
    let cleanup: () => void;
    // ecto_sqlite3 excludes these tags from its integration tests.
    const unsupported = (tag: string) =>
      backend.sqlite && `ecto_sqlite3 excludes :${tag}`;

    const reset = async () => {
      for (const name of TABLES)
        await sql
          .raw(
            `DROP TABLE IF EXISTS "${name}"${backend.sqlite ? "" : " CASCADE"}`,
          )
          .execute(db);
    };

    before(async () => {
      const connected = backend.connect();
      PoolRepo = connected.repo;
      db = PoolRepo.kysely;
      cleanup = connected.cleanup;
      await reset();
    });

    after(async () => {
      await reset();
      await PoolRepo.stop();
      cleanup();
    });

    beforeEach(async () => {
      await reset();
      // Ecto's integration migration creates posts.
      await sql
        .raw(
          backend.sqlite
            ? "CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT)"
            : "CREATE TABLE posts (id bigserial PRIMARY KEY, title varchar(100))",
        )
        .execute(db);
    });

    /** Ecto.Migrator's up/4 and down/4 for one migration, with a unique version. */
    const migrator = (name: string, m: Migration) => {
      const num = ++migrationNumber;
      const run = createMigrator({
        repo: PoolRepo,
        migrations: { [`${num}_${name}`]: m },
      });
      const ran = [{ version: num, name }];
      return {
        up: async () => assert.deepEqual(await run.migrate(), ran),
        down: async () => assert.deepEqual(await run.rollback(), ran),
      };
    };

    test("create and drop table and indexes", async () => {
      const m = migrator("create_migration", CreateMigration);
      await m.up();
      await m.down();
    });

    test("correctly infers how to drop index", async () => {
      const m = migrator("inferred_drop_index", InferredDropIndexMigration);
      await m.up();
      await m.down();
    });

    const supportsOnDelete = async (
      parent1Record: object,
      parent2Record: object,
    ) => {
      const m = migrator("on_delete_migration", OnDeleteMigration);
      await m.up();

      const parent1 = (await PoolRepo.insertOrThrow(parent1Record)) as {
        id: number;
      };
      const parent2 = (await PoolRepo.insertOrThrow(parent2Record)) as {
        id: number;
      };

      await PoolRepo.exec(
        sql.raw(
          `INSERT INTO ref_migration (parent1, parent2) VALUES (${parent1.id}, ${parent2.id})`,
        ),
      );

      const reader = async () =>
        (await PoolRepo.all(RefMigration)).map((r) => [r.parent1, r.parent2]);
      assert.deepEqual(await reader(), [[parent1.id, parent2.id]]);

      await PoolRepo.deleteOrThrow(parent1);
      assert.deepEqual(await reader(), [[null, parent2.id]]);

      await PoolRepo.deleteOrThrow(parent2);
      assert.deepEqual(await reader(), []);

      await m.down();
    };

    test("supports on delete", () =>
      supportsOnDelete(
        putMeta(Parent.new(), { source: "parent1" }),
        putMeta(Parent.new(), { source: "parent2" }),
      ));

    // The same, with a schema per table instead of putMeta.
    test("supports on delete (a schema per parent table)", () =>
      supportsOnDelete(Parent1.new(), Parent2.new()));

    test("rename index", async () => {
      const m = migrator("rename_index_migration", RenameIndexMigration);
      await m.up();
      await m.down();
    });

    test("rolls back references in change/1", async () => {
      const m = migrator(
        "references_rollback_migration",
        ReferencesRollbackMigration,
      );
      await m.up();
      await m.down();
    });

    test("create table if not exists and drop table if exists does not raise on failure", async () => {
      await migrator("no_error_table_migration", NoErrorTableMigration).up();
    });

    test("create index if not exists and drop index if exists does not raise on failure", async () => {
      await migrator("no_error_index_migration", NoErrorIndexMigration).up();
    });

    test("add column", async () => {
      const m = migrator("add_column_migration", AddColumnMigration);
      await m.up();
      assert.deepEqual(await column(PoolRepo, AddCol, "to_be_added"), [2]);
      await m.down();
    });

    test("modify column", { skip: unsupported("modify_column") }, async () => {
      const m = migrator("alter_column_migration", AlterColumnMigration);
      await m.up();

      assert.deepEqual(
        await column(PoolRepo, AlterCol, "from_null_to_not_null"),
        ["foo"],
      );
      assert.deepEqual(
        await column(PoolRepo, AlterCol, "from_not_null_to_null"),
        [null],
      );
      assert.deepEqual(
        await column(PoolRepo, AlterCol, "from_default_to_no_default"),
        [null],
      );
      assert.deepEqual(
        await column(PoolRepo, AlterCol, "from_no_default_to_default"),
        [0],
      );

      const query =
        "INSERT INTO `alter_col_migration` (\"from_not_null_to_null\") VALUES ('foo')";
      await assert.rejects(PoolRepo.exec(sql.raw(query)));

      await m.down();
    });

    test("modify column with from", {
      skip: unsupported("modify_column"),
    }, async () => {
      const m = migrator(
        "alter_column_from_migration",
        AlterColumnFromMigration,
      );
      await m.up();
      assert.deepEqual(
        await column(PoolRepo, ModifyFromProducts, "value"),
        [1],
      );
      await m.down();
    });

    test("modify column with from and pkey", {
      skip: unsupported("alter_primary_key"),
    }, async () => {
      const m = migrator(
        "alter_column_from_pkey_migration",
        AlterColumnFromPkeyMigration,
      );
      await m.up();
      assert.deepEqual(
        await column(PoolRepo, ModifyFromPosts, "author_id"),
        [1],
      );
      await m.down();
    });

    test("modify foreign key's on_delete constraint", {
      skip: unsupported("alter_foreign_key"),
    }, async () => {
      const m = migrator(
        "alter_foreign_key_on_delete_migration",
        AlterForeignKeyOnDeleteMigration,
      );
      await m.up();

      await PoolRepo.exec(db.insertInto("alter_fk_users").defaultValues());
      const [userId] = await column(PoolRepo, AlterFkUsers, "id");
      assert.notEqual(userId, undefined);

      await PoolRepo.exec(
        db.insertInto("alter_fk_posts").values({ alter_fk_user_id: userId }),
      );
      await PoolRepo.exec(db.deleteFrom("alter_fk_users"));
      assert.deepEqual(
        await column(PoolRepo, AlterFkPosts, "alter_fk_user_id"),
        [null],
      );

      await m.down();
    });

    test("modify foreign key's on_update constraint", {
      skip: unsupported("assigns_id_type"),
    }, async () => {
      const m = migrator(
        "alter_foreign_key_on_update_migration",
        AlterForeignKeyOnUpdateMigration,
      );
      await m.up();

      await PoolRepo.exec(db.insertInto("alter_fk_users").defaultValues());
      const [userId] = await column(PoolRepo, AlterFkUsers, "id");
      assert.notEqual(userId, undefined);

      await PoolRepo.exec(
        db.insertInto("alter_fk_posts").values({ alter_fk_user_id: userId }),
      );
      await PoolRepo.exec(db.updateTable("alter_fk_users").set({ id: 12345 }));
      assert.deepEqual(
        await column(PoolRepo, AlterFkPosts, "alter_fk_user_id"),
        [12345],
      );

      await PoolRepo.exec(db.deleteFrom("alter_fk_posts"));
      await m.down();
    });

    test("remove column", async () => {
      const m = migrator("drop_column_migration", DropColumnMigration);
      await m.up();
      // Qualified, as Ecto's query is; SQLite reads an unknown quoted
      // column as a string.
      await assert.rejects(
        PoolRepo.query(
          db
            .selectFrom("drop_col_migration")
            .select("drop_col_migration.to_be_removed"),
        ),
      );
      await m.down();
    });

    test("rename column", async () => {
      const m = migrator("rename_column_migration", RenameColumnMigration);
      await m.up();
      assert.deepEqual(await column(PoolRepo, RenameCol, "was_renamed"), [1]);
      await m.down();
    });

    test("rename table", async () => {
      const m = migrator("rename_migration", RenameMigration);
      await m.up();
      await m.down();
    });

    test("alter primary key", {
      skip: unsupported("alter_primary_key"),
    }, async () => {
      const m = migrator(
        "alter_primary_key_migration",
        AlterPrimaryKeyMigration,
      );
      await m.up();
      await m.down();
    });

    test("add if not exists and remove if exists does not raise on failure", {
      skip: unsupported("add_column_if_not_exists"),
    }, async () => {
      const m = migrator(
        "no_error_on_conditional_column_migration",
        NoErrorOnConditionalColumnMigration,
      );
      await m.up();
      await m.down();
    });

    test("add column if not exists", {
      skip: unsupported("add_column_if_not_exists"),
    }, async () => {
      const m = migrator(
        "add_column_if_not_exists_migration",
        AddColumnIfNotExistsMigration,
      );
      await m.up();
      assert.deepEqual(
        await column(PoolRepo, AddColIfNotExists, "to_be_added"),
        [2],
      );
      await m.down();
    });

    test("remove column when exists", {
      skip: unsupported("remove_column_if_exists"),
    }, async () => {
      const m = migrator(
        "drop_column_if_exists_migration",
        DropColumnIfExistsMigration,
      );
      await m.up();
      await assert.rejects(
        PoolRepo.query(
          db
            .selectFrom("drop_col_if_exists_migration")
            .select("drop_col_if_exists_migration.to_be_removed"),
        ),
      );
      await m.down();
    });
  });
