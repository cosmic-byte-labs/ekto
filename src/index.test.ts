import assert from "node:assert/strict";
import { test } from "node:test";

test("the package entry point exports the public API", async () => {
  const ekto = await import("./index.ts");
  assert.equal(typeof ekto.schema, "function");
  assert.equal(typeof ekto.t.string, "function");
  assert.equal(ekto.types.integer.type, "integer");
  assert.equal(typeof ekto.createRepo, "function");
  assert.equal(typeof ekto.StaleEntryError, "function");
  assert.equal(typeof ekto.hasMany, "function");
  assert.equal(typeof ekto.queries, "function");
  assert.equal(typeof ekto.cast, "function");
  assert.equal(typeof ekto.Changeset, "function");
  assert.equal(typeof ekto.CastError, "function");
});

test("types holds the built-in types and what a custom type needs", async () => {
  const { types } = await import("./index.ts");
  assert.deepEqual(Object.keys(types).sort(), [
    "any",
    "array",
    "binary",
    "boolean",
    "castValue",
    "castValueOrThrow",
    "date",
    "decimal",
    "dumpValue",
    "embeddedDump",
    "embeddedLoad",
    "enum",
    "equalValues",
    "error",
    "float",
    "id",
    "integer",
    "loadValue",
    "map",
    "ok",
    "string",
    "time",
    "utcDatetime",
    "utcDatetimeMsec",
    "uuid",
  ]);
  const color = types.enum(["red", "green"]);
  assert.deepEqual(types.castValue(color, "red"), types.ok("red"));
  assert.equal(types.castValue(color, "blue").ok, false);
});

test("the entry point keeps internals to itself", async () => {
  const ekto: Record<string, unknown> = await import("./index.ts");
  for (const name of [
    "load",
    "meta",
    "ok",
    "error",
    "castValue",
    "castValueOrThrow",
    "loadValue",
    "dumpValue",
    "embeddedDump",
    "embeddedLoad",
    "equalValues",
  ])
    assert.equal(ekto[name], undefined, name);
  const migrate: Record<string, unknown> = await import("./migrate/index.ts");
  assert.equal(migrate.reverse, undefined);
  const postgres: Record<string, unknown> = await import("./postgres/index.ts");
  assert.equal(postgres.postgresDdl, undefined);
  const sqlite: Record<string, unknown> = await import("./sqlite/index.ts");
  assert.equal(sqlite.sqliteDdl, undefined);
});
