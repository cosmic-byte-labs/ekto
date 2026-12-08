/**
 * `checkSchemas` against real tables: on SQLite and, with `EKTO_PG_URL`, on
 * Postgres.
 */

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sql } from "kysely";
import { checkSchemas, type SchemaMismatch } from "./check.ts";
import { migration, references, table } from "./migrate/dsl.ts";
import { createMigrator } from "./migrate/runner.ts";
import { connectPg, skipWithoutPg } from "./postgres.test-helper.ts";
import { createRepo, type Repo } from "./repo.ts";
import { schema, t } from "./schema.ts";
import { sqlite } from "./sqlite/index.ts";
import { ok, type Type } from "./type.ts";

// Tables of this file start with ck_, as test files run concurrently on one
// Postgres database.
const PREFIX = "ck_";

/** A custom type stored as a string. */
const Slug: Type<{ slug: string }, "string"> = {
  type: "string",
  cast: (value) => ok({ slug: String(value) }),
  load: (value) => ok({ slug: String(value) }),
  dump: (value) => ok((value as { slug: string }).slug),
};

const brief = (mismatches: readonly SchemaMismatch[]) =>
  mismatches.map((m) => `${m.severity} ${m.kind} ${m.message}`);

function suite(connect: () => Repo) {
  const repo = connect();
  const pg = repo.adapter.name === "postgres";
  const run = async (text: string) => {
    await sql.raw(text).execute(repo.kysely);
  };
  const dropAll = async () => {
    for (const t of (await repo.adapter.describeTables?.(repo.kysely)) ?? [])
      if (t.name.startsWith(PREFIX))
        await run(`DROP TABLE IF EXISTS "${t.name}"${pg ? " CASCADE" : ""}`);
    if (pg) await run("DROP TYPE IF EXISTS ck_mood");
  };

  before(async () => {
    await dropAll();
    // Every column type of the migrations, as a migration writes it.
    await createMigrator({
      repo,
      migrationSource: "ck_schema_migrations",
      migrations: {
        "1_create": migration({
          change(m) {
            m.create(table("ck_authors"), (t) => {
              t.add("id", "bigserial", { primaryKey: true });
              t.add("name", "string", { null: false });
            });
            m.create(table("ck_everything"), (t) => {
              t.add("id", "uuid", { primaryKey: true });
              t.add("author_id", references("ck_authors"), { null: false });
              t.add("title", "string", { null: false });
              t.add("body", "text");
              t.add("slug", "string", { null: false });
              t.add("status", "string", { null: false });
              t.add("views", "integer", { null: false });
              t.add("big", "bigint");
              t.add("score", "float");
              t.add("price", "decimal", { precision: 10, scale: 2 });
              t.add("published", "boolean", { null: false });
              t.add("data", "binary");
              t.add("meta", "map");
              t.add("token", "uuid");
              t.add("day", "date");
              t.add("at", "time");
              t.add("seen_at", "utcDatetime");
              t.add("seen_at_msec", "utcDatetimeMsec");
              t.add("tags", ["array", "string"]);
              t.add("counts", ["array", "integer"]);
              t.timestamps();
            });
          },
        }),
      },
    }).migrate();
  });
  after(async () => {
    await dropAll();
    await repo.stop();
  });

  const Author = schema("ck_authors", { id: t.id(), name: t.string() });

  test("schemas that match the tables of migrations have no mismatches", async () => {
    const Everything = schema("ck_everything", {
      id: t.uuid({ primaryKey: true, autogenerate: true }),
      author_id: t.integer(),
      title: t.string(),
      body: t.string({ nullable: true }),
      slug: t.custom(Slug),
      status: t.enum(["draft", "published"]),
      views: t.integer(),
      big: t.integer({ nullable: true }),
      score: t.float({ nullable: true }),
      price: t.decimal({ nullable: true }),
      published: t.boolean(),
      data: t.binary({ nullable: true }),
      meta: t.map({ nullable: true }),
      token: t.uuid({ nullable: true }),
      day: t.date({ nullable: true }),
      at: t.time({ nullable: true }),
      seen_at: t.utcDatetime({ nullable: true }),
      seen_at_msec: t.utcDatetimeMsec({ nullable: true }),
      tags: t.array(t.string, { nullable: true }),
      counts: t.array(t.integer, { nullable: true }),
      draft: t.string({ virtual: true }),
      ...t.timestamps(),
    });
    assert.deepEqual(await checkSchemas(repo, [Author, Everything]), []);
    assert.deepEqual(
      await checkSchemas(repo, [Author, Everything], { strict: true }),
      [],
      "the virtual field needs no column",
    );
  });

  test("a schema may cover some of the columns, unless strict", async () => {
    const Title = schema("ck_everything", {
      id: t.uuid({ primaryKey: true }),
      title: t.string(),
      meta: t.any({ nullable: true }),
    });
    assert.deepEqual(await checkSchemas(repo, [Title]), []);
    const strict = await checkSchemas(repo, [Title], { strict: true });
    assert.equal(strict.length, 19);
    assert.ok(
      strict.every((m) => m.kind === "extraColumn" && m.severity === "error"),
    );
    assert.equal(
      strict[0]?.message,
      "ck_everything.author_id: the schema has no field for this column",
    );
  });

  test("reports missing tables and columns", async () => {
    const Missing = schema("ck_missing", { id: t.id() });
    const Extra = schema("ck_authors", {
      id: t.id(),
      name: t.string(),
      email: t.string(),
    });
    const mismatches = await checkSchemas(repo, [Missing, Extra]);
    assert.deepEqual(brief(mismatches), [
      "error missingTable table ck_missing does not exist",
      "error missingColumn ck_authors.email: the table has no such column",
    ]);
    assert.equal(mismatches[0]?.schema, Missing);
    assert.equal(mismatches[0]?.column, undefined);
    assert.equal(mismatches[1]?.schema, Extra);
    assert.equal(mismatches[1]?.table, "ck_authors");
    assert.equal(mismatches[1]?.column, "email");
  });

  test("reports a primary key that is not the table's", async () => {
    const ByName = schema("ck_authors", {
      id: t.integer(),
      name: t.string({ primaryKey: true }),
    });
    const Keyless = schema("ck_authors", { id: t.integer(), name: t.string() });
    assert.deepEqual(brief(await checkSchemas(repo, [ByName, Keyless])), [
      "error primaryKey ck_authors: the schema's primary key is (name), but the table's is (id)",
      "error primaryKey ck_authors: the schema's primary key is none, but the table's is (id)",
    ]);
  });

  test("reports fields and columns that disagree on null", async () => {
    const Loose = schema("ck_everything", {
      id: t.uuid({ primaryKey: true }),
      // The column may be null: records would hold a null their type denies.
      body: t.string(),
      // The column is NOT NULL: the type is only looser than it has to be.
      title: t.string({ nullable: true }),
    });
    assert.deepEqual(brief(await checkSchemas(repo, [Loose])), [
      "error nullability ck_everything.body: the column may be null, but the field is not nullable",
      "warning nullability ck_everything.title: the field is nullable, but the column is NOT NULL",
    ]);
  });

  test("reports columns whose type cannot hold the field's", async () => {
    const Wrong = schema("ck_everything", {
      id: t.uuid({ primaryKey: true }),
      // A string in an integer column, and the other way round.
      views: t.string(),
      title: t.integer(),
      // A custom type is checked by the type it is stored as.
      published: t.custom(Slug),
      data: t.string({ nullable: true }),
      body: t.binary({ nullable: true }),
    });
    const mismatches = await checkSchemas(repo, [Wrong]);
    assert.deepEqual(
      mismatches.map((m) => [m.kind, m.column, m.fieldType]),
      [
        ["incompatibleType", "views", "string"],
        ["incompatibleType", "title", "integer"],
        ["incompatibleType", "published", "string"],
        ["incompatibleType", "data", "string"],
        ["incompatibleType", "body", "binary"],
      ],
    );
    assert.equal(
      mismatches[0]?.message,
      `ck_everything.views: the field's type is string, but the column's is ${pg ? "int4" : "INTEGER"}`,
    );
    assert.equal(mismatches[0]?.dbType, pg ? "int4" : "INTEGER");
  });

  return { repo, run };
}

describe("checkSchemas on SQLite", () => {
  const { repo, run } = suite(() =>
    createRepo({ adapter: sqlite(), database: ":memory:", poolSize: 1 }),
  );

  test("a column fits by its affinity or by what its declared type names", async () => {
    await run(`CREATE TABLE ck_declared (
      id INTEGER PRIMARY KEY,
      flag BOOLEAN NOT NULL,
      day DATE NOT NULL,
      seen DATETIME NOT NULL,
      meta JSON NOT NULL,
      tags JSON NOT NULL,
      token UUID NOT NULL,
      name VARCHAR(40) NOT NULL,
      ratio DOUBLE NOT NULL,
      amount NUMERIC NOT NULL,
      untyped NOT NULL
    )`);
    const Declared = schema("ck_declared", {
      id: t.id(),
      flag: t.boolean(),
      day: t.date(),
      seen: t.utcDatetime(),
      meta: t.map(),
      tags: t.array(t.string),
      token: t.uuid(),
      name: t.string(),
      ratio: t.float(),
      amount: t.decimal(),
      untyped: t.binary(),
    });
    assert.deepEqual(await checkSchemas(repo, [Declared]), []);
    const Wrong = schema("ck_declared", {
      id: t.id(),
      // NUMERIC affinity would turn "2026" into a number.
      day: t.string(),
      name: t.array(t.string),
      ratio: t.integer(),
      untyped: t.string(),
      tags: t.map(),
      // A declared type that names a type fits that type alone, though its
      // NUMERIC affinity would store numbers.
      seen: t.integer(),
      token: t.float(),
      meta: t.boolean(),
      flag: t.integer(),
      amount: t.integer(),
    });
    assert.deepEqual(
      (await checkSchemas(repo, [Wrong])).map((m) => m.column),
      ["day", "ratio", "untyped", "seen", "token", "meta", "flag"],
    );
  });
});

describe("checkSchemas on Postgres", { skip: skipWithoutPg }, () => {
  const { repo, run } = suite(connectPg);

  test("knows PostgreSQL's types: enums, character types, integers, arrays", async () => {
    await run("CREATE TYPE ck_mood AS ENUM ('happy', 'sad')");
    await run(`CREATE TABLE ck_types (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      mood ck_mood NOT NULL,
      code char(3) NOT NULL,
      small smallint NOT NULL,
      big bigint NOT NULL,
      doc json NOT NULL,
      at timestamptz NOT NULL,
      ints integer[] NOT NULL,
      span interval NOT NULL
    )`);
    const Types = schema("ck_types", {
      id: t.id(),
      mood: t.enum(["happy", "sad"]),
      code: t.string(),
      small: t.integer(),
      big: t.integer(),
      doc: t.map(),
      at: t.utcDatetimeMsec(),
      ints: t.array(t.integer),
      span: t.any(),
    });
    assert.deepEqual(await checkSchemas(repo, [Types], { strict: true }), []);
    const Wrong = schema("ck_types", {
      id: t.id(),
      mood: t.integer(),
      small: t.float(),
      doc: t.string(),
      at: t.date(),
      ints: t.array(t.string),
      span: t.string(),
    });
    assert.deepEqual(
      brief(await checkSchemas(repo, [Wrong])).map((m) =>
        m.replace("error incompatibleType ck_types.", ""),
      ),
      [
        "mood: the field's type is integer, but the column's is ck_mood",
        "small: the field's type is float, but the column's is int2",
        "doc: the field's type is string, but the column's is json",
        "at: the field's type is date, but the column's is timestamptz",
        "ints: the field's type is {array, string}, but the column's is _int4",
        "span: the field's type is string, but the column's is interval",
      ],
    );
  });
});

test("checkSchemas needs an adapter that describes tables", async () => {
  const { describeTables: _, ...adapter } = sqlite();
  const repo = createRepo({ adapter, database: ":memory:", poolSize: 1 });
  try {
    await assert.rejects(
      checkSchemas(repo, []),
      /the sqlite adapter cannot check schemas against tables/,
    );
  } finally {
    await repo.stop();
  }
});
