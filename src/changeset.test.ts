import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import {
  type AnyChangeset,
  Changeset,
  cast,
  change,
  InvalidChangesetError,
  type StandardSchemaV1,
  schemaless,
} from "./changeset.ts";
import { getMeta, type Infer, load, type New, schema, t } from "./schema.ts";
import * as types from "./type.ts";
import type { Equal, Expect } from "./type-test.test-helper.ts";

const User = schema("users", {
  id: t.id(),
  email: t.string(),
  name: t.string({ nullable: true }),
  age: t.integer({ nullable: true }),
  score: t.decimal({ nullable: true }),
  role: t.enum(["admin", "member"], { default: "member" }),
  tags: t.array(t.string, { default: [] }),
  password: t.string({ virtual: true }),
  terms: t.boolean({ virtual: true }),
  lock_version: t.integer({ default: 1 }),
  password_hash: t.string({ redact: true }),
});

const loaded = () =>
  load(User, {
    id: 1,
    email: "a@b.c",
    name: "Ann",
    age: 30,
    password_hash: "h",
  });

function errorsOf(changeset: AnyChangeset) {
  return changeset.errors.map(({ field, message, meta }) => [
    field,
    message,
    meta,
  ]);
}

describe("cast", () => {
  test("casts permitted params and ignores the rest", () => {
    const cs = cast(User.new(), { email: "x@y.z", age: "42", role: "admin" }, [
      "email",
      "age",
    ]);
    assert.ok(cs instanceof Changeset);
    assert.deepEqual(cs.changes, { email: "x@y.z", age: 42 });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.params, { email: "x@y.z", age: "42", role: "admin" });
  });

  test("throws on unknown permitted fields and params that are not objects", () => {
    assert.throws(
      () => cast(User.new(), {}, ["nope" as never]),
      /unknown field nope/,
    );
    assert.throws(() => cast(User.new(), "x", ["email"]), types.CastError);
    assert.throws(() => cast({ a: 1 }, {}, ["a"]), /schemaless/);
  });

  test("does not record values equal to the current ones, unless forced", () => {
    assert.deepEqual(
      cast(loaded(), { age: "30", name: "Bo" }, ["age", "name"]).changes,
      {
        name: "Bo",
      },
    );
    assert.deepEqual(
      cast(loaded(), { age: "30" }, ["age"], { force: true }).changes,
      { age: 30 },
    );
  });

  test("turns empty values into the default", () => {
    const cs = cast(loaded(), { name: "  ", tags: ["a", "", "b"] }, [
      "name",
      "tags",
    ]);
    assert.deepEqual(cs.changes, { name: null, tags: ["a", "b"] });
    const admin = load(User, { id: 1, role: "admin" });
    assert.deepEqual(cast(admin, { role: "" }, ["role"]).changes, {
      role: "member",
    });
    const custom = cast(loaded(), { name: "-" }, ["name"], {
      emptyValues: ["-"],
    });
    assert.deepEqual(custom.changes, { name: null });
  });

  test("adds an error for values that cannot be cast", () => {
    const cs = cast(User.new(), { age: "x", email: 1 }, ["email", "age"]);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["age", "is invalid", { validation: "cast", type: "integer" }],
      ["email", "is invalid", { validation: "cast", type: "string" }],
    ]);
    assert.deepEqual(cs.changes, {});
  });

  test("keeps null elements of an array and drops empty ones, as Ecto", () => {
    const cs = cast(User.new(), { tags: [null, " a", ""] }, ["tags"]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.changes, { tags: [null, " a"] });
  });

  test("names the allowed values of an enum it cannot cast", () => {
    const cs = cast(User.new(), { role: "owner" }, ["role"]);
    assert.deepEqual(errorsOf(cs), [
      [
        "role",
        "is invalid",
        { validation: "inclusion", enum: ["admin", "member"], type: "string" },
      ],
    ]);
  });

  test("takes a custom message", () => {
    const cs = cast(User.new(), { age: "x" }, ["age"], {
      message: (field, meta) => `${field} is not a ${String(meta.type)}`,
    });
    assert.equal(cs.errors[0]?.message, "age is not a integer");
  });

  test("casting onto a changeset merges params, changes and errors", () => {
    const first = cast(User.new(), { age: "x" }, ["age"]);
    const second = cast(first, { email: "a@b.c" }, ["email"]);
    assert.deepEqual(second.params, { age: "x", email: "a@b.c" });
    assert.deepEqual(second.changes, { email: "a@b.c" });
    assert.equal(second.valid, false);
    assert.equal(second.errors.length, 1);
  });

  test("the cast method casts onto the changeset, as the function does", () => {
    const first = cast(User.new(), { age: "x" }, ["age"]);
    const second = first.cast({ email: "a@b.c", name: "" }, ["email", "name"], {
      emptyValues: [],
    });
    assert.deepEqual(second.params, { age: "x", email: "a@b.c", name: "" });
    assert.deepEqual(second.changes, { email: "a@b.c", name: "" });
    assert.equal(second.errors.length, 1);
    assert.deepEqual(first.changes, {});
  });

  test("changesets are immutable", () => {
    const cs = cast(User.new(), { email: "a@b.c" }, ["email"]);
    assert.throws(() => {
      (cs.changes as Record<string, unknown>).email = "x";
    }, TypeError);
    assert.ok(Object.isFrozen(cs));
  });
});

describe("change and friends", () => {
  test("change puts changes without casting and drops unchanged values", () => {
    const cs = change(loaded(), { age: 30, name: "Bo" });
    assert.deepEqual(cs.changes, { name: "Bo" });
  });

  test("the change method puts changes onto the changeset", () => {
    const cs = change(loaded(), { name: "Bo" }).change({
      age: 31,
      name: "Ann",
    });
    assert.deepEqual(cs.changes, { age: 31 });
    assert.deepEqual(cs.change().changes, { age: 31 });
  });

  test("putChange removes a change back to the original value", () => {
    const cs = change(loaded())
      .putChange("name", "Bo")
      .putChange("name", "Ann");
    assert.deepEqual(cs.changes, {});
  });

  test("forceChange, deleteChange and updateChange", () => {
    const cs = change(loaded()).forceChange("age", 30);
    assert.deepEqual(cs.changes, { age: 30 });
    assert.deepEqual(cs.deleteChange("age").changes, {});
    const upper = change(loaded(), { name: "bo" }).updateChange(
      "name",
      (v) => v?.toUpperCase() ?? null,
    );
    assert.deepEqual(upper.changes, { name: "BO" });
    assert.deepEqual(
      change(loaded()).updateChange("name", () => "x").changes,
      {},
    );
  });

  test("getters read changes before data", () => {
    const cs = change(loaded(), { name: "Bo" });
    assert.equal(cs.getField("name"), "Bo");
    assert.equal(cs.getField("email"), "a@b.c");
    assert.equal(cs.getChange("name"), "Bo");
    assert.equal(cs.getChange("email"), undefined);
    assert.deepEqual(cs.fetchField("name"), { from: "changes", value: "Bo" });
    assert.deepEqual(cs.fetchField("email"), { from: "data", value: "a@b.c" });
    assert.throws(() => cs.getField("nope" as never), /unknown field/);
  });

  test("changed checks to and from", () => {
    const cs = change(loaded(), { name: "Bo" });
    assert.ok(cs.changed("name"));
    assert.ok(cs.changed("name", { to: "Bo", from: "Ann" }));
    assert.ok(!cs.changed("name", { to: "Cy" }));
    assert.ok(!cs.changed("email"));
  });

  test("fieldMissing counts null and empty values", () => {
    const cs = change(User.new(), { name: "" });
    assert.ok(cs.fieldMissing("email"));
    assert.ok(cs.fieldMissing("name"));
    assert.ok(!cs.fieldMissing("role"));
  });
});

describe("applying", () => {
  test("applyChanges keeps the record's metadata", () => {
    const user = change(loaded(), { name: "Bo" }).applyChanges();
    assert.equal(user.name, "Bo");
    assert.equal(getMeta(user)?.state, "loaded");
    assert.ok(!inspect(user).includes("'h'"));
  });

  test("applyAction returns the data when valid, else the changeset with the action", () => {
    const ok = change(loaded(), { name: "Bo" }).applyAction("update");
    assert.ok(ok.ok && ok.value.name === "Bo");
    const bad = change(loaded()).addError("name", "bad").applyAction("insert");
    assert.ok(!bad.ok && bad.changeset.action === "insert");
    assert.throws(
      () =>
        change(loaded()).addError("name", "bad").applyActionOrThrow("insert"),
      (err: unknown) =>
        err instanceof InvalidChangesetError &&
        err.action === "insert" &&
        err.message.includes("name: bad"),
    );
  });
});

describe("errors", () => {
  test("addError prepends and invalidates", () => {
    const cs = change(loaded())
      .addError("name", "a")
      .addError("email", "b", { x: 1 });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["email", "b", { x: 1 }],
      ["name", "a", {}],
    ]);
  });

  test("traverseErrors groups and interpolates, newest first per field", () => {
    const cs = change(loaded())
      .addError("name", "first")
      .addError("name", "at least %{count}", { count: 3 })
      .addError("email", "%{missing} stays");
    assert.deepEqual(cs.traverseErrors(), {
      name: ["at least 3", "first"],
      email: ["%{missing} stays"],
    });
    assert.deepEqual(
      cs.traverseErrors((e) => e.message.length),
      { name: [17, 5], email: [16] },
    );
  });
});

describe("validateChange", () => {
  test("runs only on non-null changes", () => {
    let calls = 0;
    const validator = (field: string, value: unknown) => {
      calls++;
      return value === "bad" ? [[field, "is bad", { why: 1 }] as const] : [];
    };
    change(loaded()).validateChange("name", validator);
    change(loaded(), { name: null }).validateChange("name", validator);
    assert.equal(calls, 0);
    const cs = change(loaded(), { name: "bad" }).validateChange(
      "name",
      validator,
    );
    assert.deepEqual(errorsOf(cs), [["name", "is bad", { why: 1 }]]);
  });
});

describe("validateRequired", () => {
  test("adds errors in field order and drops the failed changes", () => {
    const cs = change(User.new(), { name: "" }).validateRequired([
      "email",
      "name",
      "role",
    ]);
    assert.deepEqual(errorsOf(cs), [
      ["email", "can't be blank", { validation: "required" }],
      ["name", "can't be blank", { validation: "required" }],
    ]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(cs.required, ["email", "name", "role"]);
  });

  test("skips fields that already have errors and takes a message", () => {
    const cs = cast(User.new(), { age: "x" }, ["age"]).validateRequired(
      ["age", "email"],
      { message: "required!" },
    );
    assert.deepEqual(
      cs.errors.map((e) => [e.field, e.message]),
      [
        ["email", "required!"],
        ["age", "is invalid"],
      ],
    );
  });

  test("passes for values in the data", () => {
    assert.ok(change(loaded()).validateRequired("email").valid);
  });
});

describe("validateFormat", () => {
  test("matches strings, global regexps included", () => {
    const re = /@/g;
    const cs = change(User.new(), { email: "a@b" });
    assert.ok(cs.validateFormat("email", re).valid);
    assert.ok(cs.validateFormat("email", re).valid);
    assert.deepEqual(
      errorsOf(change(User.new(), { email: "ab" }).validateFormat("email", re)),
      [["email", "has invalid format", { validation: "format" }]],
    );
  });

  test("throws for non-strings", () => {
    assert.throws(
      () => change(User.new(), { age: 1 }).validateFormat("age", /1/),
      TypeError,
    );
  });
});

describe("inclusion, exclusion and subset", () => {
  test("validateInclusion", () => {
    const cs = change(User.new(), { age: 5 }).validateInclusion("age", [1, 2]);
    assert.deepEqual(errorsOf(cs), [
      ["age", "is invalid", { validation: "inclusion", enum: [1, 2] }],
    ]);
    assert.ok(
      change(User.new(), { score: "1.0" }).validateInclusion("score", ["1"])
        .valid,
    );
  });

  test("validateExclusion", () => {
    const cs = change(User.new(), { name: "admin" }).validateExclusion("name", [
      "admin",
    ]);
    assert.deepEqual(errorsOf(cs), [
      ["name", "is reserved", { validation: "exclusion", enum: ["admin"] }],
    ]);
  });

  test("validateSubset", () => {
    const cs = change(User.new(), { tags: ["a", "c"] });
    assert.ok(cs.validateSubset("tags", ["a", "b", "c"]).valid);
    assert.deepEqual(errorsOf(cs.validateSubset("tags", ["a"])), [
      ["tags", "has an invalid entry", { validation: "subset", enum: ["a"] }],
    ]);
    assert.throws(
      () => cs.validateSubset("name", ["a"] as never),
      /array field/,
    );
  });
});

describe("validateLength", () => {
  const withName = (name: string) => change(User.new(), { name });

  test("counts code points by default", () => {
    assert.ok(withName("😀😀").validateLength("name", { is: 2 }).valid);
    assert.deepEqual(
      errorsOf(withName("ab").validateLength("name", { min: 3 })),
      [
        [
          "name",
          "should be at least %{count} character(s)",
          { count: 3, validation: "length", kind: "min", type: "string" },
        ],
      ],
    );
  });

  test("reports only the first failing check", () => {
    const cs = withName("abcd").validateLength("name", { is: 2, max: 3 });
    assert.equal(cs.errors.length, 1);
    assert.equal(cs.errors[0]?.meta.kind, "is");
  });

  test("counts graphemes or bytes when asked", () => {
    const family = "👨‍👩‍👧";
    assert.ok(
      withName(family).validateLength("name", { is: 1, count: "graphemes" })
        .valid,
    );
    const bytes = withName("é").validateLength("name", {
      max: 1,
      count: "bytes",
    });
    assert.deepEqual(
      errorsOf(bytes)[0]?.[1],
      "should be at most %{count} byte(s)",
    );
  });

  test("counts items in arrays", () => {
    const cs = change(User.new(), { tags: ["a"] }).validateLength("tags", {
      min: 2,
    });
    assert.equal(
      cs.errors[0]?.message,
      "should have at least %{count} item(s)",
    );
    assert.equal(cs.errors[0]?.meta.type, "list");
  });
});

describe("validateNumber", () => {
  test("checks bounds and reports the first failure", () => {
    const cs = change(User.new(), { age: 5 }).validateNumber("age", {
      greaterThan: 1,
      lessThan: 3,
      equalTo: 4,
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "age",
        "must be less than %{number}",
        { validation: "number", kind: "lessThan", number: 3 },
      ],
    ]);
    assert.ok(
      change(User.new(), { age: 5 }).validateNumber("age", { notEqualTo: 4 })
        .valid,
    );
  });

  test("compares decimals exactly", () => {
    const cs = change(User.new(), { score: "0.30000000000000000001" });
    assert.ok(cs.validateNumber("score", { greaterThan: "0.3" }).valid);
    assert.ok(!cs.validateNumber("score", { lessThanOrEqualTo: 0.3 }).valid);
  });

  test("throws on unknown options and non-numbers", () => {
    assert.throws(
      () =>
        change(User.new(), { age: 5 }).validateNumber("age", {
          less_than: 1,
        } as never),
      /unknown option less_than/,
    );
    assert.throws(
      () =>
        change(User.new(), { name: "x" }).validateNumber("name", {
          lessThan: 1,
        }),
      TypeError,
    );
  });
});

describe("validateConfirmation and validateAcceptance", () => {
  test("confirmation errors go on the confirmation field", () => {
    const params = { password: "secret1", password_confirmation: "secret2" };
    const cs = cast(User.new(), params, ["password"]).validateConfirmation(
      "password",
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "password_confirmation",
        "does not match confirmation",
        { validation: "confirmation" },
      ],
    ]);
    const missing = cast(User.new(), { password: "x" }, [
      "password",
    ]).validateConfirmation("password", {
      required: true,
    });
    assert.deepEqual(errorsOf(missing), [
      ["password_confirmation", "can't be blank", { validation: "required" }],
    ]);
    assert.ok(change(User.new()).validateConfirmation("password").valid);
  });

  test("acceptance casts the param to true", () => {
    const accept = (terms: unknown) =>
      cast(User.new(), { terms }, ["terms"]).validateAcceptance("terms");
    assert.ok(accept("true").valid);
    assert.deepEqual(errorsOf(accept("false")), [
      ["terms", "must be accepted", { validation: "acceptance" }],
    ]);
    assert.ok(!cast(User.new(), {}, []).validateAcceptance("terms").valid);
    assert.ok(change(User.new()).validateAcceptance("terms").valid);
  });
});

describe("validateWith", () => {
  const minLength = (n: number): StandardSchemaV1<string> => ({
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) =>
        typeof value === "string" && value.length >= n
          ? { value }
          : { issues: [{ message: `too short`, path: [{ key: "x" }, 0] }] },
    },
  });

  test("turns issues into errors", () => {
    const cs = change(User.new(), { name: "a" }).validateWith(
      "name",
      minLength(2),
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "name",
        "too short",
        { validation: "schema", vendor: "test", path: ["x", 0] },
      ],
    ]);
    assert.ok(
      change(User.new(), { name: "ab" }).validateWith("name", minLength(2))
        .valid,
    );
  });

  test("rejects asynchronous validators", () => {
    const asyncSchema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: async (value) => ({ value }),
      },
    };
    assert.throws(
      () => change(User.new(), { name: "a" }).validateWith("name", asyncSchema),
      /synchronous/,
    );
  });
});

describe("constraints", () => {
  test("use Ecto's default names", () => {
    const cs = change(User.new())
      .uniqueConstraint(["email", "name"])
      .foreignKeyConstraint("id")
      .exclusionConstraint("age")
      .checkConstraint("age", { name: "age_positive" });
    assert.deepEqual(
      cs.constraints.map((c) => [
        c.type,
        c.constraint,
        c.field,
        c.errorMessage,
        c.errorType,
      ]),
      [
        ["check", "age_positive", "age", "is invalid", "check"],
        [
          "exclusion",
          "users_age_exclusion",
          "age",
          "violates an exclusion constraint",
          "exclusion",
        ],
        ["foreignKey", "users_id_fkey", "id", "does not exist", "foreign"],
        [
          "unique",
          "users_email_name_index",
          "email",
          "has already been taken",
          "unique",
        ],
      ],
    );
  });

  test("take names, matches, error keys and messages", () => {
    const cs = change(User.new()).uniqueConstraint("email", {
      name: "email_idx",
      match: "suffix",
      errorKey: "name",
      message: "taken",
    });
    assert.deepEqual(cs.constraints[0], {
      type: "unique",
      constraint: "email_idx",
      match: "suffix",
      field: "name",
      errorMessage: "taken",
      errorType: "unique",
    });
  });

  test("reject RegExp names with non-exact matches, and need a source", () => {
    assert.throws(
      () =>
        change(User.new()).uniqueConstraint("email", {
          name: /x/,
          match: "prefix",
        }),
      /RegExp/,
    );
    assert.throws(
      () => change(User.new()).checkConstraint("age", {} as never),
      /name/,
    );
    assert.throws(
      () => schemaless({ a: types.string }).uniqueConstraint("a"),
      /source/,
    );
  });
});

describe("optimisticLock and prepareChanges", () => {
  // What Repo does before writing.
  const runPrepare = async (cs: AnyChangeset) => {
    let acc = cs;
    for (const fn of cs.prepare) acc = await fn(acc);
    return acc;
  };

  test("filters on the current version and increments it when prepared", async () => {
    const cs = change(loaded()).optimisticLock("lock_version");
    assert.deepEqual(cs.filters, { lock_version: 1 });
    assert.deepEqual(cs.changes, {});
    const prepared = await runPrepare(cs);
    assert.deepEqual(prepared.changes, { lock_version: 2 });
  });

  test("rolls over at the 32-bit limit and takes an incrementer", async () => {
    const at = (v: number) => change(loaded(), { lock_version: v });
    const run = async (cs: AnyChangeset) => (await runPrepare(cs)).changes;
    assert.deepEqual(
      await run(at(2_147_483_647).optimisticLock("lock_version")),
      {
        lock_version: 1,
      },
    );
    assert.deepEqual(
      await run(at(5).optimisticLock("lock_version", (v) => v + 10)),
      {
        lock_version: 15,
      },
    );
  });

  test("prepareChanges runs functions in order, awaiting async ones", async () => {
    const cs = change(loaded())
      .prepareChanges(async (c) => c.putChange("name", "one"))
      .prepareChanges((c) => c.putChange("name", `${c.changes.name}-two`));
    assert.deepEqual((await runPrepare(cs)).changes, {
      name: "one-two",
    });
  });
});

describe("schemaless", () => {
  test("casts and validates plain data", () => {
    const search = schemaless(
      { q: types.string, page: t.integer() },
      { page: 1 },
    );
    type _data = Expect<
      Equal<(typeof search)["data"], { q: string | null; page: number | null }>
    >;
    const cs = search
      .cast({ q: "", page: "3" }, ["q", "page"])
      .validateRequired("q");
    assert.deepEqual(cs.changes, { page: 3 });
    assert.deepEqual(cs.traverseErrors(), { q: ["can't be blank"] });
  });
});

describe("pipe", () => {
  // A step of one's own: any function from a changeset to a changeset.
  function requireContact<D extends { email: unknown; name: unknown }>(
    cs: Changeset<D>,
  ): Changeset<D> {
    if (!cs.fieldMissing("email") || !cs.fieldMissing("name")) return cs;
    return cs.addError("email", "or name is required");
  }
  // A step with options is a function that returns the step.
  const maxWords =
    <D extends object>(field: keyof D & string, max: number) =>
    (cs: Changeset<D>): Changeset<D> =>
      cs.validateChange(field, (name, value) =>
        String(value).split(/\s+/).length > max
          ? [[name, "should have at most %{count} word(s)", { count: max }]]
          : [],
      );

  test("runs a step of one's own in the chain", () => {
    const cs = cast(User.new(), { name: "" }, ["email", "name"])
      .validateLength("name", { max: 10 })
      .pipe(requireContact)
      .uniqueConstraint("email");
    type _cs = Expect<Equal<typeof cs, Changeset<New<typeof User>>>>;
    assert.deepEqual(cs.traverseErrors(), { email: ["or name is required"] });
    assert.equal(cs.constraints.length, 1);
    assert.ok(change(loaded()).pipe(requireContact).valid);
  });

  test("runs a step that takes options", () => {
    const cs = change(User.new(), { name: "one two three" }).pipe(
      maxWords("name", 2),
    );
    assert.deepEqual(cs.traverseErrors(), {
      name: ["should have at most 2 word(s)"],
    });
  });

  test("returns what the function returns", () => {
    const cs = change(loaded(), { name: "Bo" });
    assert.equal(
      cs.pipe((c) => c),
      cs,
    );
    const name = cs.pipe((c) => c.getField("name"));
    type _name = Expect<Equal<typeof name, string | null>>;
    assert.equal(name, "Bo");
  });
});

describe("typing", () => {
  test("methods are checked against the data", () => {
    type U = Infer<typeof User>;
    const cs = change(loaded())
      .validateRequired(["email"])
      .validateLength("name", { min: 1 });
    type _cs = Expect<Equal<typeof cs, Changeset<U>>>;
    const age = cs.getField("age");
    type _age = Expect<Equal<typeof age, U["age"]>>;
    const _unchecked = () => {
      // @ts-expect-error: not a field of User
      cs.validateRequired(["nope"]);
      // @ts-expect-error: not a field of User
      cs.getField("nope");
      // @ts-expect-error: not the type of the field
      cs.putChange("email", 1);
      // @ts-expect-error: not the type of the field
      cs.validateInclusion("age", ["1"]);
      // @ts-expect-error: a step for another record
      cs.pipe((other: Changeset<{ title: string }>) => other);
    };
    assert.ok(true);
  });
});

describe("inspect", () => {
  test("redacts changes to redacted fields", () => {
    const shown = inspect(change(loaded(), { password_hash: "secret" }));
    assert.ok(!shown.includes("secret"), shown);
    assert.ok(shown.includes("**redacted**"), shown);
  });
});
