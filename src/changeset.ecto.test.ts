// Ported from Ecto's test/ecto/changeset_test.exs (Ecto.ChangesetTest).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import {
  type AnyChangeset,
  Changeset,
  cast,
  change,
  InvalidChangesetError,
  schemaless,
} from "./changeset.ts";
import { getMeta, type New, schema, t } from "./schema.ts";
import * as types from "./type.ts";

const Email: types.Type<string, "string"> = {
  type: "string",
  cast: (v) => (typeof v === "string" ? types.ok(v) : types.error()),
  load: (v) => (typeof v === "string" ? types.ok(v) : types.error()),
  dump: (v) => (typeof v === "string" ? types.ok(v) : types.error()),
  equal: (a, b) => {
    const [userA = "", domainA] = a.split("@");
    const [userB = "", domainB] = b.split("@");
    return userA.split("+")[0] === userB.split("+")[0] && domainA === domainB;
  },
};

const StringArray: types.Type<string[], readonly ["array", "string"]> = {
  type: ["array", "string"],
  cast: (v) => types.ok(v as string[]),
  load: (v) => types.ok(v as string[]),
  dump: (v) => types.ok(v),
};

const Post = schema("posts", {
  id: t.id(),
  token: t.integer({ nullable: true }),
  title: t.string({ default: "" }),
  author_email: t.custom(Email, { nullable: true }),
  body: t.string({ nullable: true }),
  uuid: t.uuid({ nullable: true }),
  color: t.binary({ nullable: true }),
  decimal: t.decimal({ nullable: true }),
  upvotes: t.integer({ default: 0 }),
  topics: t.array(t.string, { nullable: true }),
  topics_defaults: t.array(t.string, { default: [] }),
  seo_metadata: t.map({ nullable: true }),
  virtual: t.string({ virtual: true, nullable: true }),
  unwritable: t.string({ nullable: true }),
  published_at: t.utcDatetime({ nullable: true }),
  source: t.map({ nullable: true }),
  permalink: t.string({ nullable: true }),
  category_id: t.integer({ nullable: true }),
});

type PostRecord = New<typeof Post>;

const Comment = schema("comments", {
  id: t.id(),
  post_id: t.integer({ nullable: true }),
});

const CustomError: types.Type<unknown, "any"> = {
  type: "any",
  cast: () =>
    types.error({
      message: "custom error message",
      meta: { reason: "foobar" },
    }),
  load: () => types.error(),
  dump: () => types.error(),
};

const CustomErrorWithType: types.Type<unknown, "any"> = {
  type: "any",
  cast: () =>
    types.error({
      message: "custom error message",
      meta: { reason: "foobar", type: "some_type" },
    }),
  load: () => types.error(),
  dump: () => types.error(),
};

const CustomErrorWithoutMessage: types.Type<unknown, "any"> = {
  type: "any",
  cast: () => types.error({ meta: { reason: "foobar" } }),
  load: () => types.error(),
  dump: () => types.error(),
};

const CustomErrorTest = schema("custom_error", {
  id: t.id(),
  custom_error: t.custom(CustomError, { nullable: true }),
  custom_error_without_message: t.custom(CustomErrorWithoutMessage, {
    nullable: true,
  }),
  custom_error_with_type: t.custom(CustomErrorWithType, { nullable: true }),
  array_custom_error: t.array(CustomError, { nullable: true }),
});

const RedactedSchema = schema("redacted_schema", {
  id: t.id(),
  password: t.string({ redact: true, nullable: true }),
  username: t.string({ nullable: true }),
  display_name: t.string({ redact: false, nullable: true }),
  virtual_pass: t.string({ redact: true, virtual: true, nullable: true }),
  unwritable_pass: t.string({ redact: true, nullable: true }),
});

const PERMITTED = [
  "id",
  "token",
  "title",
  "author_email",
  "body",
  "upvotes",
  "decimal",
  "color",
  "topics",
  "seo_metadata",
  "virtual",
  "unwritable",
] as const;

type Params = Record<string, unknown>;

function changeset(
  ...args: [params: Params] | [data: PostRecord, params: Params]
) {
  const [data, params] =
    args.length === 1 ? [Post.new(), args[0]] : [args[0], args[1]];
  return cast(data, params, PERMITTED);
}

function errorsOf(cs: AnyChangeset) {
  return cs.errors.map(({ field, message, meta }) => [field, message, meta]);
}

function validationsOf(cs: AnyChangeset) {
  return cs.validations.map(({ field, validation, options }) => [
    field,
    validation,
    options,
  ]);
}

function preparedChanges(cs: AnyChangeset) {
  return cs.prepare.reduce(
    (acc: AnyChangeset, fn) => fn(acc) as AnyChangeset,
    cs,
  ).changes;
}

const bytes = (...values: number[]) => new Uint8Array(values);

// ---------------------------------------------------------------------------
// cast/4
// ---------------------------------------------------------------------------

describe("cast/4", () => {
  test("cast/4: with valid string keys", () => {
    const params = { title: "hello", body: "world" };
    const struct = Post.new();

    const cs = cast(struct, params, ["title", "body"]);
    assert.deepEqual(cs.params, params);
    assert.deepEqual(cs.data, struct);
    assert.deepEqual(cs.changes, { title: "hello", body: "world" });
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(cs.validations, []);
    assert.deepEqual(cs.required, []);
    assert.equal(cs.valid, true);
  });

  test("cast/4: with empty values", () => {
    const params = { title: "", body: null };
    const struct = Post.new({ title: "foo", body: "bar" });

    const cs = cast(struct, params, ["title", "body"]);
    assert.deepEqual(cs.changes, { title: "", body: null });
  });

  test("cast/4: with nested empty values", () => {
    const params = { topics: ["", "bar", ""] };
    const struct = Post.new({ topics: ["foo"] });

    const cs = cast(struct, params, ["topics"]);
    assert.deepEqual(cs.changes, { topics: ["bar"] });
  });

  test("cast/4: with matching empty values", () => {
    const params = { title: "", body: null };
    const struct = Post.new({ title: "", body: null });

    const cs = cast(struct, params, ["title", "body"]);
    assert.deepEqual(cs.changes, {});
  });

  test("cast/4: with binary empty values: a control character is not trimmed", () => {
    // <<9>> is a control character which should not be trimmed for a binary field
    const cs = cast(Post.new(), { color: bytes(9) }, ["color"]);
    assert.deepEqual(cs.changes, { color: bytes(9) });
  });

  test("cast/4: with binary empty values: an empty binary is empty", () => {
    const cs = cast(Post.new(), { color: bytes() }, ["color"]);
    assert.deepEqual(cs.changes, {});
  });

  test("cast/4: with force_changes", () => {
    const params = { title: "", body: null };
    const struct = Post.new({ title: "", body: null });

    const cs = cast(struct, params, ["title", "body"], { force: true });
    assert.deepEqual(cs.changes, { title: "", body: null });
  });

  test("cast/4: with data and types", () => {
    const params = { title: "world", upvotes: "0" };
    const cs = schemaless(
      { title: types.string, upvotes: types.integer },
      { title: "hello" },
    ).cast(params, ["title", "upvotes"]);
    assert.deepEqual(cs.params, params);
    assert.deepEqual(cs.changes, { title: "world", upvotes: 0 });
    assert.deepEqual(cs.errors, []);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.applyChanges(), { title: "world", upvotes: 0 });
    assert.deepEqual(cs.data, { title: "hello" });
  });

  test("cast/4: with data struct and types", () => {
    class NoSchemaPost {
      title: string | null = null;
      upvotes: number | null = null;
      constructor(fields: Partial<NoSchemaPost> = {}) {
        Object.assign(this, fields);
      }
    }
    const data = new NoSchemaPost({ title: "hello" });
    const params = { title: "world", upvotes: "0" };
    const cs = schemaless(
      { title: types.string, upvotes: types.integer },
      data,
    ).cast(params, ["title", "upvotes"]);
    assert.deepEqual(cs.params, params);
    assert.deepEqual(cs.changes, { title: "world", upvotes: 0 });
    assert.deepEqual(cs.errors, []);
    assert.equal(cs.valid, true);
    assert.ok(cs.data instanceof NoSchemaPost);
    assert.deepEqual(cs.data, new NoSchemaPost({ title: "hello" }));
    assert.deepEqual(
      cs.applyChanges(),
      new NoSchemaPost({ title: "world", upvotes: 0 }),
    );
  });

  test("cast/4: with changeset", () => {
    const base = cast(Post.new({ title: "valid" }), {}, ["title"])
      .validateRequired("title")
      .validateLength("title", { min: 3 })
      .uniqueConstraint("title");

    // No changes
    let cs = cast(base, {}, []);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(cs.required, ["title"]);
    assert.equal(cs.validations.length, 1);
    assert.equal(cs.constraints.length, 1);

    // Value changes
    cs = cast(cs, { body: "new body" }, ["body"]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.changes, { body: "new body" });
    assert.deepEqual(cs.required, ["title"]);
    assert.equal(cs.validations.length, 1);
    assert.equal(cs.constraints.length, 1);

    // Nil changes
    cs = cast(cs, { body: null }, ["body"]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.changes, { body: null });
    assert.deepEqual(cs.required, ["title"]);
    assert.equal(cs.validations.length, 1);
    assert.equal(cs.constraints.length, 1);
  });

  test("cast/4: field is marked as invalid", () => {
    const cs = cast(Post.new(), { body: Symbol("world") }, ["body"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["body", "is invalid", { type: "string", validation: "cast" }],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: field has a custom invalid error message", () => {
    const cs = cast(CustomErrorTest.new(), { custom_error: "error" }, [
      "custom_error",
    ]);
    assert.deepEqual(errorsOf(cs), [
      [
        "custom_error",
        "custom error message",
        { type: "any", validation: "cast", reason: "foobar" },
      ],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: user-defined error message overrides default invalid error message", () => {
    const customErrors: Record<string, string> = { title: "must be a string" };
    const cs = cast(Post.new(), { title: 1, body: 2 }, ["title", "body"], {
      message: (field) => customErrors[field],
    });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["title", "must be a string", { type: "string", validation: "cast" }],
      ["body", "is invalid", { type: "string", validation: "cast" }],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: user-defined error message overrides custom invalid error message", () => {
    const cs = cast(
      CustomErrorTest.new(),
      { custom_error: "error" },
      ["custom_error"],
      { message: () => "user-defined error" },
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "custom_error",
        "user-defined error",
        { type: "any", validation: "cast", reason: "foobar" },
      ],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: ignores the :type parameter in custom errors", () => {
    const cs = cast(
      CustomErrorTest.new(),
      { custom_error_with_type: "error" },
      ["custom_error_with_type"],
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "custom_error_with_type",
        "custom error message",
        { type: "any", validation: "cast", reason: "foobar" },
      ],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: field has a custom invalid error message without message", () => {
    const cs = cast(
      CustomErrorTest.new(),
      { custom_error_without_message: "error" },
      ["custom_error_without_message"],
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "custom_error_without_message",
        "is invalid",
        { type: "any", validation: "cast", reason: "foobar" },
      ],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: field has a custom invalid error message on an array field", () => {
    const cs = cast(CustomErrorTest.new(), { array_custom_error: ["error"] }, [
      "array_custom_error",
    ]);
    assert.deepEqual(errorsOf(cs), [
      [
        "array_custom_error",
        "custom error message",
        {
          type: ["array", "any"],
          validation: "cast",
          reason: "foobar",
          source: [0],
        },
      ],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: fails on invalid field", () => {
    assert.throws(
      () => cast(Post.new(), {}, ["unknown" as never]),
      /unknown field unknown/,
    );
  });

  test("cast/4: fails on bad arguments: a string", () => {
    assert.throws(
      () => cast(Post.new(), "foo", ["unknown" as never]),
      (error: unknown) =>
        error instanceof types.CastError &&
        /expected params to be a/.test(error.message),
    );
  });

  test("cast/4: fails on bad arguments: a record", () => {
    assert.throws(
      () => cast(Post.new(), Post.new(), ["unknown" as never]),
      types.CastError,
    );
  });

  test("cast/4: required field (via validate_required/2) of wrong type is marked as invalid", () => {
    const cs = cast(Post.new(), { body: Symbol("world") }, [
      "body",
    ]).validateRequired(["body"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["body", "is invalid", { type: "string", validation: "cast" }],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast/4: does not validate types in data", () => {
    const struct = Post.new({ title: 100 as never, decimal: "string" });
    const cs = cast(struct, {}, ["title", "decimal"]);
    assert.deepEqual(cs.params, {});
    assert.deepEqual(cs.data, struct);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(cs.validations, []);
    assert.deepEqual(cs.required, []);
    assert.equal(cs.valid, true);
  });

  test("cast/4: semantic comparison", () => {
    let cs = cast(Post.new({ decimal: "1" }), { decimal: "1.0" }, ["decimal"]);
    assert.deepEqual(cs.changes, {});
    cs = cast(Post.new({ decimal: "1" }), { decimal: "1.1" }, ["decimal"]);
    assert.deepEqual(cs.changes, { decimal: "1.1" });
    cs = cast(Post.new({ decimal: null }), { decimal: null }, ["decimal"]);
    assert.deepEqual(cs.changes, {});

    const arrayTypes = { x: types.array(types.decimal) };
    let xs = schemaless(arrayTypes, { x: ["1"] }).cast({ x: ["1.0"] }, ["x"]);
    assert.deepEqual(xs.changes, {});
    xs = schemaless(arrayTypes, { x: ["1"] }).cast({ x: ["1.1"] }, ["x"]);
    assert.deepEqual(xs.changes, { x: ["1.1"] });
    xs = schemaless(arrayTypes, { x: [null] }).cast({ x: [null] }, ["x"]);
    assert.deepEqual(xs.changes, {});
  });
});

// ---------------------------------------------------------------------------
// change/2 and friends
// ---------------------------------------------------------------------------

describe("Changeset functions", () => {
  test("change/2 with a struct", () => {
    let cs = change(Post.new());
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.data, Post.new());
    assert.deepEqual(cs.changes, {});

    cs = change(Post.new({ body: "bar" }), { body: "bar" });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.data, Post.new({ body: "bar" }));
    assert.deepEqual(cs.changes, {});

    cs = change(Post.new({ body: "bar" }), { body: "bar", title: "foo" });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.data, Post.new({ body: "bar" }));
    assert.deepEqual(cs.changes, { title: "foo" });

    cs = change(Post.new(), { body: "bar" });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.data, Post.new());
    assert.deepEqual(cs.changes, { body: "bar" });
  });

  test("change/2 with data and types", () => {
    const datatypes = () =>
      schemaless({ title: types.string }, { title: "hello" });
    let cs = change(datatypes());
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.data, { title: "hello" });
    assert.deepEqual(cs.changes, {});

    cs = change(datatypes(), { title: "world" });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.data, { title: "hello" });
    assert.deepEqual(cs.changes, { title: "world" });
    assert.deepEqual(cs.applyChanges(), { title: "world" });

    cs = change(datatypes(), { title: "hello" });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.data, { title: "hello" });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(cs.applyChanges(), { title: "hello" });
  });

  test("change/2 with a changeset", () => {
    const base = cast(Post.new({ upvotes: 5 }), { title: "title" }, ["title"]);

    assert.deepEqual(change(base), base);

    let cs = change(base, { body: "body" });
    assert.deepEqual(cs.changes, { title: "title", body: "body" });

    cs = change(base, { title: "new title" });
    assert.deepEqual(cs.changes, { title: "new title" });

    cs = change(base, { body: null });
    assert.deepEqual(cs.changes, { title: "title" });

    cs = change(base, { upvotes: null as never });
    assert.deepEqual(cs.changes, { title: "title", upvotes: null });

    cs = change(base, { upvotes: 5 });
    assert.deepEqual(cs.changes, { title: "title" });

    cs = change(base, { upvotes: 10 });
    assert.deepEqual(cs.changes, { title: "title", upvotes: 10 });

    cs = change(base, { title: "new title", upvotes: 5 });
    assert.deepEqual(cs.changes, { title: "new title" });
  });

  test("change/2 semantic comparison", () => {
    const post = Post.new({ decimal: "1.0" });
    const cs = change(post, { decimal: "1" });
    assert.deepEqual(cs.changes, {});
  });

  test("change/2 with unknown field", () => {
    assert.throws(
      () => change(Post.new(), { unknown: "1" } as never),
      /unknown field unknown/,
    );
  });

  test("changed?/3 ", () => {
    const cs = change(Post.new(), {
      title: "title",
      upvotes: null as never,
      author_email: "johndoe@example.com",
    });

    assert.equal(cs.changed("title"), true);
    assert.equal(cs.changed("upvotes"), true);
    assert.equal(cs.changed("body"), false);

    // to
    assert.equal(cs.changed("title", { to: "title" }), true);
    assert.equal(cs.changed("upvotes", { to: null as never }), true);
    assert.equal(
      cs.changed("author_email", { to: "johndoe+1@example.com" }),
      true,
    );
    assert.equal(cs.changed("title", { to: "wrong" }), false);
    assert.equal(cs.changed("body", { to: null }), false);

    // from
    assert.equal(cs.changed("title", { from: "" }), true);
    assert.equal(cs.changed("upvotes", { from: 0 }), true);
    assert.equal(cs.changed("title", { from: "wrong" }), false);
    assert.equal(
      cs.changed("author_email", { to: "johndoee@example.com" }),
      false,
    );
    assert.equal(cs.changed("body", { from: null }), false);

    // to and from
    assert.equal(cs.changed("title", { from: "", to: "title" }), true);
    assert.equal(cs.changed("title", { from: "wrong", to: "title" }), false);
    assert.equal(cs.changed("title", { from: "", to: "wrong" }), false);

    // invalid field
    assert.throws(() => cs.changed("invalid_field" as never));
  });

  test("fetch_field/2", () => {
    const cs = changeset(Post.new({ body: "bar" }), { title: "foo" });
    assert.deepEqual(cs.fetchField("title"), { from: "changes", value: "foo" });
    assert.deepEqual(cs.fetchField("body"), { from: "data", value: "bar" });
  });

  // Deliberately unlike Ecto, which returns :error and nil: field names are
  // typed, so an unknown one is a mistake and throws.
  test("fetch_field/2: unknown field throws", () => {
    const cs = changeset(Post.new({ body: "bar" }), { title: "foo" });
    assert.throws(() => cs.fetchField("other" as never), /unknown field other/);
  });

  test("fetch_field!/2", () => {
    const cs = changeset(Post.new({ body: "bar" }), { title: "foo" });
    assert.equal(cs.getField("title"), "foo");
    assert.equal(cs.getField("body"), "bar");
    assert.throws(() => cs.getField("other" as never), /unknown field other/);
  });

  test("get_field/3", () => {
    const cs = changeset(Post.new({ body: "bar" }), { title: "foo" });
    assert.equal(cs.getField("title"), "foo");
    assert.equal(cs.getField("body"), "bar");
  });

  test("get_field/3: unknown field throws", () => {
    const cs = changeset(Post.new({ body: "bar" }), { title: "foo" });
    assert.throws(() => cs.getField("other" as never), /unknown field other/);
  });

  test("fetch_change/2", () => {
    const cs = changeset({ title: "foo", body: null, upvotes: null });
    assert.equal(cs.getChange("title"), "foo");
    assert.equal(cs.getChange("body"), undefined);
    assert.equal(cs.getChange("upvotes"), null);
  });

  test("get_change/3", () => {
    const cs = changeset({ title: "foo", body: null, upvotes: null });
    assert.equal(cs.getChange("title"), "foo");
    assert.equal(cs.getChange("body"), undefined);
    assert.equal(cs.getChange("upvotes"), null);
  });

  test("update_change/3", () => {
    let cs = changeset({ title: "foo" }).updateChange(
      "title",
      (title) => `${title}bar`,
    );
    assert.equal(cs.changes.title, "foobar");

    cs = changeset({ upvotes: null }).updateChange(
      "upvotes",
      (upvotes) => upvotes ?? 10,
    );
    assert.equal(cs.changes.upvotes, 10);

    cs = changeset({}).updateChange("title", (title) => title || "bar");
    assert.deepEqual(cs.changes, {});

    cs = changeset(Post.new({ title: "mytitle" }), {
      title: "MyTitle",
    }).updateChange("title", (title) => title.toLowerCase());
    assert.deepEqual(cs.changes, {});
  });

  test("put_change/3 and delete_change/2", () => {
    const base = change(Post.new({ upvotes: 5 }));

    let cs = base.putChange("title", "foo");
    assert.equal(cs.changes.title, "foo");

    cs = cs.deleteChange("title");
    assert.deepEqual(cs.changes, {});

    cs = base.putChange("title", "bar");
    assert.equal(cs.changes.title, "bar");

    cs = base.putChange("body", null);
    assert.deepEqual(cs.changes, {});

    cs = base.putChange("upvotes", 5);
    assert.deepEqual(cs.changes, {});

    cs = cs.putChange("upvotes", 10);
    assert.equal(cs.changes.upvotes, 10);

    cs = base.putChange("upvotes", null as never);
    assert.equal(cs.changes.upvotes, null);
  });

  test("force_change/3", () => {
    let cs = change(Post.new({ upvotes: 5 }));

    cs = cs.forceChange("title", "foo");
    assert.equal(cs.changes.title, "foo");

    cs = cs.forceChange("title", "bar");
    assert.equal(cs.changes.title, "bar");

    cs = cs.forceChange("upvotes", 5);
    assert.equal(cs.changes.upvotes, 5);
  });

  test("apply_changes/1", () => {
    const post = Post.new();
    assert.equal(post.title, "");

    const cs = changeset(post, { title: "foo" });
    const changedPost = cs.applyChanges();

    assert.equal(getMeta(changedPost)?.schema, getMeta(post)?.schema);
    assert.equal(changedPost.title, "foo");
  });

  describe("apply_action/2", () => {
    test("valid changeset", () => {
      const post = Post.new();
      assert.equal(post.title, "");

      const cs = changeset(post, { title: "foo" });
      assert.equal(cs.valid, true);
      const result = cs.applyAction("update");
      assert.ok(result.ok);
      assert.equal(getMeta(result.value)?.schema, getMeta(post)?.schema);
      assert.equal(result.value.title, "foo");
    });

    test("invalid changeset", () => {
      const cs = changeset(Post.new(), { title: "foo" }).validateLength(
        "title",
        { min: 10 },
      );
      assert.equal(cs.valid, false);
      const withAction = new Changeset({ ...cs, action: "update" });
      const result = cs.applyAction("update");
      assert.ok(!result.ok);
      assert.deepEqual(result.changeset, withAction);
    });

    test("invalid action", () => {
      assert.throws(
        () => changeset(Post.new(), {}).applyAction(1 as never),
        /expected action to be/,
      );
    });
  });

  describe("apply_action!/2", () => {
    test("valid changeset", () => {
      const cs = changeset(Post.new(), { title: "foo" });
      const post = cs.applyActionOrThrow("update");
      assert.equal(post.title, "foo");
    });

    test("invalid changeset", () => {
      const cs = changeset(Post.new(), { title: "foo" }).validateLength(
        "title",
        { min: 10 },
      );
      assert.throws(
        () => cs.applyActionOrThrow("update"),
        InvalidChangesetError,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Validations
// ---------------------------------------------------------------------------

describe("validations", () => {
  test("add_error/3", () => {
    let cs = changeset({}).addError("foo" as never, "bar");
    assert.deepEqual(errorsOf(cs), [["foo", "bar", {}]]);

    cs = changeset({}).addError("foo" as never, "bar", {
      additional: "information",
    });
    assert.deepEqual(errorsOf(cs), [
      ["foo", "bar", { additional: "information" }],
    ]);
  });

  test("validate_change/3", () => {
    // When valid
    let cs = changeset({ title: "hello" }).validateChange(
      "title",
      (field, value) => {
        assert.equal(field, "title");
        assert.equal(value, "hello");
        return [];
      },
    );
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);

    // When invalid with binary
    cs = changeset({ title: "hello" }).validateChange("title", () => [
      ["title", "oops"],
    ]);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [["title", "oops", {}]]);

    // When invalid with tuple
    cs = changeset({ title: "hello" }).validateChange("title", () => [
      ["title", "oops", { type: "bar" }],
    ]);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [["title", "oops", { type: "bar" }]]);

    // When missing
    cs = changeset({}).validateChange("title", () => [["title", "oops"]]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);

    // When nil
    cs = changeset({ title: null }).validateChange("title", () => [
      ["title", "oops"],
    ]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);

    // When virtual
    cs = changeset({ virtual: "hello" }).validateChange(
      "virtual",
      (field, value) => {
        assert.equal(field, "virtual");
        assert.equal(value, "hello");
        return [];
      },
    );
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);

    // When writable is set to non-default value
    cs = changeset({ unwritable: "hello" }).validateChange(
      "unwritable",
      (field, value) => {
        assert.equal(field, "unwritable");
        assert.equal(value, "hello");
        return [];
      },
    );
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);

    // When unknown field
    assert.throws(
      () =>
        changeset({ title: "hello" }).validateChange("bad" as never, () => []),
      /unknown field bad/,
    );
  });

  test("validate_required/3", () => {
    // When valid
    let cs = changeset({ title: "hello", body: "something" }).validateRequired(
      "title",
    );
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);

    // When missing
    cs = changeset({}).validateRequired("title");
    assert.equal(cs.valid, false);
    assert.deepEqual(cs.required, ["title"]);
    assert.deepEqual(errorsOf(cs), [
      ["title", "can't be blank", { validation: "required" }],
    ]);

    // When nil
    cs = changeset({ title: null, body: "\n" }).validateRequired(
      ["title", "body"],
      { message: "is blank" },
    );
    assert.equal(cs.valid, false);
    assert.deepEqual(cs.required, ["title", "body"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["title", "is blank", { validation: "required" }],
      ["body", "is blank", { validation: "required" }],
    ]);

    // When unknown field
    assert.throws(
      () =>
        changeset({ title: "hello", body: "something" }).validateRequired(
          "bad" as never,
        ),
      /unknown field bad/,
    );

    // When field is list and is not an empty value
    cs = cast(Post.new({ topics: ["foo"] }), { topics: [] }, [
      "topics",
    ]).validateRequired(["topics"]);
    assert.deepEqual(cs.emptyValues, [""]);
    assert.deepEqual(cs.errors, []);
  });

  test("validate_required/3: message with translation keys", () => {
    const cs = changeset({ title: null, body: "\n" }).validateRequired(
      ["title", "body"],
      { message: ["%{name} is blank", { name: "x" }] as never },
    );
    assert.deepEqual(errorsOf(cs), [
      ["title", "%{name} is blank", { validation: "required", name: "x" }],
      ["body", "%{name} is blank", { validation: "required", name: "x" }],
    ]);
  });

  test("validate_required/3: lists as empty values", () => {
    // When field is list and is an empty value
    let cs = cast(Post.new({ topics: ["foo"] }), { topics: [] }, ["topics"], {
      emptyValues: [[], ""],
    }).validateRequired(["topics"]);
    assert.deepEqual(cs.emptyValues, [[], ""]);
    assert.deepEqual(errorsOf(cs), [
      ["topics", "can't be blank", { validation: "required" }],
    ]);

    // When field is list and is an empty value after filtering
    cs = cast(Post.new({ topics: ["foo"] }), { topics: ["", ""] }, ["topics"], {
      emptyValues: [[], ""],
    }).validateRequired(["topics"]);
    assert.deepEqual(cs.emptyValues, [[], ""]);
    assert.deepEqual(errorsOf(cs), [
      ["topics", "can't be blank", { validation: "required" }],
    ]);

    // When field is list with empty list default and is an empty value
    cs = cast(Post.new(), { topics_defaults: [] }, ["topics_defaults"], {
      emptyValues: [[], ""],
    })
      .validateRequired(["topics_defaults"])
      .validateLength("topics_defaults", { min: 1 });
    assert.deepEqual(cs.emptyValues, [[], ""]);
    assert.deepEqual(errorsOf(cs), [
      ["topics_defaults", "can't be blank", { validation: "required" }],
    ]);
  });

  test("field_missing?/2", () => {
    // When valid
    let cs = cast(Post.new(), { color: new TextEncoder().encode("Red") }, [
      "color",
    ]);
    let missing = (["title", "body", "color"] as const).filter((field) =>
      cs.fieldMissing(field),
    );
    assert.deepEqual(missing, ["title", "body"]);

    cs = cast(Post.new({ body: "Body" }), { title: "Title" }, ["title"]);
    missing = (["title", "body", "color"] as const).filter((field) =>
      cs.fieldMissing(field),
    );
    assert.deepEqual(missing, ["color"]);

    // When unknown field
    assert.throws(
      () =>
        changeset({ title: "hello", body: "something" }).fieldMissing(
          "bad" as never,
        ),
      /unknown field bad/,
    );
  });

  test("validate_format/4", () => {
    let cs = changeset({ title: "foo@bar" }).validateFormat("title", /@/);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [["title", "format", /@/]]);

    cs = changeset({ title: "foobar" }).validateFormat("title", /@/);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["title", "has invalid format", { validation: "format" }],
    ]);
    assert.deepEqual(validationsOf(cs), [["title", "format", /@/]]);

    cs = changeset({ title: "foobar" }).validateFormat("title", /@/, {
      message: "yada",
    });
    assert.deepEqual(errorsOf(cs), [
      ["title", "yada", { validation: "format" }],
    ]);

    assert.throws(
      () =>
        changeset({ upvotes: 123 }).validateFormat("upvotes", /[0-9]+/, {
          message: "yada",
        }),
      /expects changes to be strings/,
    );
  });

  test("validate_format/4: message with translation keys", () => {
    const cs = changeset({ title: "foobar" }).validateFormat("title", /@/, {
      message: ["%{name} yada", { name: "x" }] as never,
    });
    assert.deepEqual(errorsOf(cs), [
      ["title", "%{name} yada", { validation: "format", name: "x" }],
    ]);
  });

  test("validate_inclusion/3", () => {
    let cs = changeset({ title: "hello" }).validateInclusion("title", [
      "hello",
    ]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [["title", "inclusion", ["hello"]]]);

    cs = changeset({ title: "hello" }).validateInclusion("title", ["world"]);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["title", "is invalid", { validation: "inclusion", enum: ["world"] }],
    ]);
    assert.deepEqual(validationsOf(cs), [["title", "inclusion", ["world"]]]);

    cs = changeset({ title: "hello" }).validateInclusion("title", ["world"], {
      message: "yada",
    });
    assert.deepEqual(errorsOf(cs), [
      ["title", "yada", { validation: "inclusion", enum: ["world"] }],
    ]);
  });

  test("validate_inclusion/3: message with translation keys", () => {
    const cs = changeset({ title: "hello" }).validateInclusion(
      "title",
      ["world"],
      { message: ["%{name} yada", { name: "x" }] as never },
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "%{name} yada",
        { validation: "inclusion", enum: ["world"], name: "x" },
      ],
    ]);
  });

  test("validate_inclusion/3 with decimal does semantic comparison", () => {
    const cs = schemaless({ value: types.decimal })
      .cast({ value: 0 }, ["value"])
      .validateInclusion("value", ["0.0", "0.2"]);
    assert.equal(cs.valid, true);
  });

  test("validate_inclusion/3 with custom type and custom equal function", () => {
    const cs = changeset({
      author_email: "carl+1@example.com",
    }).validateInclusion("author_email", ["carl@example.com"]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["author_email", "inclusion", ["carl@example.com"]],
    ]);
  });

  test("validate_subset/3", () => {
    let cs = changeset({ topics: ["cat", "dog"] }).validateSubset("topics", [
      "cat",
      "dog",
    ]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [["topics", "subset", ["cat", "dog"]]]);

    cs = changeset({ topics: ["cat", "laptop"] }).validateSubset("topics", [
      "cat",
      "dog",
    ]);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "topics",
        "has an invalid entry",
        { validation: "subset", enum: ["cat", "dog"] },
      ],
    ]);
    assert.deepEqual(validationsOf(cs), [["topics", "subset", ["cat", "dog"]]]);

    cs = changeset({ topics: ["laptop"] }).validateSubset(
      "topics",
      ["cat", "dog"],
      { message: "yada" },
    );
    assert.deepEqual(errorsOf(cs), [
      ["topics", "yada", { validation: "subset", enum: ["cat", "dog"] }],
    ]);
  });

  test("validate_subset/3: message with translation keys", () => {
    const cs = changeset({ topics: ["laptop"] }).validateSubset(
      "topics",
      ["cat", "dog"],
      { message: ["%{name} yada", { name: "x" }] as never },
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "topics",
        "%{name} yada",
        { validation: "subset", enum: ["cat", "dog"], name: "x" },
      ],
    ]);
  });

  test("validate_subset/3 with decimal does semantic comparison", () => {
    const cs = schemaless({ value: types.array(types.decimal) })
      .cast({ value: [0, 0.2] }, ["value"])
      .validateSubset("value", ["0.0", "0.2"]);
    assert.equal(cs.valid, true);
  });

  test("validate_subset/3 with custom type uses underlying type", () => {
    const cs = schemaless({ value: StringArray })
      .cast({ value: ["a", "b"] }, ["value"])
      .validateSubset("value", ["a", "b"]);
    assert.equal(cs.valid, true);
  });

  test("validate_exclusion/3", () => {
    let cs = changeset({ title: "world" }).validateExclusion("title", [
      "hello",
    ]);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [["title", "exclusion", ["hello"]]]);

    cs = changeset({ title: "world" }).validateExclusion("title", ["world"]);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["title", "is reserved", { validation: "exclusion", enum: ["world"] }],
    ]);
    assert.deepEqual(validationsOf(cs), [["title", "exclusion", ["world"]]]);

    cs = changeset({ title: "world" }).validateExclusion("title", ["world"], {
      message: "yada",
    });
    assert.deepEqual(errorsOf(cs), [
      ["title", "yada", { validation: "exclusion", enum: ["world"] }],
    ]);
  });

  test("validate_exclusion/3: message with translation keys", () => {
    const cs = changeset({ title: "world" }).validateExclusion(
      "title",
      ["world"],
      { message: ["%{name} yada", { name: "x" }] as never },
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "%{name} yada",
        { validation: "exclusion", enum: ["world"], name: "x" },
      ],
    ]);
  });

  test("validate_exclusion/3 with decimal does semantic comparison", () => {
    const decimals = ["0.0", "0.2"];
    const cs = schemaless({ value: types.decimal })
      .cast({ value: 0 }, ["value"])
      .validateExclusion("value", decimals);
    assert.deepEqual(errorsOf(cs), [
      ["value", "is reserved", { validation: "exclusion", enum: decimals }],
    ]);
  });

  test("validate_length/3 with string", () => {
    let cs = changeset({ title: "world" }).validateLength("title", {
      min: 3,
      max: 7,
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["title", "length", { min: 3, max: 7 }],
    ]);

    cs = changeset({ title: "world" }).validateLength("title", {
      min: 5,
      max: 5,
    });
    assert.equal(cs.valid, true);

    cs = changeset({ title: "world" }).validateLength("title", { is: 5 });
    assert.equal(cs.valid, true);

    cs = changeset({ title: "world" }).validateLength("title", { min: 6 });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "should be at least %{count} character(s)",
        { count: 6, validation: "length", kind: "min", type: "string" },
      ],
    ]);

    cs = changeset({ title: "world" }).validateLength("title", { max: 4 });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "should be at most %{count} character(s)",
        { count: 4, validation: "length", kind: "max", type: "string" },
      ],
    ]);

    cs = changeset({ title: "world" }).validateLength("title", { is: 10 });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "should be %{count} character(s)",
        { count: 10, validation: "length", kind: "is", type: "string" },
      ],
    ]);

    cs = changeset({ title: "world" }).validateLength("title", {
      is: 10,
      message: "yada",
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "yada",
        { count: 10, validation: "length", kind: "is", type: "string" },
      ],
    ]);

    cs = changeset({ title: "é" }).validateLength("title", {
      max: 1,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "should be at most %{count} character(s)",
        { count: 1, validation: "length", kind: "max", type: "string" },
      ],
    ]);

    cs = changeset({ title: "é" }).validateLength("title", {
      max: 1,
      count: "graphemes",
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
  });

  test("validate_length/3 with string: message with translation keys", () => {
    const cs = changeset({ title: "world" }).validateLength("title", {
      is: 10,
      message: ["%{name} yada", { name: "x" }] as never,
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "title",
        "%{name} yada",
        {
          count: 10,
          validation: "length",
          kind: "is",
          type: "string",
          name: "x",
        },
      ],
    ]);
  });

  test("validate_length/3 with binary", () => {
    const four = "\u0000\u0001\u0002\u0003";
    const five = "\u0000\u0001\u0002\u0003\u0004";
    let cs = changeset({ body: four }).validateLength("body", {
      count: "bytes",
      min: 3,
      max: 7,
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["body", "length", { count: "bytes", min: 3, max: 7 }],
    ]);

    cs = changeset({ body: five }).validateLength("body", {
      count: "bytes",
      min: 5,
      max: 5,
    });
    assert.equal(cs.valid, true);

    cs = changeset({ body: five }).validateLength("body", {
      count: "bytes",
      is: 5,
    });
    assert.equal(cs.valid, true);

    cs = changeset({ body: five }).validateLength("body", {
      count: "bytes",
      min: 6,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "body",
        "should be at least %{count} byte(s)",
        { count: 6, validation: "length", kind: "min", type: "binary" },
      ],
    ]);

    cs = changeset({ body: five }).validateLength("body", {
      count: "bytes",
      max: 4,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "body",
        "should be at most %{count} byte(s)",
        { count: 4, validation: "length", kind: "max", type: "binary" },
      ],
    ]);

    cs = changeset({ body: five }).validateLength("body", {
      count: "bytes",
      is: 10,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "body",
        "should be %{count} byte(s)",
        { count: 10, validation: "length", kind: "is", type: "binary" },
      ],
    ]);

    cs = changeset({ body: five }).validateLength("body", {
      count: "bytes",
      is: 10,
      message: "yada",
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "body",
        "yada",
        { count: 10, validation: "length", kind: "is", type: "binary" },
      ],
    ]);
  });

  test("validate_length/3 with binary: message with translation keys", () => {
    const cs = changeset({
      body: "\u0000\u0001\u0002\u0003\u0004",
    }).validateLength("body", {
      count: "bytes",
      is: 10,
      message: ["%{name} yada", { name: "x" }] as never,
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "body",
        "%{name} yada",
        {
          count: 10,
          validation: "length",
          kind: "is",
          type: "binary",
          name: "x",
        },
      ],
    ]);
  });

  test("validate_length/3 with list", () => {
    let cs = changeset({
      topics: ["Politics", "Security", "Economy", "Elections"],
    }).validateLength("topics", { min: 3, max: 7 });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["topics", "length", { min: 3, max: 7 }],
    ]);

    cs = changeset({ topics: ["Politics", "Security"] }).validateLength(
      "topics",
      { min: 2, max: 2 },
    );
    assert.equal(cs.valid, true);

    cs = changeset({
      topics: ["Politics", "Security", "Economy"],
    }).validateLength("topics", { is: 3 });
    assert.equal(cs.valid, true);

    cs = changeset({ topics: ["Politics", "Security"] }).validateLength(
      "topics",
      { min: 6, foo: true } as never,
    );
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "topics",
        "should have at least %{count} item(s)",
        { count: 6, validation: "length", kind: "min", type: "list" },
      ],
    ]);

    cs = changeset({
      topics: ["Politics", "Security", "Economy"],
    }).validateLength("topics", { max: 2 });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "topics",
        "should have at most %{count} item(s)",
        { count: 2, validation: "length", kind: "max", type: "list" },
      ],
    ]);

    cs = changeset({ topics: ["Politics", "Security"] }).validateLength(
      "topics",
      { is: 10 },
    );
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "topics",
        "should have %{count} item(s)",
        { count: 10, validation: "length", kind: "is", type: "list" },
      ],
    ]);

    cs = changeset({ topics: ["Politics", "Security"] }).validateLength(
      "topics",
      { is: 10, message: "yada" },
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "topics",
        "yada",
        { count: 10, validation: "length", kind: "is", type: "list" },
      ],
    ]);
  });

  test("validate_length/3 with list: message with translation keys", () => {
    const cs = changeset({ topics: ["Politics", "Security"] }).validateLength(
      "topics",
      { is: 10, message: ["%{name} yada", { name: "x" }] as never },
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "topics",
        "%{name} yada",
        {
          count: 10,
          validation: "length",
          kind: "is",
          type: "list",
          name: "x",
        },
      ],
    ]);
  });

  test("validate_length/3 with map", () => {
    const meta = (slug: string, extra: Params = {}) => ({
      seo_metadata: { keywords: ["foo", "bar"], slug, ...extra },
    });

    let cs = changeset(meta("my-post-1")).validateLength("seo_metadata", {
      min: 2,
      max: 3,
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["seo_metadata", "length", { min: 2, max: 3 }],
    ]);

    cs = changeset(meta("my-post-2")).validateLength("seo_metadata", {
      min: 2,
      max: 2,
    });
    assert.equal(cs.valid, true);

    cs = changeset(meta("my-post-3")).validateLength("seo_metadata", {
      is: 2,
    });
    assert.equal(cs.valid, true);

    cs = changeset(meta("my-post-4")).validateLength("seo_metadata", {
      min: 3,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "seo_metadata",
        "should have at least %{count} item(s)",
        { count: 3, validation: "length", kind: "min", type: "map" },
      ],
    ]);

    cs = changeset(meta("my-post-5", { is_indexed: false })).validateLength(
      "seo_metadata",
      { max: 2 },
    );
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "seo_metadata",
        "should have at most %{count} item(s)",
        { count: 2, validation: "length", kind: "max", type: "map" },
      ],
    ]);

    cs = changeset(meta("my-post-6", { is_indexed: false })).validateLength(
      "seo_metadata",
      { is: 10 },
    );
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "seo_metadata",
        "should have %{count} item(s)",
        { count: 10, validation: "length", kind: "is", type: "map" },
      ],
    ]);

    cs = changeset(meta("my-post-7", { is_indexed: false })).validateLength(
      "seo_metadata",
      { is: 10, message: "yada" },
    );
    assert.deepEqual(errorsOf(cs), [
      [
        "seo_metadata",
        "yada",
        { count: 10, validation: "length", kind: "is", type: "map" },
      ],
    ]);
  });

  test("validate_length/3 with map: message with translation keys", () => {
    const cs = changeset({ seo_metadata: {} }).validateLength("seo_metadata", {
      is: 10,
      message: ["%{name} yada", { name: "x" }] as never,
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "seo_metadata",
        "%{name} yada",
        {
          count: 10,
          validation: "length",
          kind: "is",
          type: "map",
          name: "x",
        },
      ],
    ]);
  });

  test("validate_number/3", () => {
    let cs = changeset({ upvotes: 3 }).validateNumber("upvotes", {
      greaterThan: 0,
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["upvotes", "number", { greaterThan: 0 }],
    ]);

    // Single error
    cs = changeset({ upvotes: -1 }).validateNumber("upvotes", {
      greaterThan: 0,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "upvotes",
        "must be greater than %{number}",
        { validation: "number", kind: "greaterThan", number: 0 },
      ],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["upvotes", "number", { greaterThan: 0 }],
    ]);

    // Non equality error
    cs = changeset({ upvotes: 1 }).validateNumber("upvotes", {
      notEqualTo: 1,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "upvotes",
        "must be not equal to %{number}",
        { validation: "number", kind: "notEqualTo", number: 1 },
      ],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["upvotes", "number", { notEqualTo: 1 }],
    ]);

    // Multiple validations
    cs = changeset({ upvotes: 3 }).validateNumber("upvotes", {
      greaterThan: 0,
      lessThan: 100,
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["upvotes", "number", { greaterThan: 0, lessThan: 100 }],
    ]);

    // Multiple validations with multiple errors
    cs = changeset({ upvotes: 3 }).validateNumber("upvotes", {
      greaterThan: 100,
      lessThan: 0,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "upvotes",
        "must be greater than %{number}",
        { validation: "number", kind: "greaterThan", number: 100 },
      ],
    ]);

    // Multiple validations with custom message errors
    cs = changeset({ upvotes: 3 }).validateNumber("upvotes", {
      greaterThan: 100,
      lessThan: 0,
      message: "yada",
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "upvotes",
        "yada",
        { validation: "number", kind: "greaterThan", number: 100 },
      ],
    ]);
  });

  test("validate_number/3: message with translation keys", () => {
    const cs = changeset({ upvotes: 3 }).validateNumber("upvotes", {
      lessThan: 0,
      message: ["%{name} yada", { name: "x" }] as never,
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "upvotes",
        "%{name} yada",
        { validation: "number", kind: "lessThan", number: 0, name: "x" },
      ],
    ]);
  });

  test("validate_number/3 with decimal", () => {
    const check = (value: string, options: Params) =>
      changeset({ decimal: value }).validateNumber("decimal", options).valid;

    assert.equal(check("1", { greaterThan: "-3" }), true);
    assert.equal(check("-3", { lessThan: "1" }), true);
    assert.equal(check("-1", { equalTo: "-1" }), true);
    assert.equal(check("0", { notEqualTo: "-1" }), true);
    assert.equal(check("-3", { lessThanOrEqualTo: "-1" }), true);
    assert.equal(check("-3", { lessThanOrEqualTo: "-3" }), true);
    assert.equal(check("-1", { greaterThanOrEqualTo: "-1.5" }), true);
    assert.equal(check("1.5", { greaterThanOrEqualTo: "1.5" }), true);
    assert.equal(check("4.9", { greaterThanOrEqualTo: 4.9 }), true);
    assert.equal(check("5", { lessThan: 4 }), false);
  });

  test("validate_number/3 with bad options", () => {
    assert.throws(
      () =>
        changeset({ upvotes: 1 }).validateNumber("upvotes", {
          min: "1.5",
        } as never),
      /unknown option min given to validateNumber/,
    );
  });

  test("validate_number/3 with bad value", () => {
    assert.throws(
      () =>
        changeset({ virtual: "Oops" }).validateNumber("virtual", {
          greaterThan: 0,
        }),
      /expected field virtual to be a (number or )?decimal/,
    );
  });

  test("validate_number/3 with bad target", () => {
    // Number value
    assert.throws(
      () =>
        changeset({ upvotes: 11 }).validateNumber("upvotes", {
          greaterThan: [0, 10] as never,
        }),
      /expected option greaterThan to be a/,
    );

    // Decimal value
    assert.throws(
      () =>
        changeset({ decimal: "11" }).validateNumber("decimal", {
          greaterThan: [0, 10] as never,
        }),
      /expected option greaterThan to be a/,
    );
  });

  test("validate_confirmation/3", () => {
    let cs = changeset({
      title: "title",
      title_confirmation: "title",
    }).validateConfirmation("title");
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [["title", "confirmation", {}]]);

    cs = changeset({ title: "title" }).validateConfirmation("title");
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [["title", "confirmation", {}]]);

    cs = changeset({ title: "title" }).validateConfirmation("title", {
      required: false,
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["title", "confirmation", { required: false }],
    ]);

    cs = changeset({ title: "title" }).validateConfirmation("title", {
      required: true,
    });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["title_confirmation", "can't be blank", { validation: "required" }],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["title", "confirmation", { required: true }],
    ]);

    cs = changeset({
      title: "title",
      title_confirmation: null,
    }).validateConfirmation("title");
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "title_confirmation",
        "does not match confirmation",
        { validation: "confirmation" },
      ],
    ]);
    assert.deepEqual(validationsOf(cs), [["title", "confirmation", {}]]);

    cs = changeset({
      title: "title",
      title_confirmation: "not title",
    }).validateConfirmation("title");
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "title_confirmation",
        "does not match confirmation",
        { validation: "confirmation" },
      ],
    ]);
    assert.deepEqual(validationsOf(cs), [["title", "confirmation", {}]]);

    cs = changeset({
      title: "title",
      title_confirmation: "not title",
    }).validateConfirmation("title", { message: "doesn't match field below" });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "title_confirmation",
        "doesn't match field below",
        { validation: "confirmation" },
      ],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["title", "confirmation", { message: "doesn't match field below" }],
    ]);

    // Skip when no parameter
    cs = changeset({ title: "title" }).validateConfirmation("title", {
      message: "password doesn't match",
    });
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["title", "confirmation", { message: "password doesn't match" }],
    ]);

    // With casting
    cs = changeset({
      upvotes: "1",
      upvotes_confirmation: "1",
    }).validateConfirmation("upvotes");
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [["upvotes", "confirmation", {}]]);

    // With blank change
    cs = changeset({
      password: "",
      password_confirmation: "password",
    }).validateConfirmation("password" as never);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "password_confirmation",
        "does not match confirmation",
        { validation: "confirmation" },
      ],
    ]);

    // With missing change
    cs = changeset({ password_confirmation: "password" }).validateConfirmation(
      "password" as never,
    );
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      [
        "password_confirmation",
        "does not match confirmation",
        { validation: "confirmation" },
      ],
    ]);

    // With custom message
    cs = changeset({ password_confirmation: "password" }).validateConfirmation(
      "password" as never,
      { message: "yada" },
    );
    assert.deepEqual(errorsOf(cs), [
      ["password_confirmation", "yada", { validation: "confirmation" }],
    ]);
  });

  test("validate_confirmation/3: message with translation keys", () => {
    const cs = changeset({
      password_confirmation: "password",
    }).validateConfirmation("password" as never, {
      message: ["%{name} yada", { name: "x" }] as never,
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "password_confirmation",
        "%{name} yada",
        { validation: "confirmation", name: "x" },
      ],
    ]);
  });

  test("validate_acceptance/3", () => {
    const field = "terms_of_service" as never;

    // accepted
    let cs = changeset({ terms_of_service: "true" }).validateAcceptance(field);
    assert.equal(cs.valid, true);
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(validationsOf(cs), [
      ["terms_of_service", "acceptance", {}],
    ]);

    // not accepted
    cs = changeset({ terms_of_service: "false" }).validateAcceptance(field);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["terms_of_service", "must be accepted", { validation: "acceptance" }],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["terms_of_service", "acceptance", {}],
    ]);

    cs = changeset({ terms_of_service: "other" }).validateAcceptance(field);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["terms_of_service", "must be accepted", { validation: "acceptance" }],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["terms_of_service", "acceptance", {}],
    ]);

    // empty params
    cs = changeset({}).validateAcceptance(field);
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["terms_of_service", "must be accepted", { validation: "acceptance" }],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["terms_of_service", "acceptance", {}],
    ]);

    // custom message
    cs = changeset({}).validateAcceptance(field, { message: "must be abided" });
    assert.equal(cs.valid, false);
    assert.deepEqual(errorsOf(cs), [
      ["terms_of_service", "must be abided", { validation: "acceptance" }],
    ]);
    assert.deepEqual(validationsOf(cs), [
      ["terms_of_service", "acceptance", { message: "must be abided" }],
    ]);
  });

  test("validate_acceptance/3: message with translation keys", () => {
    const cs = changeset({}).validateAcceptance("terms_of_service" as never, {
      message: ["%{name} yada", { name: "x" }] as never,
    });
    assert.deepEqual(errorsOf(cs), [
      [
        "terms_of_service",
        "%{name} yada",
        { validation: "acceptance", name: "x" },
      ],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

describe("optimistic_lock", () => {
  test("optimistic_lock/3 with changeset with default incrementer", () => {
    let cs = changeset({}).optimisticLock("upvotes");
    assert.deepEqual(cs.filters, { upvotes: 0 });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(preparedChanges(cs), { upvotes: 1 });

    cs = changeset(Post.new({ upvotes: 2 }), { upvotes: 1 }).optimisticLock(
      "upvotes",
    );
    assert.deepEqual(cs.filters, { upvotes: 1 });
    assert.deepEqual(cs.changes, { upvotes: 1 });
    assert.deepEqual(preparedChanges(cs), { upvotes: 2 });

    // Assert default increment will rollover to 1 when the current one is equal or greater than 2_147_483_647
    cs = changeset(Post.new({ upvotes: 2_147_483_647 }), {}).optimisticLock(
      "upvotes",
    );
    assert.deepEqual(cs.filters, { upvotes: 2_147_483_647 });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(preparedChanges(cs), { upvotes: 1 });

    cs = changeset(Post.new({ upvotes: 3_147_483_647 }), {}).optimisticLock(
      "upvotes",
    );
    assert.deepEqual(cs.filters, { upvotes: 3_147_483_647 });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(preparedChanges(cs), { upvotes: 1 });

    cs = changeset(Post.new({ upvotes: 2_147_483_647 }), {
      upvotes: 2_147_483_648,
    }).optimisticLock("upvotes");
    assert.deepEqual(cs.filters, { upvotes: 2_147_483_648 });
    assert.deepEqual(cs.changes, { upvotes: 2_147_483_648 });
    assert.deepEqual(preparedChanges(cs), { upvotes: 1 });
  });

  test("optimistic_lock/3 with struct", () => {
    const cs = change(Post.new()).optimisticLock("upvotes");
    assert.deepEqual(cs.filters, { upvotes: 0 });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(preparedChanges(cs), { upvotes: 1 });
  });

  test("optimistic_lock/3 with custom incrementer", () => {
    const cs = change(Post.new()).optimisticLock("upvotes", (n) => n - 1);
    assert.deepEqual(cs.filters, { upvotes: 0 });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(preparedChanges(cs), { upvotes: -1 });
  });
});

// ---------------------------------------------------------------------------
// Constraints
// ---------------------------------------------------------------------------

describe("constraints", () => {
  const message = "cannot be more than 15 characters";

  test("check_constraint/3", () => {
    const expected = (
      match: string,
      errorMessage: string,
      constraint: string | RegExp = "title_must_be_short",
    ) => [
      {
        type: "check",
        field: "title",
        constraint,
        match,
        errorMessage,
        errorType: "check",
      },
    ];

    let cs = change(Post.new()).checkConstraint("title", {
      name: "title_must_be_short",
    });
    assert.deepEqual(cs.constraints, expected("exact", "is invalid"));

    cs = change(Post.new()).checkConstraint("title", {
      name: "title_must_be_short",
      message,
    });
    assert.deepEqual(cs.constraints, expected("exact", message));

    cs = change(Post.new()).checkConstraint("title", {
      name: "title_must_be_short",
      match: "exact",
      message,
    });
    assert.deepEqual(cs.constraints, expected("exact", message));

    cs = change(Post.new()).checkConstraint("title", {
      name: "title_must_be_short",
      match: "suffix",
      message,
    });
    assert.deepEqual(cs.constraints, expected("suffix", message));

    cs = change(Post.new()).checkConstraint("title", {
      name: "title_must_be_short",
      match: "prefix",
      message,
    });
    assert.deepEqual(cs.constraints, expected("prefix", message));

    cs = change(Post.new()).checkConstraint("title", {
      name: /title_must_be_short\d+/,
      message,
    });
    assert.deepEqual(
      cs.constraints,
      expected("exact", message, /title_must_be_short\d+/),
    );
  });

  test("check_constraint/3: invalid match type", () => {
    assert.throws(
      () =>
        change(Post.new()).checkConstraint("title", {
          name: "title_must_be_short",
          match: "invalid" as never,
          message: "match is invalid",
        }),
      /invalid match type: invalid/,
    );
  });

  test("unique_constraint/3", () => {
    const expected = (
      match: string,
      errorMessage: string,
      constraint: string | RegExp = "whatever",
    ) => [
      {
        type: "unique",
        field: "title",
        constraint,
        match,
        errorMessage,
        errorType: "unique",
      },
    ];

    let cs = change(Post.new()).uniqueConstraint("title");
    assert.deepEqual(
      cs.constraints,
      expected("exact", "has already been taken", "posts_title_index"),
    );

    cs = change(Post.new()).uniqueConstraint("title", {
      name: "whatever",
      match: "exact",
      message: "is taken",
    });
    assert.deepEqual(cs.constraints, expected("exact", "is taken"));

    cs = change(Post.new()).uniqueConstraint("title", {
      name: "whatever",
      match: "suffix",
      message: "is taken",
    });
    assert.deepEqual(cs.constraints, expected("suffix", "is taken"));

    cs = change(Post.new()).uniqueConstraint("title", {
      name: "whatever",
      match: "prefix",
      message: "is taken",
    });
    assert.deepEqual(cs.constraints, expected("prefix", "is taken"));

    cs = change(Post.new()).uniqueConstraint("title", {
      name: /whatever\d+/,
      message: "is taken",
    });
    assert.deepEqual(
      cs.constraints,
      expected("exact", "is taken", /whatever\d+/),
    );
  });

  test("unique_constraint/3: invalid match type", () => {
    assert.throws(
      () =>
        change(Post.new()).uniqueConstraint("title", {
          name: "whatever",
          match: "invalid" as never,
          message: "match is invalid",
        }),
      /invalid match type: invalid/,
    );
  });

  test("unique_constraint/3 with multiple fields", () => {
    let cs = change(Post.new()).uniqueConstraint(["permalink", "color"]);
    assert.deepEqual(cs.constraints, [
      {
        type: "unique",
        field: "permalink",
        constraint: "posts_permalink_color_index",
        match: "exact",
        errorMessage: "has already been taken",
        errorType: "unique",
      },
    ]);

    cs = change(Post.new()).uniqueConstraint(["permalink", "color"], {
      errorKey: "color",
    });
    assert.deepEqual(cs.constraints, [
      {
        type: "unique",
        field: "color",
        constraint: "posts_permalink_color_index",
        match: "exact",
        errorMessage: "has already been taken",
        errorType: "unique",
      },
    ]);
  });

  test("foreign_key_constraint/3", () => {
    const expected = (
      field: string,
      match: string,
      errorMessage: string,
      constraint: string | RegExp = "whatever",
    ) => [
      {
        type: "foreignKey",
        field,
        constraint,
        match,
        errorMessage,
        errorType: "foreign",
      },
    ];
    const post = "post" as never;

    let cs = change(Comment.new()).foreignKeyConstraint("post_id");
    assert.deepEqual(
      cs.constraints,
      expected("post_id", "exact", "does not exist", "comments_post_id_fkey"),
    );

    cs = change(Comment.new()).foreignKeyConstraint("post_id", {
      name: "whatever",
      message: "is not available",
    });
    assert.deepEqual(
      cs.constraints,
      expected("post_id", "exact", "is not available"),
    );

    cs = change(Comment.new()).foreignKeyConstraint(post, {
      name: "whatever",
      match: "exact",
      message: "is not available",
    });
    assert.deepEqual(
      cs.constraints,
      expected("post", "exact", "is not available"),
    );

    cs = change(Comment.new()).foreignKeyConstraint(post, {
      name: "whatever",
      match: "suffix",
      message: "is not available",
    });
    assert.deepEqual(
      cs.constraints,
      expected("post", "suffix", "is not available"),
    );

    cs = change(Comment.new()).foreignKeyConstraint(post, {
      name: "whatever",
      match: "prefix",
      message: "is not available",
    });
    assert.deepEqual(
      cs.constraints,
      expected("post", "prefix", "is not available"),
    );

    cs = change(Comment.new()).foreignKeyConstraint(post, {
      name: /whatever\d+/,
      message: "is not available",
    });
    assert.deepEqual(
      cs.constraints,
      expected("post", "exact", "is not available", /whatever\d+/),
    );
  });

  test("foreign_key_constraint/3: invalid match type", () => {
    assert.throws(
      () =>
        change(Comment.new()).foreignKeyConstraint("post" as never, {
          name: "whatever",
          match: "invalid" as never,
          message: "match is invalid",
        }),
      /invalid match type: invalid/,
    );
  });

  test("exclusion_constraint/3", () => {
    const expected = (
      match: string,
      errorMessage: string,
      constraint: string | RegExp = "whatever",
    ) => [
      {
        type: "exclusion",
        field: "title",
        constraint,
        match,
        errorMessage,
        errorType: "exclusion",
      },
    ];

    let cs = change(Post.new()).exclusionConstraint("title");
    assert.deepEqual(
      cs.constraints,
      expected(
        "exact",
        "violates an exclusion constraint",
        "posts_title_exclusion",
      ),
    );

    cs = change(Post.new()).exclusionConstraint("title", {
      name: "whatever",
      message: "is invalid",
    });
    assert.deepEqual(cs.constraints, expected("exact", "is invalid"));

    cs = change(Post.new()).exclusionConstraint("title", {
      name: "whatever",
      match: "exact",
      message: "is invalid",
    });
    assert.deepEqual(cs.constraints, expected("exact", "is invalid"));

    cs = change(Post.new()).exclusionConstraint("title", {
      name: "whatever",
      match: "suffix",
      message: "is invalid",
    });
    assert.deepEqual(cs.constraints, expected("suffix", "is invalid"));

    cs = change(Post.new()).exclusionConstraint("title", {
      name: "whatever",
      match: "prefix",
      message: "is invalid",
    });
    assert.deepEqual(cs.constraints, expected("prefix", "is invalid"));

    cs = change(Post.new()).exclusionConstraint("title", {
      name: /whatever\d+/,
      message: "is invalid",
    });
    assert.deepEqual(
      cs.constraints,
      expected("exact", "is invalid", /whatever\d+/),
    );
  });

  test("exclusion_constraint/3: invalid match type", () => {
    assert.throws(
      () =>
        change(Post.new()).exclusionConstraint("title", {
          name: "whatever",
          match: "invalid" as never,
          message: "match is invalid",
        }),
      /invalid match type: invalid/,
    );
  });
});

// ---------------------------------------------------------------------------
// traverse_errors
// ---------------------------------------------------------------------------

describe("traverse_errors", () => {
  test("traverses changeset errors", () => {
    const cs = changeset({ title: "title", body: "hi", upvotes: "bad" })
      .validateLength("body", { min: 3 })
      .validateFormat("body", /888/)
      .addError("title", "is taken", { name: "your title" });

    const errors = cs.traverseErrors(({ message, meta }) => {
      if (message === "is invalid" && meta.validation === "cast")
        return `expected to be ${String(meta.type)}`;
      if (message === "is taken")
        return `${String(meta.name)} is taken`.toUpperCase();
      return message.replace("%{count}", String(meta.count)).toUpperCase();
    });

    assert.deepEqual(errors, {
      body: ["HAS INVALID FORMAT", "SHOULD BE AT LEAST 3 CHARACTER(S)"],
      title: ["YOUR TITLE IS TAKEN"],
      upvotes: ["expected to be integer"],
    });
  });

  test("traverses changeset errors with field", () => {
    const cs = changeset({ title: "title", body: "hi", upvotes: "bad" })
      .validateLength("body", { min: 3 })
      .validateFormat("body", /888/)
      .validateInclusion("body", ["hola", "bonjour", "hallo"])
      .addError("title", "is taken", { name: "your title" });

    const errors = cs.traverseErrors(({ field, meta }, changeset) => {
      const validationOf = (name: string) =>
        changeset.validations.find(
          (v) => v.field === field && v.validation === name,
        )?.options;
      if (meta.validation === "cast")
        return `expected ${field} to be ${String(meta.type)}`;
      if (meta.name === "your title")
        return `value in ${field} is taken`.toUpperCase();
      if (meta.validation === "length" && meta.kind === "min")
        return `should be at least ${String(meta.count)} character(s) in field ${field}`.toUpperCase();
      if (meta.validation === "format")
        return `field ${field} should match format ${String(validationOf("format"))}`;
      if (meta.validation === "inclusion")
        return `${field} value should be in ${(validationOf("inclusion") as string[]).join(", ")}`;
      throw new Error("unexpected error");
    });

    assert.deepEqual(errors, {
      body: [
        "body value should be in hola, bonjour, hallo",
        "field body should match format /888/",
        "SHOULD BE AT LEAST 3 CHARACTER(S) IN FIELD BODY",
      ],
      title: ["VALUE IN TITLE IS TAKEN"],
      upvotes: ["expected upvotes to be integer"],
    });
  });
});

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------

describe("inspect", () => {
  test("reveals relevant data", () => {
    const shown = inspect(changeset({ title: "title", body: "hi" }));
    assert.match(shown, /action: null/);
    assert.match(shown, /changes: \{ title: 'title', body: 'hi' \}/);
    assert.match(shown, /errors: \[\]/);
    assert.match(shown, /valid: true/);

    const data = schemaless(
      { title: types.string, upvotes: types.integer },
      { title: "hello" },
    );
    const shownSchemaless = inspect(
      data.cast({ title: "world", upvotes: "0" }, ["title", "upvotes"]),
    );
    assert.match(shownSchemaless, /action: null/);
    assert.match(shownSchemaless, /changes: \{ title: 'world', upvotes: 0 \}/);
    assert.match(shownSchemaless, /errors: \[\]/);
    assert.match(shownSchemaless, /valid: true/);
  });

  test("redacts fields marked redact: true", () => {
    const cs = cast(RedactedSchema.new(), { password: "hunter2" }, [
      "password",
    ]);
    assert.doesNotMatch(inspect(cs), /hunter2/);
    assert.match(inspect(cs), /\*\*redacted\*\*/);
  });

  test("redacts virtual fields marked redact: true", () => {
    const cs = cast(RedactedSchema.new(), { virtual_pass: "hunter2" }, [
      "virtual_pass",
    ]);
    assert.doesNotMatch(inspect(cs), /hunter2/);
    assert.match(inspect(cs), /\*\*redacted\*\*/);
  });

  test("redacts unwritable fields marked redact: true", () => {
    const cs = cast(RedactedSchema.new(), { unwritable_pass: "hunter2" }, [
      "unwritable_pass",
    ]);
    assert.doesNotMatch(inspect(cs), /hunter2/);
    assert.match(inspect(cs), /\*\*redacted\*\*/);
  });

  test("doesn't redact fields without redacted (defaults to false)", () => {
    const cs = cast(RedactedSchema.new(), { username: "hunter2" }, [
      "username",
    ]);
    assert.match(inspect(cs), /hunter2/);
    assert.doesNotMatch(inspect(cs), /\*\*redacted\*\*/);
  });

  test("doesn't redact fields marked redact: false", () => {
    const cs = cast(RedactedSchema.new(), { display_name: "hunter2" }, [
      "display_name",
    ]);
    assert.match(inspect(cs), /hunter2/);
    assert.doesNotMatch(inspect(cs), /\*\*redacted\*\*/);
  });
});

describe("Ecto.InvalidChangesetError", () => {
  test("redacts fields marked redact: true in changes and params", () => {
    const cs = cast(
      RedactedSchema.new(),
      { username: "hunter", password: "hunter2" },
      ["username", "password"],
    ).validateLength("username", { min: 10 });

    let message = "";
    assert.throws(
      () => cs.applyActionOrThrow("insert"),
      (error: unknown) => {
        assert.ok(error instanceof InvalidChangesetError);
        message = error.message;
        return true;
      },
    );

    assert.match(
      message,
      /could not perform insert because changeset is invalid/,
    );
    // changes and params: password redacted, username shown
    const shown = message.match(
      /password: ['"]\*\*redacted\*\*['"], username: ['"]hunter['"]/g,
    );
    assert.equal(shown?.length, 2);
    assert.doesNotMatch(message, /hunter2/);
  });

  test("keeps changes and params for schemaless changesets", () => {
    const cs = schemaless({ title: types.string })
      .cast({ title: "hello" }, ["title"])
      .validateLength("title", { min: 10 });

    let message = "";
    assert.throws(
      () => cs.applyActionOrThrow("insert"),
      (error: unknown) => {
        assert.ok(error instanceof InvalidChangesetError);
        message = error.message;
        return true;
      },
    );

    // changes and params
    const shown = message.match(/title: ['"]hello['"]/g);
    assert.equal(shown?.length, 2);
  });
});
