/**
 * The schemas and tables of Ecto's integration tests (ecto's
 * `integration_test/support/schemas.exs` and ecto_sql's
 * `integration_test/support/migration.exs`), translated to ekto, and suites
 * that run on PostgreSQL and on SQLite with both drivers.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe } from "node:test";
import { CompiledQuery } from "kysely";
import type {
  DdlCommand,
  MigrationContext,
  TableBuilder,
} from "./migrate/dsl.ts";
import { record, references, table, uniqueIndex } from "./migrate/dsl.ts";
import type { KyselyDB } from "./postgres/index.ts";
import { postgres } from "./postgres/index.ts";
import { pgUrl, skipWithoutPg } from "./postgres.test-helper.ts";
import { queries } from "./query.ts";
import { createRepo, type Repo } from "./repo.ts";
import { embeddedSchema, schema, t } from "./schema.ts";
import { sqlite } from "./sqlite/index.ts";
import { error, ok, type Type } from "./type.ts";

/** Ecto's `WrappedInteger`: integers as `{:int, integer}`. */
export const WrappedInteger: Type<readonly ["int", number], "integer"> = {
  type: "integer",
  cast: (value) =>
    typeof value === "number" && Number.isInteger(value)
      ? ok(["int", value] as const)
      : error(),
  load: (value) =>
    typeof value === "number" ? ok(["int", value] as const) : error(),
  dump: (value) =>
    Array.isArray(value) && value[0] === "int" ? ok(value[1]) : error(),
};

export const Post = schema("posts", {
  id: t.id(),
  counter: t.integer({ nullable: true }),
  title: t.string({ nullable: true }),
  blob: t.binary({ nullable: true }),
  temp: t.string({ default: "temp", virtual: true }),
  public: t.boolean({ default: true, nullable: true }),
  cost: t.decimal({ nullable: true }),
  visits: t.integer({ nullable: true }),
  wrapped_visits: t.custom(WrappedInteger, { nullable: true }),
  intensity: t.float({ nullable: true }),
  bid: t.uuid({ nullable: true }),
  uuid: t.uuid({ autogenerate: true, nullable: true }),
  meta: t.map({ nullable: true }),
  links: t.map({ nullable: true }),
  intensities: t.map({ nullable: true }),
  posted: t.date({ nullable: true }),
  author_id: t.integer({ nullable: true }),
  ...t.timestamps(),
});

export const Comment = schema("comments", {
  id: t.id(),
  text: t.string({ nullable: true }),
  lock_version: t.integer({ default: 1, nullable: true }),
  post_id: t.integer({ nullable: true }),
  author_id: t.integer({ nullable: true }),
});

/** Ecto's field `url` has `source: :uniform_resource_locator`; ekto has no field sources. */
export const Permalink = schema("permalinks", {
  id: t.id(),
  url: t.string({ nullable: true }),
  title: t.string({ nullable: true }),
  posted: t.date({ virtual: true }),
  post_id: t.integer({ nullable: true }),
  user_id: t.integer({ nullable: true }),
});

export const User = schema("users", {
  id: t.id(),
  name: t.string({ nullable: true }),
  custom_id: t.uuid({ nullable: true }),
  ...t.timestamps(),
});

export const Custom = schema("customs", {
  bid: t.uuid({ primaryKey: true, autogenerate: true }),
  uuid: t.uuid({ nullable: true }),
});

export const Barebone = schema("barebones", {
  num: t.integer({ nullable: true }),
});

/** Ecto's `PrefixedString`: stored without its prefix, also in embeds. */
export const PrefixedString: Type<string, "string"> = {
  type: "string",
  embedAs: "dump",
  cast: (value) => (typeof value === "string" ? ok(value) : error()),
  load: (value) =>
    typeof value === "string" ? ok(`PREFIX-${value}`) : error(),
  dump: (value) =>
    typeof value === "string" && value.startsWith("PREFIX-")
      ? ok(value.slice("PREFIX-".length))
      : error(),
};

/** Ecto's `ItemColor`: nested embeds. */
export const ItemColor = embeddedSchema({
  name: t.string({ nullable: true }),
});

/** Ecto's `Item`, without its `belongs_to :user`: ekto embeds have no associations. */
export const Item = embeddedSchema({
  reference: t.custom(PrefixedString, { nullable: true }),
  price: t.integer({ nullable: true }),
  valid_at: t.date({ nullable: true }),
  primary_color: t.embedsOne(ItemColor),
  secondary_colors: t.embedsMany(ItemColor),
});

export const Tag = schema("tags", {
  id: t.id(),
  ints: t.array(t.integer, { nullable: true }),
  uuids: t.array(t.uuid, { default: [], nullable: true }),
  items: t.embedsMany(Item),
});

/** Ecto's field `metadata` has `source: :meta`. */
export const Order = schema("orders", {
  id: t.id(),
  label: t.string({ nullable: true }),
  item: t.embedsOne(Item),
  items: t.embedsMany(Item),
  meta: t.map({ nullable: true }),
  permalink_id: t.integer({ nullable: true }),
});

export const CompositePk = schema("composite_pk", {
  a: t.integer({ primaryKey: true }),
  b: t.integer({ primaryKey: true }),
  name: t.string({ nullable: true }),
});

export const PostUserCompositePk = schema("posts_users_composite_pk", {
  user_id: t.integer({ primaryKey: true }),
  post_id: t.integer({ primaryKey: true }),
  ...t.timestamps(),
});

/** Ecto's `naive_datetime_usec` and `utc_datetime_usec`; ekto has no naive datetimes. */
export const Usec = schema("usecs", {
  id: t.id(),
  naive_datetime_usec: t.utcDatetimeMsec({ nullable: true }),
  utc_datetime_usec: t.utcDatetimeMsec({ nullable: true }),
});

export type DB = KyselyDB<
  [
    typeof Post,
    typeof Comment,
    typeof Permalink,
    typeof User,
    typeof Custom,
    typeof Barebone,
    typeof Tag,
    typeof Order,
    typeof CompositePk,
    typeof PostUserCompositePk,
    typeof Usec,
  ]
>;

export const { from, kysely } = queries<DB>();

/** Ecto's `Ecto.Integration.Migration`, without the tables these tests do not use. */
function migration(m: MigrationContext) {
  const id = (c: TableBuilder) =>
    c.add("id", "bigserial", { primaryKey: true });
  m.create(table("users"), (c) => {
    id(c);
    c.add("name", "string");
    c.add("custom_id", "uuid");
    c.timestamps();
  });
  m.create(table("posts"), (c) => {
    id(c);
    c.add("title", "string", { size: 100 });
    c.add("counter", "integer");
    c.add("blob", "binary");
    c.add("bid", "uuid");
    c.add("uuid", "uuid");
    c.add("meta", "map");
    c.add("links", "map");
    c.add("intensities", "map");
    c.add("public", "boolean");
    c.add("cost", "decimal", { precision: 2, scale: 1 });
    c.add("visits", "integer");
    c.add("wrapped_visits", "integer");
    c.add("intensity", "float");
    c.add("author_id", "integer");
    c.add("posted", "date");
    c.add("read_only", "string");
    c.timestamps({ null: true });
  });
  m.create(table("posts_users"), (c) => {
    c.add("post_id", references("posts"));
    c.add("user_id", references("users"));
  });
  m.create(uniqueIndex("posts", ["uuid"]));
  m.create(table("permalinks"), (c) => {
    id(c);
    c.add("url", "string");
    c.add("title", "string");
    c.add("post_id", references("posts"));
    c.add("user_id", references("users"));
  });
  m.create(uniqueIndex("permalinks", ["post_id"]));
  m.create(uniqueIndex("permalinks", ["url"]));
  m.create(table("comments"), (c) => {
    id(c);
    c.add("text", "string", { size: 100 });
    c.add("lock_version", "integer", { default: 1 });
    c.add("post_id", references("posts"));
    c.add("author_id", references("users"));
  });
  m.create(table("customs"), (c) => {
    c.add("bid", "uuid", { primaryKey: true });
    c.add("uuid", "uuid");
  });
  m.create(uniqueIndex("customs", ["uuid"]));
  m.create(table("barebones"), (c) => {
    id(c);
    c.add("num", "integer");
  });
  m.create(table("orders"), (c) => {
    id(c);
    c.add("label", "string");
    c.add("item", "map");
    c.add("items", "map");
    c.add("meta", "map");
    c.add("permalink_id", references("permalinks"));
  });
  m.create(table("tags"), (c) => {
    id(c);
    c.add("ints", ["array", "integer"]);
    c.add("uuids", ["array", "uuid"], { default: [] });
    // Ecto's {:array, :map}: ekto stores a t.embedsMany as one JSON value.
    c.add("items", "map");
  });
  m.create(table("composite_pk"), (c) => {
    c.add("a", "integer", { primaryKey: true });
    c.add("b", "integer", { primaryKey: true });
    c.add("name", "string");
  });
  m.create(table("posts_users_composite_pk"), (c) => {
    id(c);
    c.add("post_id", references("posts"), { primaryKey: true });
    c.add("user_id", references("users"), { primaryKey: true });
    c.timestamps();
  });
  m.create(uniqueIndex("posts_users_composite_pk", ["post_id", "user_id"]));
  m.create(table("usecs"), (c) => {
    id(c);
    c.add("naive_datetime_usec", "utcDatetimeMsec");
    c.add("utc_datetime_usec", "utcDatetimeMsec");
  });
}

/** Children first, so rows can be deleted in this order. */
const TABLES = [
  "posts_users_composite_pk",
  "posts_users",
  "comments",
  "orders",
  "permalinks",
  "posts",
  "users",
  "customs",
  "barebones",
  "tags",
  "composite_pk",
  "usecs",
];

/**
 * The tags each adapter's Ecto test helper excludes (ecto_sql's
 * `pg/test_helper.exs` and ecto_sqlite3's `test_helper.exs`), as far as the
 * ported tests use them.
 */
const EXCLUDES: Readonly<Record<"postgres" | "sqlite", readonly string[]>> = {
  postgres: [
    "selected_as_with_having",
    "selected_as_with_order_by_expression",
    "without_conflict_target",
  ],
  sqlite: [
    "array_type",
    "transaction_isolation",
    "insert_cell_wise_defaults",
    "insert_select",
    "microsecond_precision",
    "foreign_key_constraint",
    "like_match_blob",
    "map_type_schemaless",
    "concat",
    "placeholders",
    "json_extract_path",
    "bitstring_type",
    "duration_type",
    "selected_as_with_group_by",
    "selected_as_with_order_by",
    "selected_as_with_order_by_expression",
    "selected_as_with_having",
    "multicolumn_distinct",
  ],
};

export interface Suite {
  readonly adapter: "postgres" | "sqlite";
  /** The SQLite driver, on SQLite. */
  readonly driver: "sqlite3" | "node:sqlite" | undefined;
  /** The `skip` option for a test with Ecto's `tags`, if the adapter excludes one. */
  excluded(...tags: string[]): string | false;
  /** The Repo, from `before` on. */
  readonly repo: Repo<DB>;
}

const ADAPTERS = [
  { name: "PostgreSQL", adapter: "postgres", skip: skipWithoutPg },
  {
    name: "SQLite (sqlite3)",
    adapter: "sqlite",
    driver: "sqlite3",
    skip: false,
  },
  {
    name: "SQLite (node:sqlite)",
    adapter: "sqlite",
    driver: "node:sqlite",
    skip: false,
  },
] as const;

const raw = (repo: Repo<DB>, text: string) =>
  repo.kysely.executeQuery(CompiledQuery.raw(text));

/**
 * Runs `fn` on each adapter, on fresh tables emptied before each test.
 * `pgSchema` is the PostgreSQL schema the tables go in, so that test files
 * running at the same time do not share them.
 */
export function integrationSuites(
  name: string,
  pgSchema: string,
  fn: (suite: Suite) => void,
): void {
  for (const config of ADAPTERS) {
    describe(`${name} on ${config.name}`, { skip: config.skip }, () => {
      let repo: Repo<DB> | undefined;
      let dir: string | undefined;
      const excludes = EXCLUDES[config.adapter];

      before(async () => {
        if (config.adapter === "postgres") {
          const url = new URL(pgUrl as string);
          url.searchParams.set("options", `-c search_path=${pgSchema}`);
          repo = createRepo<DB>({
            adapter: postgres(),
            url: url.toString(),
            poolSize: 4,
          });
          await raw(repo, `DROP SCHEMA IF EXISTS ${pgSchema} CASCADE`);
          await raw(repo, `CREATE SCHEMA ${pgSchema}`);
        } else {
          dir = mkdtempSync(join(tmpdir(), "ekto-integration-"));
          repo = createRepo<DB>({
            adapter: sqlite({ driver: config.driver }),
            database: join(dir, "test.db"),
          });
        }
        const ddl = repo.adapter.ddl;
        if (!ddl) throw new Error(`${config.name} has no DDL`);
        for (const command of record("up", migration, config.adapter))
          for (const statement of ddl(command as DdlCommand))
            await raw(repo, statement);
      });

      beforeEach(async () => {
        if (!repo) return;
        if (config.adapter === "postgres")
          await raw(
            repo,
            `TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`,
          );
        else for (const name of TABLES) await raw(repo, `DELETE FROM ${name}`);
      });

      after(async () => {
        if (repo && config.adapter === "postgres")
          await raw(repo, `DROP SCHEMA IF EXISTS ${pgSchema} CASCADE`);
        await repo?.stop();
        if (dir) rmSync(dir, { recursive: true, force: true });
      });

      fn({
        adapter: config.adapter,
        driver: "driver" in config ? config.driver : undefined,
        excluded: (...tags) => {
          const tag = tags.find((tag) => excludes.includes(tag));
          return tag === undefined
            ? false
            : `${config.name} excludes Ecto's :${tag} tests`;
        },
        get repo() {
          if (!repo) throw new Error("the Repo starts in before()");
          return repo;
        },
      });
    });
  }
}
