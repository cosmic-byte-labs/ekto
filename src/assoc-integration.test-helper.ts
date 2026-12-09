/**
 * The schemas and tables of Ecto's integration tests (ecto's
 * integration_test/support/schemas.exs and ecto_sql's migration.exs) that
 * the association and preload cases use, and a suite runner that runs a
 * suite on PostgreSQL and on SQLite with both drivers, as Ecto runs its
 * integration cases on every adapter.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe } from "node:test";
import { CompiledQuery } from "kysely";
import { belongsTo, hasMany, hasOne, manyToMany } from "./association.ts";
import type { KyselyDB } from "./postgres/index.ts";
import { connectPg, pgUrl, skipWithoutPg } from "./postgres.test-helper.ts";
import { queries } from "./query.ts";
import { createRepo, type Repo } from "./repo.ts";
import { getMeta, schema, t } from "./schema.ts";
import { sqlite } from "./sqlite/index.ts";

export class Post extends schema("posts", {
  id: t.id(),
  counter: t.integer({ nullable: true }),
  title: t.string({ nullable: true }),
  blob: t.binary({ nullable: true }),
  temp: t.string({ virtual: true, default: "temp" }),
  public: t.boolean({ default: true }),
  cost: t.decimal({ nullable: true }),
  visits: t.integer({ nullable: true }),
  intensity: t.float({ nullable: true }),
  bid: t.uuid({ nullable: true }),
  uuid: t.uuid({ autogenerate: true }),
  meta: t.map({ nullable: true }),
  links: t.map({ nullable: true }),
  intensities: t.map({ nullable: true }),
  posted: t.date({ nullable: true }),
  author_id: t.integer({ nullable: true }),
  ...t.timestamps(),
}) {
  static associations = {
    comments: hasMany(() => Comment, { foreignKey: "post_id" }),
    ordered_comments: hasMany(() => Comment, {
      foreignKey: "post_id",
      preloadOrder: { text: "asc" },
    }),
    permalink: hasOne(() => Permalink, { foreignKey: "post_id" }),
    comments_authors: hasMany(() => User, {
      through: ["comments", "author"],
    }),
    author: belongsTo(() => User),
    users: manyToMany(() => User, {
      joinThrough: "posts_users",
      joinKeys: { post_id: "id", user_id: "id" },
    }),
    ordered_users: manyToMany(() => User, {
      joinThrough: "posts_users",
      joinKeys: { post_id: "id", user_id: "id" },
      preloadOrder: { name: "desc" },
    }),
    users_comments: hasMany(() => Comment, { through: ["users", "comments"] }),
    comments_authors_permalinks: hasMany(() => Permalink, {
      through: ["comments_authors", "permalink"],
    }),
  };
}

export class Comment extends schema("comments", {
  id: t.id(),
  text: t.string({ nullable: true }),
  lock_version: t.integer({ default: 1 }),
  post_id: t.integer({ nullable: true }),
  author_id: t.integer({ nullable: true }),
}) {
  static associations = {
    post: belongsTo(() => Post),
    author: belongsTo(() => User),
    post_permalink: hasOne(() => Permalink, { through: ["post", "permalink"] }),
    author_permalink: hasOne(() => Permalink, {
      through: ["author", "permalink"],
    }),
  };
}

// Ecto's `url` field has the source uniform_resource_locator; ekto has no
// field sources, so the column is `url`.
export class Permalink extends schema("permalinks", {
  id: t.id(),
  url: t.string({ nullable: true }),
  title: t.string({ nullable: true }),
  posted: t.date({ virtual: true }),
  post_id: t.integer({ nullable: true }),
  user_id: t.integer({ nullable: true }),
}) {
  static associations = {
    post: belongsTo(() => Post),
    user: belongsTo(() => User),
    post_comments_authors: hasMany(() => User, {
      through: ["post", "comments_authors"],
    }),
    user_posts: hasMany(() => Post, { through: ["user", "posts"] }),
  };
}

export class PostUser extends schema("posts_users_pk", {
  id: t.id(),
  user_id: t.integer({ nullable: true }),
  post_id: t.integer({ nullable: true }),
  ...t.timestamps(),
}) {
  static associations = {
    user: belongsTo(() => User),
    post: belongsTo(() => Post),
  };
}

/** The join table of `Post.users`, for `insertAll` (Ecto's `insert_all "posts_users"`). */
export const PostsUsers = schema("posts_users", {
  post_id: t.integer({ nullable: true }),
  user_id: t.integer({ nullable: true }),
});

export class User extends schema("users", {
  id: t.id(),
  name: t.string({ nullable: true }),
  custom_id: t.uuid({ nullable: true }),
  ...t.timestamps(),
}) {
  static associations = {
    comments: hasMany(() => Comment, { foreignKey: "author_id" }),
    permalink: hasOne(() => Permalink, { foreignKey: "user_id" }),
    posts: hasMany(() => Post, { foreignKey: "author_id" }),
    custom: belongsTo(() => Custom, { references: "bid" }),
    schema_posts: manyToMany(() => Post, {
      joinThrough: PostUser,
      joinKeys: { user_id: "id", post_id: "id" },
    }),
    related_2nd_order_posts: hasMany(() => Post, {
      through: ["posts", "users", "posts"],
    }),
    users_through_schema_posts: hasMany(() => User, {
      through: ["schema_posts", "users"],
    }),
    v2_comments: hasMany(() => Comment, {
      foreignKey: "author_id",
      where: { lock_version: 2 },
    }),
    v2_comments_posts: hasMany(() => Post, {
      through: ["v2_comments", "post"],
    }),
    co_commenters: hasMany(() => User, {
      through: ["comments", "post", "comments_authors"],
    }),
  };
}

export class Custom extends schema("customs", {
  bid: t.uuid({ primaryKey: true, autogenerate: true }),
  uuid: t.uuid({ nullable: true }),
}) {
  static associations = {
    customs: manyToMany(() => Custom, {
      joinThrough: "customs_customs",
      joinKeys: { custom_id1: "bid", custom_id2: "bid" },
    }),
  };
}

export type DB = KyselyDB<
  [
    typeof Post,
    typeof Comment,
    typeof Permalink,
    typeof PostUser,
    typeof PostsUsers,
    typeof User,
    typeof Custom,
  ]
>;

export const { from } = queries<DB>();

const TABLES = [
  "customs_customs",
  "customs",
  "comments",
  "permalinks",
  "posts_users_pk",
  "posts_users",
  "posts",
  "users",
];

// As ecto_sql's integration migration creates them on PostgreSQL.
const PG_DDL = [
  `CREATE TABLE users (
    id bigserial PRIMARY KEY,
    name varchar(255),
    custom_id uuid,
    inserted_at timestamp(0) NOT NULL,
    updated_at timestamp(0) NOT NULL
  )`,
  `CREATE TABLE posts (
    id bigserial PRIMARY KEY,
    title varchar(100),
    counter integer,
    blob bytea,
    bid uuid,
    uuid uuid,
    meta jsonb,
    links jsonb,
    intensities jsonb,
    public boolean,
    cost numeric(2,1),
    visits integer,
    wrapped_visits integer,
    intensity float,
    author_id integer,
    posted date,
    read_only varchar(255),
    inserted_at timestamp(0),
    updated_at timestamp(0)
  )`,
  `CREATE TABLE posts_users (
    post_id bigint REFERENCES posts (id),
    user_id bigint REFERENCES users (id)
  )`,
  `CREATE TABLE posts_users_pk (
    id bigserial PRIMARY KEY,
    post_id bigint REFERENCES posts (id),
    user_id bigint REFERENCES users (id),
    inserted_at timestamp(0) NOT NULL,
    updated_at timestamp(0) NOT NULL
  )`,
  "CREATE UNIQUE INDEX posts_uuid_index ON posts (uuid)",
  `CREATE TABLE permalinks (
    id bigserial PRIMARY KEY,
    url varchar(255),
    title varchar(255),
    post_id bigint REFERENCES posts (id),
    user_id bigint REFERENCES users (id)
  )`,
  "CREATE UNIQUE INDEX permalinks_post_id_index ON permalinks (post_id)",
  "CREATE UNIQUE INDEX permalinks_url_index ON permalinks (url)",
  `CREATE TABLE comments (
    id bigserial PRIMARY KEY,
    text varchar(100),
    lock_version integer DEFAULT 1,
    post_id bigint REFERENCES posts (id),
    author_id bigint REFERENCES users (id)
  )`,
  "CREATE TABLE customs (bid uuid PRIMARY KEY, uuid uuid)",
  "CREATE UNIQUE INDEX customs_uuid_index ON customs (uuid)",
  `CREATE TABLE customs_customs (
    custom_id1 uuid REFERENCES customs (bid),
    custom_id2 uuid REFERENCES customs (bid)
  )`,
];

// As ecto_sqlite3 creates them from the same migration.
const SQLITE_DDL = [
  `CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    custom_id TEXT,
    inserted_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    counter INTEGER,
    blob BLOB,
    bid TEXT,
    uuid TEXT,
    meta TEXT,
    links TEXT,
    intensities TEXT,
    public INTEGER,
    cost DECIMAL(2,1),
    visits INTEGER,
    wrapped_visits INTEGER,
    intensity NUMERIC,
    author_id INTEGER,
    posted TEXT,
    read_only TEXT,
    inserted_at TEXT,
    updated_at TEXT
  )`,
  `CREATE TABLE posts_users (
    post_id INTEGER REFERENCES posts (id),
    user_id INTEGER REFERENCES users (id)
  )`,
  `CREATE TABLE posts_users_pk (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER REFERENCES posts (id),
    user_id INTEGER REFERENCES users (id),
    inserted_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  "CREATE UNIQUE INDEX posts_uuid_index ON posts (uuid)",
  `CREATE TABLE permalinks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT,
    title TEXT,
    post_id INTEGER REFERENCES posts (id),
    user_id INTEGER REFERENCES users (id)
  )`,
  "CREATE UNIQUE INDEX permalinks_post_id_index ON permalinks (post_id)",
  "CREATE UNIQUE INDEX permalinks_url_index ON permalinks (url)",
  `CREATE TABLE comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT,
    lock_version INTEGER DEFAULT 1,
    post_id INTEGER REFERENCES posts (id),
    author_id INTEGER REFERENCES users (id)
  )`,
  "CREATE TABLE customs (bid TEXT PRIMARY KEY, uuid TEXT)",
  "CREATE UNIQUE INDEX customs_uuid_index ON customs (uuid)",
  `CREATE TABLE customs_customs (
    custom_id1 TEXT REFERENCES customs (bid),
    custom_id2 TEXT REFERENCES customs (bid)
  )`,
];

/** What a suite's tests get: the Repo of the adapter they run on. */
export interface Integration {
  readonly adapter: "postgres" | "sqlite";
  readonly repo: Repo<DB>;
}

const run = async (repo: Repo<DB>, text: string) => {
  await repo.kysely.executeQuery(CompiledQuery.raw(text));
};

/** `EKTO_PG_URL` with the PostgreSQL schema `name` as the search path. */
function pgUrlIn(name: string): string | undefined {
  if (pgUrl === undefined) return undefined;
  const options = encodeURIComponent(`-c search_path=${name}`);
  return `${pgUrl}${pgUrl.includes("?") ? "&" : "?"}options=${options}`;
}

/**
 * Defines the suite `body` on PostgreSQL (in a schema of its own, `name`,
 * so that suites can run at the same time) and on SQLite with each driver,
 * with the tables created before it and emptied before each test.
 */
export function describeIntegration(
  title: string,
  name: string,
  body: (ctx: Integration) => void,
): void {
  const targets = [
    { label: "PostgreSQL", adapter: "postgres", skip: skipWithoutPg },
    { label: "SQLite, sqlite3", adapter: "sqlite", driver: "sqlite3" },
    { label: "SQLite, node:sqlite", adapter: "sqlite", driver: "node:sqlite" },
  ] as const;
  for (const target of targets) {
    const skip = "skip" in target ? target.skip : false;
    describe(`${title} (${target.label})`, { skip }, () => {
      let repo: Repo<DB> | undefined;
      let dir: string | undefined;
      const ctx: Integration = {
        adapter: target.adapter,
        get repo() {
          if (repo === undefined) throw new Error("the Repo is not started");
          return repo;
        },
      };

      before(async () => {
        if (target.adapter === "postgres") {
          repo = connectPg<DB>({ url: pgUrlIn(name) });
          await run(repo, `DROP SCHEMA IF EXISTS ${name} CASCADE`);
          await run(repo, `CREATE SCHEMA ${name}`);
          for (const statement of PG_DDL) await run(repo, statement);
        } else {
          dir = mkdtempSync(join(tmpdir(), `ekto-${name}-`));
          repo = createRepo<DB>({
            adapter: sqlite({ driver: target.driver }),
            database: join(dir, "test.db"),
          });
          for (const statement of SQLITE_DDL) await run(repo, statement);
        }
      });

      after(async () => {
        if (repo !== undefined) {
          if (target.adapter === "postgres") {
            await run(repo, `DROP SCHEMA IF EXISTS ${name} CASCADE`);
          }
          await repo.stop();
        }
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      });

      beforeEach(async () => {
        const current = ctx.repo;
        if (target.adapter === "postgres") {
          await run(current, `TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY`);
        } else {
          for (const table of TABLES) {
            await run(current, `DELETE FROM ${table}`);
          }
        }
      });

      body(ctx);
    });
  }
}

type Tuple<T, N extends number, R extends T[] = []> = R["length"] extends N
  ? R
  : Tuple<T, N, [...R, T]>;

/**
 * The values, asserted to be `n` (an Elixir match of a list of `n`
 * elements), as a tuple to destructure.
 */
export function exactly<T, const N extends number>(
  values: readonly T[],
  n: N,
): Tuple<T, N> {
  assert.equal(values.length, n, `expected ${n} values, got ${values.length}`);
  return [...values] as unknown as Tuple<T, N>;
}

/** The records sorted by id (the tests' `sort_by_id`). */
export function sortById<R extends { readonly id: unknown }>(
  values: readonly R[],
): R[] {
  return [...values].sort((a, b) => Number(a.id) - Number(b.id));
}

/**
 * Asserts that `values` are records of `schema` with the given ids, in
 * order (Ecto's `[%Comment{id: ^cid1}, %Comment{id: ^cid2}] = values`).
 */
export function assertRecords(
  values: unknown,
  schema: object,
  ids: readonly unknown[],
): void {
  assert.ok(Array.isArray(values), `expected a list, got ${String(values)}`);
  assert.deepEqual(
    values.map((value: object) => getMeta(value)?.schema),
    ids.map(() => schema),
  );
  assert.deepEqual(
    values.map((value: { id?: unknown }) => value.id),
    ids,
  );
}

/** Asserts that `value` is a record of `schema` with the id (`%Post{id: ^id}`). */
export function assertRecord(
  value: unknown,
  schema: object,
  id: unknown,
): void {
  assert.ok(typeof value === "object" && value !== null, "expected a record");
  assert.equal(getMeta(value)?.schema, schema);
  assert.equal((value as { id?: unknown }).id, id);
}

/** Ecto's `%Ecto.Association.NotLoaded{} = record.name`. */
export function assertNotLoaded(record: object, name: string): void {
  assert.ok(!Object.hasOwn(record, name), `${name} is loaded`);
}
