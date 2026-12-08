import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import {
  getMeta,
  type Infer,
  isSchema,
  load,
  type Meta,
  meta,
  type New,
  putMeta,
  type SchemaOf,
  schema,
  t,
} from "./schema.ts";
import * as types from "./type.ts";
import { ok, type Type } from "./type.ts";
import type { Equal, Expect } from "./type-test.test-helper.ts";

const User = schema("users", {
  id: t.id(),
  email: t.string(),
  name: t.string({ nullable: true }),
  age: t.integer({ nullable: true }),
  role: t.enum(["admin", "member"], { default: "member" }),
  tags: t.array(t.string, { default: [] }),
  password: t.string({ virtual: true }),
  remember: t.boolean({ virtual: true, default: false }),
  password_hash: t.string({ redact: true }),
  ...t.timestamps(),
});

describe("schema types", () => {
  test("Infer gives loaded records, New gives built ones", () => {
    type User = Infer<typeof User>;
    type _loaded = Expect<
      Equal<
        User,
        {
          id: number;
          email: string;
          name: string | null;
          age: number | null;
          role: "admin" | "member";
          tags: (string | null)[];
          password: string | null;
          remember: boolean;
          password_hash: string;
          inserted_at: Date;
          updated_at: Date;
          readonly [meta]?: Meta<typeof User>;
        }
      >
    >;
    type _new = Expect<
      Equal<
        New<typeof User>,
        {
          id: number | null;
          email: string | null;
          name: string | null;
          age: number | null;
          role: "admin" | "member";
          tags: (string | null)[];
          password: string | null;
          remember: boolean;
          password_hash: string | null;
          inserted_at: Date | null;
          updated_at: Date | null;
          readonly [meta]?: Meta<typeof User>;
        }
      >
    >;
    assert.ok(true);
  });
});

describe("schema reflection", () => {
  test("isSchema recognises schemas only", () => {
    assert.ok(isSchema(User));
    assert.ok(!isSchema({ ...User }));
    assert.ok(!isSchema(User.new()));
    assert.ok(!isSchema(null));
  });

  test("splits persisted and virtual fields", () => {
    assert.equal(User.source, "users");
    assert.deepEqual(User.persistedFields, [
      "id",
      "email",
      "name",
      "age",
      "role",
      "tags",
      "password_hash",
      "inserted_at",
      "updated_at",
    ]);
    assert.deepEqual(User.virtualFields, ["password", "remember"]);
  });

  test("reports keys and generated fields", () => {
    assert.deepEqual(User.primaryKey, ["id"]);
    assert.equal(User.autogenerateId, "id");
    assert.deepEqual(User.autogenerateFields, ["inserted_at", "updated_at"]);
    assert.deepEqual(User.autoupdateFields, ["updated_at"]);
    assert.deepEqual(User.redactFields, ["password_hash"]);
    assert.equal(User.type("email").type, "string");
  });

  test("uuid keys generate in the app", () => {
    const Token = schema("tokens", {
      id: t.uuid({ primaryKey: true, autogenerate: true }),
    });
    assert.equal(Token.autogenerateId, undefined);
    assert.deepEqual(Token.autogenerateFields, ["id"]);
    const generate = Token.fields.id.options.autogenerate;
    assert.equal(typeof generate, "function");
    assert.match((generate as () => string)(), /^[0-9a-f-]{36}$/);
  });

  test("schemas without a primary key are allowed", () => {
    assert.deepEqual(schema("events", { name: t.string() }).primaryKey, []);
  });
});

describe("field options", () => {
  test("set the field's options, with false for those not given", () => {
    const f = t.string({ nullable: true, redact: true });
    assert.equal(f.options.nullable, true);
    assert.equal(f.options.redact, true);
    assert.equal(f.options.virtual, false);
    assert.equal(f.options.hasDefault, false);
    const d = t.enum(["a", "b"], { default: "b" });
    assert.equal(d.options.default, "b");
    assert.equal(d.options.hasDefault, true);
    assert.equal(
      typeof t.uuid({ autogenerate: true }).options.autogenerate,
      "function",
    );
  });

  test("arrays take a builder, a field or a type", () => {
    const tags = t.array(t.string, { default: [] });
    assert.deepEqual(tags.type.type, ["array", "string"]);
    assert.deepEqual(tags.options.default, []);
    assert.deepEqual(t.array(t.enum(["a", "b"])).type.type, [
      "array",
      "string",
    ]);
    assert.deepEqual(t.array(types.integer).type.type, ["array", "integer"]);
    assert.equal(t.array(t.enum(["a", "b"])).type.cast(["c"]).ok, false);
  });

  test("reject unknown options and options that conflict", () => {
    assert.throws(
      // @ts-expect-error nullabel is no option
      () => t.string({ nullabel: true }),
      /unknown field option nullabel/,
    );
    assert.throws(
      // @ts-expect-error a virtual field cannot be read after writes
      () => t.integer({ virtual: true, readAfterWrites: true }),
      /virtual/,
    );
    assert.throws(
      // @ts-expect-error an autogenerated field cannot have a default
      () => t.integer({ autogenerate: () => 1, default: 2 }),
      /autogenerated field cannot have a default/,
    );
    // @ts-expect-error a default must be one of the enum's values
    assert.throws(() => t.enum(["a", "b"], { default: "c" }), /invalid/);
  });

  test("types follow the options", () => {
    const S = schema("opts", {
      id: t.id(),
      a: t.string(),
      b: t.string({ nullable: true }),
      c: t.enum(["x", "y"], { default: "x" }),
      d: t.array(t.integer, { default: [] }),
      e: t.boolean({ virtual: true }),
      f: t.integer({ readAfterWrites: true }),
    });
    type R = Infer<typeof S>;
    type N = New<typeof S>;
    type _ = [
      Expect<Equal<R["a"], string>>,
      Expect<Equal<R["b"], string | null>>,
      Expect<Equal<R["c"], "x" | "y">>,
      Expect<Equal<R["d"], (number | null)[]>>,
      Expect<Equal<R["e"], boolean | null>>,
      Expect<Equal<N["a"], string | null>>,
      Expect<Equal<N["c"], "x" | "y">>,
    ];
    assert.deepEqual(S.new().d, []);
  });

  test("timestamps take names, false and a clock, as Ecto's", () => {
    const at = new Date("2026-01-02T03:04:05.678Z");
    const S = schema("stamped", {
      id: t.id(),
      ...t.timestamps({
        type: "utcDatetimeMsec",
        insertedAt: "created_at",
        updatedAt: false,
        autogenerate: () => at,
      }),
    });
    type R = Infer<typeof S>;
    type _ = [
      Expect<Equal<R["created_at"], Date>>,
      Expect<Equal<"inserted_at" | "updated_at" extends keyof R ? 1 : 0, 0>>,
    ];
    assert.deepEqual(S.autogenerateFields, ["created_at"]);
    assert.deepEqual(S.autoupdateFields, []);
    assert.equal(S.fields.created_at.type.type, "utcDatetimeMsec");
    assert.equal(
      (S.fields.created_at.options.autogenerate as () => Date)(),
      at,
    );
    assert.throws(
      () => t.timestamps({ insertedAt: "at", updatedAt: "at" }),
      /same name at/,
    );
  });
});

describe("schema validation", () => {
  test("rejects defaults that do not fit the type", () => {
    assert.throws(
      () => t.integer({ default: "x" as unknown as number }),
      TypeError,
    );
  });

  test("rejects autogenerate for types that cannot generate", () => {
    assert.throws(
      () => t.integer({ autogenerate: true }),
      /cannot autogenerate/,
    );
    assert.equal(
      typeof t.integer({ autogenerate: () => 1 }).options.autogenerate,
      "function",
    );
  });

  test("rejects virtual keys and several database-generated fields", () => {
    assert.throws(
      // @ts-expect-error a virtual field cannot be a primary key
      () => schema("x", { id: t.integer({ virtual: true, primaryKey: true }) }),
      TypeError,
    );
    assert.throws(
      () => schema("x", { a: t.id(), b: t.id() }),
      /only one field/,
    );
  });

  test("rejects invalid sources", () => {
    assert.throws(() => schema("users; drop table x", {}), TypeError);
    assert.throws(() => schema("app.users", {}), TypeError);
  });
});

describe("new", () => {
  test("applies defaults and marks the record as built", () => {
    const user = User.new();
    assert.equal(user.email, null);
    assert.equal(user.role, "member");
    assert.equal(user.remember, false);
    assert.equal(getMeta(user)?.state, "built");
    assert.equal(getMeta(user)?.schema, User);
  });

  test("takes attributes without casting them", () => {
    const user = User.new({ email: "a@b.c" });
    assert.equal(user.email, "a@b.c");
    assert.throws(() => User.new({ nope: 1 } as never), /unknown field nope/);
  });

  test("does not share mutable defaults between records", () => {
    const a = User.new();
    a.tags.push("x");
    assert.deepEqual(User.new().tags, []);
  });

  test("keeps metadata out of spreads and JSON", () => {
    const user = User.new();
    assert.equal(getMeta({ ...user }), undefined);
    assert.equal(JSON.stringify(user).includes("ekto"), false);
  });

  test("redacts fields on inspection", () => {
    const user = User.new({ password_hash: "secret" });
    const shown = inspect(user);
    assert.ok(!shown.includes("secret"), shown);
    assert.ok(shown.includes("**redacted**"), shown);
  });
});

describe("putMeta", () => {
  test("returns a copy with the new state", () => {
    const user = User.new();
    const deleted = putMeta(user, { state: "deleted" });
    assert.equal(getMeta(deleted)?.state, "deleted");
    assert.equal(getMeta(user)?.state, "built");
    assert.throws(() => putMeta({}, { state: "loaded" }), TypeError);
  });
});

describe("load", () => {
  const row = {
    id: 1,
    email: "a@b.c",
    name: null,
    role: "admin",
    tags: ["x"],
    password_hash: "h",
    inserted_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    unknown_column: 1,
  };

  test("loads known columns and marks the record as loaded", () => {
    const user = load(User, row);
    assert.equal(user.id, 1);
    assert.equal(user.role, "admin");
    assert.equal(getMeta(user)?.state, "loaded");
    assert.equal("unknown_column" in user, false);
  });

  test("keeps defaults for missing columns and never loads virtual fields", () => {
    const user = load(User, { id: 1, password: "nope" });
    assert.equal(user.role, "member");
    assert.equal(user.password, null);
  });

  test("throws when a value cannot be loaded", () => {
    assert.throws(
      () => load(User, { id: "1" }),
      /cannot load 1 as type id for field id/,
    );
  });

  test("runs the adapter loader first", () => {
    const user = load(User, { id: "7" }, (type, value) =>
      type.type === "id" && typeof value === "string" ? Number(value) : value,
    );
    assert.equal(user.id, 7);
  });
});

describe("custom types", () => {
  test("work like built-in ones", () => {
    const upper: Type<string> = {
      type: "string",
      cast: (v) =>
        typeof v === "string" ? ok(v.toUpperCase()) : { ok: false },
      load: (v) => ok(String(v)),
      dump: (v) => ok(v),
    };
    const Code = schema("codes", { code: t.custom(upper) });
    type _code = Expect<
      Equal<
        Infer<typeof Code>,
        { code: string; readonly [meta]?: Meta<typeof Code> }
      >
    >;
    assert.equal(load(Code, { code: "ab" }).code, "ab");
  });
});

describe("schema classes", () => {
  class Account extends schema("accounts", { id: t.id(), name: t.string() }) {
    static readonly label = "account";
  }

  test("a class extending a schema is the schema of its records", () => {
    assert.ok(isSchema(Account));
    assert.equal(Account.source, "accounts");
    assert.deepEqual(Account.persistedFields, ["id", "name"]);

    const built = Account.new({ name: "a" });
    assert.equal(getMeta(built)?.schema, Account);
    const loaded = load(Account, { id: 1, name: "b" });
    assert.equal(getMeta(loaded)?.schema, Account);
    type _schema = Expect<
      Equal<SchemaOf<Infer<typeof Account>>, typeof Account>
    >;
  });

  test("records are plain objects, not instances", () => {
    assert.throws(
      () => new (Account as unknown as new () => object)(),
      /records are plain objects; build one with accounts schema's new\(\)/,
    );
    assert.equal(Object.getPrototypeOf(Account.new()), Object.prototype);
  });

  test("the schema is frozen", () => {
    const Plain = schema("plains", { id: t.id() });
    assert.ok(Object.isFrozen(Plain));
    assert.equal(Plain.name, "plains");
  });
});
