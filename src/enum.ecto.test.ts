// Ported from Ecto's test/ecto/enum_test.exs (Ecto.EnumTest).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cast } from "./changeset.ts";
import { load, schema, t } from "./schema.ts";
import {
  type ArrayType,
  castValue,
  dumpValue,
  type EnumType,
  enumOf,
  ok,
} from "./type.ts";

const EnumSchema = schema("my_schema", {
  id: t.id(),
  my_enum: t.enum(["foo", "bar", "baz"], { nullable: true }),
  my_enums: t.array(t.enum(["foo", "bar", "baz"]), { nullable: true }),
  virtual_enum: t.enum(["foo", "bar", "baz"], { virtual: true }),
  not_enum: t.string({ nullable: true }),
});

const schemalessTypes = {
  my_enum: enumOf(["foo", "bar", "baz"]),
  my_enums: { of: enumOf(["foo", "bar", "baz"]) },
};

const enumType = (field: "my_enum" | "virtual_enum") =>
  EnumSchema.type(field) as unknown as EnumType<string>;
const arrayEnumType = (field: "my_enums") =>
  EnumSchema.type(field) as unknown as ArrayType<string> & {
    of: EnumType<string>;
  };

const errorResult = { ok: false };

describe("Ecto.Enum", () => {
  test("schema", () => {
    const type = enumType("my_enum");
    assert.equal(type.type, "string");
    assert.deepEqual(type.values, ["foo", "bar", "baz"]);

    const types = arrayEnumType("my_enums");
    assert.deepEqual(types.type, ["array", "string"]);
    assert.equal(types.of.type, "string");
    assert.deepEqual(types.of.values, ["foo", "bar", "baz"]);
  });

  test("type", () => {
    assert.equal(EnumSchema.type("my_enum").type, "string");
    assert.deepEqual(EnumSchema.type("my_enums").type, ["array", "string"]);
  });

  test("bad values", () => {
    assert.throws(() => t.enum(undefined as never), TypeError);
  });

  test("bad values: values that are not of the runtime representation", () => {
    assert.throws(() => t.enum([1, 2] as never), TypeError);
  });

  test("repeated values", () => {
    assert.throws(() => t.enum(["foo", "foo"]), /values must be unique/);
  });
});

describe("cast", () => {
  test("casts null", () => {
    const changeset = cast(EnumSchema.new(), { my_enum: null }, ["my_enum"]);
    assert.equal(changeset.valid, true);
  });

  test("casts strings", () => {
    let changeset = cast(EnumSchema.new(), { my_enum: "foo" }, ["my_enum"]);
    assert.equal(changeset.valid, true);
    assert.deepEqual(changeset.changes, { my_enum: "foo" });

    changeset = cast(EnumSchema.new(), { my_enums: ["foo"] }, ["my_enums"]);
    assert.equal(changeset.valid, true);
    assert.deepEqual(changeset.changes, { my_enums: ["foo"] });
  });

  test("rejects bad strings", () => {
    const changeset = cast(EnumSchema.new(), { my_enum: "bar2" }, ["my_enum"]);
    assert.equal(changeset.valid, false);
    assert.deepEqual(changeset.changes, {});
    assert.equal(changeset.errors.length, 1);
    const [err] = changeset.errors;
    assert.ok(err);
    assert.equal(err.field, "my_enum");
    assert.equal(err.message, "is invalid");
    const { enum: values, ...rest } = err.meta as Record<string, unknown>;
    assert.deepEqual([...(values as string[])].sort(), ["bar", "baz", "foo"]);
    assert.deepEqual(rest, { type: "string", validation: "inclusion" });
  });

  test("rejects bad strings in arrays, with the element's index in source", () => {
    const changeset = cast(EnumSchema.new(), { my_enums: ["bar2"] }, [
      "my_enums",
    ]);
    assert.equal(changeset.valid, false);
    assert.deepEqual(changeset.changes, {});
    assert.equal(changeset.errors.length, 1);
    const [err] = changeset.errors;
    assert.ok(err);
    assert.equal(err.field, "my_enums");
    assert.equal(err.message, "is invalid");
    const { enum: values, ...rest } = err.meta as Record<string, unknown>;
    assert.deepEqual([...(values as string[])].sort(), ["bar", "baz", "foo"]);
    assert.deepEqual(rest, {
      type: ["array", "string"],
      validation: "inclusion",
      source: [0],
    });
  });

  test("rejects bad atoms", () => {
    const changeset = cast(EnumSchema.new(), { my_enums: "bar2" }, [
      "my_enums",
    ]);
    assert.equal(changeset.valid, false);
    assert.deepEqual(changeset.changes, {});
    assert.deepEqual(
      changeset.errors.map(({ field, message, meta }) => ({
        field,
        message,
        meta,
      })),
      [
        {
          field: "my_enums",
          message: "is invalid",
          meta: { type: ["array", "string"], validation: "cast" },
        },
      ],
    );
  });
});

describe("dump", () => {
  test("accepts valid values", () => {
    assert.deepEqual(dumpValue(EnumSchema.type("my_enum"), "foo"), ok("foo"));
    assert.deepEqual(
      dumpValue(EnumSchema.type("my_enums"), ["foo"]),
      ok(["foo"]),
    );
  });

  test("rejects invalid atom", () => {
    assert.deepEqual(
      dumpValue(EnumSchema.type("my_enum"), "foo2"),
      errorResult,
    );
  });

  test("rejects invalid value", () => {
    assert.deepEqual(
      dumpValue(EnumSchema.type("my_enum"), ["a", "b", "c"]),
      errorResult,
    );
  });
});

describe("load", () => {
  test("loads valid values", () => {
    assert.equal(load(EnumSchema, { id: 1, my_enum: "foo" }).my_enum, "foo");
    assert.deepEqual(load(EnumSchema, { id: 1, my_enums: ["foo"] }).my_enums, [
      "foo",
    ]);
  });

  test("reject invalid values", () => {
    assert.throws(
      () => load(EnumSchema, { id: 1, my_enum: "foo2" }),
      /cannot load foo2/,
    );
  });
});

describe("values/2", () => {
  test("returns correct values", () => {
    assert.deepEqual(enumType("my_enum").values, ["foo", "bar", "baz"]);
    assert.deepEqual(arrayEnumType("my_enums").of.values, [
      "foo",
      "bar",
      "baz",
    ]);
    assert.deepEqual(enumType("virtual_enum").values, ["foo", "bar", "baz"]);

    assert.deepEqual(schemalessTypes.my_enum.values, ["foo", "bar", "baz"]);
    assert.deepEqual(schemalessTypes.my_enums.of.values, ["foo", "bar", "baz"]);
  });
});

describe("dump_values/2", () => {
  test("returns correct values", () => {
    const dumped = (type: EnumType<string>) =>
      type.values.map((value) => {
        const result = dumpValue(type, value);
        assert.ok(result.ok);
        return result.value;
      });
    assert.deepEqual(dumped(enumType("my_enum")), ["foo", "bar", "baz"]);
    assert.deepEqual(dumped(arrayEnumType("my_enums").of), [
      "foo",
      "bar",
      "baz",
    ]);
    assert.deepEqual(dumped(enumType("virtual_enum")), ["foo", "bar", "baz"]);

    assert.deepEqual(dumped(schemalessTypes.my_enum), ["foo", "bar", "baz"]);
    assert.deepEqual(dumped(schemalessTypes.my_enums.of), [
      "foo",
      "bar",
      "baz",
    ]);
  });
});

describe("cast_value/3", () => {
  test("returns correct values", () => {
    const type = EnumSchema.type("my_enum");
    assert.deepEqual(castValue(type, "foo"), ok("foo"));
    assert.equal(castValue(type, "qux").ok, false);
  });
});

describe("mappings/2", () => {
  test("raises on bad fields", () => {
    assert.throws(() => EnumSchema.type("foo" as never), /unknown field foo/);
  });
});
