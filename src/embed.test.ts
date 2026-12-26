// Ported from Ecto's test/ecto/changeset/embedded_test.exs
// (Ecto.Changeset.EmbeddedTest), and the embed tests of
// test/ecto/changeset/embedded_no_pk_test.exs.
//
// Left out: inline embeds (`embeds_one :x, X do … end`), which ekto does not
// have, `traverse_validations`, which it does not have either, and the tests
// of Ecto's internal Relation functions, which are ported through `putEmbed`
// and `applyChanges`. Ecto's Post is a table schema; embeds here take only
// embedded schemas, so Post is one, with a UUID primary key.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import {
  type AnyChangeset,
  type CastEmbedOptions,
  Changeset,
  cast,
  change,
  InvalidChangesetError,
  schemaless,
  type TraversedErrors,
} from "./changeset.ts";
import {
  embeddedSchema,
  getMeta,
  type Inserted,
  type meta,
  type New,
  putMeta,
  schema,
  t,
} from "./schema.ts";
import * as types from "./type.ts";
import type { Equal, Expect } from "./type-test.test-helper.ts";

type Params = Record<string, unknown>;

const ProfileSchema = embeddedSchema({ name: t.string({ nullable: true }) });
type ProfileRecord = New<typeof Profile>;

class Profile extends ProfileSchema {
  static changeset(profile: ProfileRecord, params: Params) {
    return cast(profile, params, ["name", "id"])
      .validateRequired("name")
      .validateLength("name", { min: 3 });
  }

  static optionalChangeset(profile: ProfileRecord, params: Params) {
    return cast(profile, params, ["name"]);
  }

  static setAction(profile: ProfileRecord, params: Params) {
    return withAction(
      Profile.changeset(profile, params),
      (params.action as AnyChangeset["action"]) ?? "update",
    );
  }

  static changesetWithPosition(
    profile: ProfileRecord,
    params: Params,
    _position: number,
  ) {
    return Profile.changeset(profile, params);
  }
}

const PostSchema = embeddedSchema({
  title: t.string({ nullable: true }),
  position: t.integer({ nullable: true }),
});
type PostRecord = New<typeof Post>;

class Post extends PostSchema {
  static changeset(post: PostRecord, params: Params) {
    return cast(post, params, ["title"])
      .validateRequired("title")
      .validateLength("title", { min: 3 });
  }

  static changesetWithPosition(
    post: PostRecord,
    params: Params,
    position: number,
  ) {
    return Post.changeset(post, params).putChange("position", position);
  }

  static optionalChangeset(post: PostRecord, params: Params) {
    return cast(post, params, ["title"]);
  }

  static setAction(post: PostRecord, params: Params) {
    return withAction(
      Post.changeset(post, params),
      (params.action as AnyChangeset["action"]) ?? "update",
    );
  }
}

const NestedSchema = embeddedSchema({
  profile: t.embedsOne(Profile),
});
type NestedRecord = New<typeof Nested>;

class Nested extends NestedSchema {
  static changeset(nested: NestedRecord, params: Params) {
    return cast(nested, params, []).castEmbed("profile");
  }
}

const Author = schema("authors", {
  id: t.id(),
  name: t.string({ nullable: true }),
  profile: t.embedsOne(Profile, { onReplace: "delete" }),
  raise_profile: t.embedsOne(Profile, { onReplace: "raise" }),
  invalid_profile: t.embedsOne(Profile, {
    onReplace: "markAsInvalid",
  }),
  update_profile: t.embedsOne(Profile, { onReplace: "update" }),
  nested: t.embedsOne(Nested),
  posts: t.embedsMany(Post, { onReplace: "delete" }),
  raise_posts: t.embedsMany(Post, { onReplace: "raise" }),
  invalid_posts: t.embedsMany(Post, { onReplace: "markAsInvalid" }),
});
type AuthorRecord = New<typeof Author>;
type AuthorEmbed =
  | "profile"
  | "raise_profile"
  | "invalid_profile"
  | "update_profile"
  | "nested"
  | "posts"
  | "raise_posts"
  | "invalid_posts";

const ID1 = "8c3b4c8e-0a54-4c3f-9d8e-1f2a3b4c5d01";
const ID2 = "8c3b4c8e-0a54-4c3f-9d8e-1f2a3b4c5d02";
const ID3 = "8c3b4c8e-0a54-4c3f-9d8e-1f2a3b4c5d03";

function withAction<D extends object>(
  changeset: Changeset<D>,
  action: AnyChangeset["action"],
): Changeset<D> {
  return new Changeset({ ...changeset, action });
}

function castAuthor(
  author: AuthorRecord,
  params: Params,
  field: AuthorEmbed,
  options: CastEmbedOptions = {},
) {
  return cast(author, params, []).castEmbed(field, options as never);
}

function errorsOf(cs: AnyChangeset) {
  return cs.errors.map(({ field, message, meta }) => [field, message, meta]);
}

/** The changeset of a `t.embedsOne` change. */
function one(cs: AnyChangeset, field: string): AnyChangeset {
  const value = (cs.changes as Record<string, unknown>)[field];
  assert.ok(value instanceof Changeset, `${field} has no changeset`);
  return value as AnyChangeset;
}

/** The changesets of a `t.embedsMany` change. */
function many(cs: AnyChangeset, field: string): AnyChangeset[] {
  const value = (cs.changes as Record<string, unknown>)[field];
  assert.ok(Array.isArray(value), `${field} has no changesets`);
  return value as AnyChangeset[];
}

const newAuthor = (fields: Partial<AuthorRecord> = {}) => Author.new(fields);
const profile = (fields: Partial<ProfileRecord> = {}) => Profile.new(fields);
const post = (fields: Partial<PostRecord> = {}) => Post.new(fields);

const INVALID_ONE = { validation: "embed", type: "map" };
const INVALID_MANY = { validation: "embed", type: ["array", "map"] };

// ---------------------------------------------------------------------------
// Cast embeds one
// ---------------------------------------------------------------------------

describe("castEmbed: embedsOne", () => {
  test("cast embeds_one with valid params", () => {
    const cs = castAuthor(
      newAuthor(),
      { profile: { name: "michal" } },
      "profile",
    );
    const p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "michal" });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "insert");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_one with invalid params", () => {
    let cs = castAuthor(newAuthor(), { profile: {} }, "profile");
    assert.deepEqual(one(cs, "profile").changes, {});
    assert.deepEqual(errorsOf(one(cs, "profile")), [
      ["name", "can't be blank", { validation: "required" }],
    ]);
    assert.equal(one(cs, "profile").action, "insert");
    assert.equal(one(cs, "profile").valid, false);
    assert.equal(cs.valid, false);

    // string
    cs = castAuthor(newAuthor(), { profile: "value" }, "profile", {
      required: true,
    });
    assert.deepEqual(errorsOf(cs), [["profile", "is invalid", INVALID_ONE]]);
    assert.equal(cs.valid, false);

    // list
    cs = castAuthor(newAuthor(), { profile: [{ name: "michal" }] }, "profile");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [["profile", "is invalid", INVALID_ONE]]);
  });

  test("cast embeds_one with existing struct updating", () => {
    const cs = castAuthor(
      newAuthor({ profile: profile({ name: "michal", id: ID1 }) }),
      { profile: { name: "new", id: ID1 } },
      "profile",
    );
    const p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "new" });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "update");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_one with existing struct replacing", () => {
    const author = newAuthor({ profile: profile({ name: "michal", id: ID1 }) });
    let cs = castAuthor(author, { profile: { name: "new" } }, "profile");
    let p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "new" });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "insert");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);

    cs = castAuthor(author, { profile: { name: "new", id: ID2 } }, "profile");
    p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "new", id: ID2 });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "insert");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);

    assert.throws(
      () =>
        castAuthor(author, { profile: { name: "new", id: ID2 } }, "profile", {
          with: Profile.setAction,
        }),
      /cannot update related/,
    );
  });

  test("cast embeds_one without changes skips", () => {
    const cs = castAuthor(
      newAuthor({ profile: profile({ name: "michal", id: ID1 }) }),
      { profile: { id: ID1 } },
      "profile",
    );
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(cs.errors, []);
  });

  test("cast embeds_one discards changesets marked as ignore", () => {
    const cs = castAuthor(
      newAuthor(),
      { profile: { name: "michal", id: ID1, action: "ignore" } },
      "profile",
      { with: Profile.setAction },
    );
    assert.deepEqual(cs.changes, {});
  });

  test("cast embeds_one when required", () => {
    let cs = castAuthor(newAuthor({ profile: null }), {}, "profile", {
      required: true,
    });
    assert.deepEqual(cs.required, ["profile"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["profile", "can't be blank", { validation: "required" }],
    ]);

    cs = castAuthor(newAuthor({ profile: null }), {}, "profile", {
      required: true,
      requiredMessage: "a custom message",
    });
    assert.deepEqual(cs.required, ["profile"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["profile", "a custom message", { validation: "required" }],
    ]);

    cs = castAuthor(newAuthor({ profile: profile() }), {}, "profile", {
      required: true,
    });
    assert.deepEqual(cs.required, ["profile"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(cs.errors, []);

    cs = castAuthor(
      newAuthor({ profile: null }),
      { profile: null },
      "profile",
      {
        required: true,
      },
    );
    assert.deepEqual(cs.required, ["profile"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["profile", "can't be blank", { validation: "required" }],
    ]);

    cs = castAuthor(
      newAuthor({ profile: profile() }),
      { profile: null },
      "profile",
      {
        required: true,
      },
    );
    assert.deepEqual(cs.required, ["profile"]);
    assert.deepEqual(cs.changes, { profile: null });
    assert.deepEqual(errorsOf(cs), [
      ["profile", "can't be blank", { validation: "required" }],
    ]);
  });

  test("cast embeds_one with optional", () => {
    const cs = castAuthor(
      newAuthor({ profile: profile({ id: ID1 }) }),
      { profile: null },
      "profile",
    );
    assert.equal(cs.changes.profile, null);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_one with forceUpdateOnChange", () => {
    let cs = castAuthor(
      newAuthor({ profile: profile({ id: ID1 }) }),
      { profile: null },
      "profile",
      { forceUpdateOnChange: true },
    );
    assert.equal(cs.repoOptions.force, true);

    // ekto's default is Ecto's: true.
    cs = castAuthor(
      newAuthor({ profile: profile({ id: ID1 }) }),
      { profile: null },
      "profile",
    );
    assert.equal(cs.repoOptions.force, true);

    cs = castAuthor(
      newAuthor({ profile: profile({ id: ID1 }) }),
      { profile: null },
      "profile",
      { forceUpdateOnChange: false },
    );
    assert.deepEqual(cs.repoOptions, {});

    cs = castAuthor(
      newAuthor({ profile: null }),
      { profile: null },
      "profile",
      {
        forceUpdateOnChange: true,
      },
    );
    assert.deepEqual(cs.repoOptions, {});
  });

  test("cast embeds_one with custom changeset", () => {
    const cs = castAuthor(
      newAuthor(),
      { profile: { name: "michal" } },
      "profile",
      {
        with: Profile.optionalChangeset,
      },
    );
    const p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "michal" });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "insert");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_one uses the schema's static changeset by default", () => {
    // Ecto's "cast embeds_one stores the default changeset function".
    const cs = castAuthor(newAuthor(), { profile: {} }, "profile");
    assert.deepEqual(errorsOf(one(cs, "profile")), [
      ["name", "can't be blank", { validation: "required" }],
    ]);

    const Plain = embeddedSchema({ name: t.string({ nullable: true }) });
    const Owner = schema("owners", { id: t.id(), plain: t.embedsOne(Plain) });
    assert.throws(
      () => cast(Owner.new(), { plain: {} }, []).castEmbed("plain"),
      /embedded schema EmbeddedSchema has no static changeset\(record, params\)/,
    );
  });

  test("cast embeds_one keeps appropriate action from changeset", () => {
    const cs = castAuthor(
      newAuthor({ profile: profile({ id: ID1 }) }),
      { profile: { name: "michal", id: ID1 } },
      "profile",
      { with: Profile.setAction },
    );
    assert.equal(one(cs, "profile").action, "update");

    assert.throws(
      () =>
        castAuthor(
          newAuthor({ profile: profile({ id: ID1 }) }),
          { profile: { name: "michal", id: ID2 } },
          "profile",
          { with: Profile.setAction },
        ),
      /cannot update related/,
    );
  });

  test("cast embeds_one with empty parameters", () => {
    let cs = castAuthor(newAuthor({ profile: null }), {}, "profile");
    assert.deepEqual(cs.changes, {});

    cs = castAuthor(newAuthor({ profile: profile() }), {}, "profile");
    assert.deepEqual(cs.changes, {});
  });

  test("cast embeds_one with onReplace: raise", () => {
    const author = newAuthor({ raise_profile: profile({ id: ID1 }) });

    const cs = castAuthor(
      author,
      { raise_profile: { name: "jose", id: ID1 } },
      "raise_profile",
    );
    assert.equal(one(cs, "raise_profile").action, "update");

    assert.throws(
      () => castAuthor(author, { raise_profile: null }, "raise_profile"),
      /you are attempting to change embed raise_profile/,
    );
    assert.throws(
      () =>
        castAuthor(
          author,
          { raise_profile: { name: "new", id: ID2 } },
          "raise_profile",
        ),
      /you are attempting to change embed raise_profile/,
    );
  });

  test("cast embeds_one with onReplace: markAsInvalid", () => {
    const author = newAuthor({ invalid_profile: profile({ id: ID1 }) });

    let cs = castAuthor(author, { invalid_profile: null }, "invalid_profile");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "is invalid", INVALID_ONE],
    ]);
    assert.equal(cs.valid, false);

    cs = castAuthor(
      author,
      { invalid_profile: { id: ID2 } },
      "invalid_profile",
    );
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "is invalid", INVALID_ONE],
    ]);
    assert.equal(cs.valid, false);

    cs = castAuthor(author, { invalid_profile: null }, "invalid_profile", {
      invalidMessage: "a custom message",
    });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "a custom message", INVALID_ONE],
    ]);
    assert.equal(cs.valid, false);
  });

  test("cast embeds_one with onReplace: update", () => {
    const author = putMeta(
      newAuthor({
        name: "Enio",
        update_profile: profile({ id: ID1, name: "Enio" }),
      }),
      { state: "loaded" },
    );
    const cs = castAuthor(
      author,
      { update_profile: { name: "Jose" } },
      "update_profile",
    );
    assert.deepEqual(one(cs, "update_profile").changes, { name: "Jose" });
    assert.equal(one(cs, "update_profile").action, "update");
    assert.deepEqual(cs.errors, []);
    assert.equal(cs.valid, true);
  });

  test("argument error when casting embeds_one with arity 3 function", () => {
    assert.throws(
      () =>
        castAuthor(newAuthor(), { profile: { name: "John" } }, "profile", {
          with: Profile.changesetWithPosition,
        }),
      /invalid with function for embed profile/,
    );
  });

  test("casting an embed with cast is not supported", () => {
    assert.throws(
      () => cast(newAuthor(), { profile: { name: "michal" } }, ["profile"]),
      /casting embeds with cast for profile field is not supported, use castEmbed instead/,
    );
  });

  test("castEmbed on a field that is not an embed", () => {
    assert.throws(
      () => cast(newAuthor(), {}, []).castEmbed("name" as never),
      /expected name to be an embed in castEmbed/,
    );
  });
});

// ---------------------------------------------------------------------------
// Cast embeds many
// ---------------------------------------------------------------------------

describe("castEmbed: embedsMany", () => {
  const titles = (cs: AnyChangeset) =>
    many(cs, "posts").map((p) => (p.changes as Params).title ?? null);

  test("cast embeds_many with only new schemas", () => {
    const cs = castAuthor(
      newAuthor(),
      { posts: [{ title: "hello" }] },
      "posts",
    );
    const [p] = many(cs, "posts");
    assert.deepEqual(p?.changes, { title: "hello" });
    assert.deepEqual(p?.errors, []);
    assert.equal(p?.action, "insert");
    assert.equal(p?.valid, true);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_many with map", () => {
    const cs = castAuthor(
      newAuthor(),
      { posts: { 0: { title: "hello" } } },
      "posts",
    );
    const [p] = many(cs, "posts");
    assert.deepEqual(p?.changes, { title: "hello" });
    assert.deepEqual(p?.errors, []);
    assert.equal(p?.action, "insert");
    assert.equal(p?.valid, true);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_many with map and sortParam and dropParam", () => {
    const posts = {
      1: { title: "one" },
      2: { title: "two" },
      3: { title: "three" },
    };
    const opts = { sortParam: "sort", dropParam: "drop" };
    const c = (params: Params, author = newAuthor()) =>
      castAuthor(author, params, "posts", opts);

    assert.deepEqual(titles(c({ posts })), ["one", "two", "three"]);
    assert.deepEqual(titles(c({ posts, drop: [2] })), ["one", "three"]);
    assert.deepEqual(titles(c({ posts, drop: ["2"] })), ["one", "three"]);
    assert.deepEqual(titles(c({ posts, sort: [2, 3, 1] })), [
      "two",
      "three",
      "one",
    ]);
    assert.deepEqual(titles(c({ sort: ["new"] })), [null]);
    assert.deepEqual(
      many(
        c({ drop: [0] }, newAuthor({ posts: [post({ title: "one" })] })),
        "posts",
      ).map((p) => p.action),
      ["replace"],
    );
    assert.deepEqual(titles(c({ posts, sort: [2] })), ["two", "one", "three"]);
    assert.deepEqual(titles(c({ posts, sort: [2, "new"] })), [
      "two",
      null,
      "one",
      "three",
    ]);
    assert.deepEqual(titles(c({ posts, sort: [3, 2, 1], drop: [2] })), [
      "three",
      "one",
    ]);
    assert.deepEqual(titles(c({ posts, sort: [1, "new"], drop: [2, "new"] })), [
      "one",
      "three",
    ]);
    assert.deepEqual(titles(c({ posts, sort: "x", drop: "y" })), [
      "one",
      "two",
      "three",
    ]);
  });

  test("cast embeds_one does not support sortParam", () => {
    assert.throws(
      () =>
        castAuthor(
          newAuthor(),
          { profile: { name: "michal" }, sort: [0] },
          "profile",
          {
            sortParam: "sort",
          },
        ),
      /sortParam is not supported for t.embedsOne/,
    );
  });

  test("cast embeds_many with custom changeset", () => {
    const cs = castAuthor(
      newAuthor(),
      { posts: [{ title: "hello" }] },
      "posts",
      {
        with: Post.optionalChangeset,
      },
    );
    const [p] = many(cs, "posts");
    assert.deepEqual(p?.changes, { title: "hello" });
    assert.deepEqual(p?.errors, []);
    assert.equal(p?.action, "insert");
    assert.equal(p?.valid, true);
    assert.equal(cs.valid, true);
  });

  // Please note the order is important in this test.
  test("cast embeds_many changing schemas", () => {
    const posts = [
      post({ title: "first", id: ID1 }),
      post({ title: "second", id: ID2 }),
      post({ title: "third", id: ID3 }),
    ];
    const params = [
      { title: "new" },
      { id: ID2, title: null },
      { id: ID3, title: "new name" },
    ];

    const cs = castAuthor(newAuthor({ posts }), { posts: params }, "posts");
    const [first, created, second, third] = many(cs, "posts");

    assert.equal((first?.data as PostRecord | undefined)?.id, ID1);
    // Check for not running changeset function
    assert.deepEqual(first?.required, []);
    assert.equal(first?.action, "replace");
    assert.equal(first?.valid, true);

    assert.deepEqual(created?.changes, { title: "new" });
    assert.equal(created?.action, "insert");
    assert.equal(created?.valid, true);

    assert.equal((second?.data as PostRecord | undefined)?.id, ID2);
    assert.deepEqual(errorsOf(second as AnyChangeset), [
      ["title", "can't be blank", { validation: "required" }],
    ]);
    assert.equal(second?.action, "update");
    assert.equal(second?.valid, false);

    assert.equal((third?.data as PostRecord | undefined)?.id, ID3);
    assert.equal(third?.action, "update");
    assert.equal(third?.valid, true);
    assert.equal(cs.valid, false);
  });

  test("cast embeds_many with invalid operation", () => {
    assert.throws(
      () =>
        castAuthor(
          newAuthor({ posts: [] }),
          { posts: [{ id: ID1, title: "new" }] },
          "posts",
          {
            with: Post.setAction,
          },
        ),
      /cannot update related/,
    );
  });

  test("cast embeds_many with invalid params", () => {
    for (const value of ["value", ["value"], null, { id: "invalid" }]) {
      const cs = castAuthor(newAuthor(), { posts: value }, "posts");
      assert.deepEqual(errorsOf(cs), [["posts", "is invalid", INVALID_MANY]]);
      assert.equal(cs.valid, false);
    }
  });

  test("cast embeds_many without changes skips", () => {
    const cs = castAuthor(
      newAuthor({ posts: [post({ title: "hello", id: ID1 })] }),
      { posts: [{ id: ID1 }] },
      "posts",
    );
    assert.equal(Object.hasOwn(cs.changes, "posts"), false);
  });

  test("cast embeds_many discards changesets marked as ignore", () => {
    let cs = castAuthor(
      newAuthor(),
      { posts: [{ title: "oops", action: "ignore" }] },
      "posts",
      { with: Post.setAction },
    );
    assert.deepEqual(cs.changes, {});

    const posts = [
      { title: "hello", action: "insert" },
      { title: "oops", action: "ignore" },
      { title: "world", action: "insert" },
    ];
    cs = castAuthor(newAuthor(), { posts }, "posts", { with: Post.setAction });
    assert.deepEqual(
      many(cs, "posts").map((p) => p.getChange("title" as never)),
      ["hello", "world"],
    );
  });

  test("cast embeds_many when required", () => {
    let cs = castAuthor(newAuthor({ posts: [] }), {}, "posts", {
      required: true,
    });
    assert.deepEqual(cs.required, ["posts"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["posts", "can't be blank", { validation: "required" }],
    ]);

    cs = castAuthor(newAuthor({ posts: [] }), { posts: null }, "posts", {
      required: true,
    });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [["posts", "is invalid", INVALID_MANY]]);
  });

  test("cast embeds_many with forceUpdateOnChange", () => {
    const params = [{ title: "hello" }];
    let cs = castAuthor(newAuthor(), { posts: params }, "posts", {
      forceUpdateOnChange: true,
    });
    assert.equal(cs.repoOptions.force, true);

    cs = castAuthor(newAuthor(), { posts: params }, "posts", {
      forceUpdateOnChange: false,
    });
    assert.deepEqual(cs.repoOptions, {});

    cs = castAuthor(
      newAuthor({ posts: [post({ title: "hello", id: ID1 })] }),
      { posts: [{ id: ID1, title: "hello" }] },
      "posts",
      { forceUpdateOnChange: true },
    );
    assert.deepEqual(cs.repoOptions, {});
  });

  test("cast embeds_many with empty parameters", () => {
    let cs = castAuthor(newAuthor({ posts: [] }), {}, "posts");
    assert.deepEqual(cs.changes, {});

    cs = castAuthor(newAuthor({ posts: [post()] }), {}, "posts");
    assert.deepEqual(cs.changes, {});
  });

  test("cast embeds_many with onReplace: raise", () => {
    const author = newAuthor({ raise_posts: [post({ id: ID1 })] });
    assert.throws(
      () => castAuthor(author, { raise_posts: [] }, "raise_posts"),
      /you are attempting to change embed raise_posts/,
    );
    assert.throws(
      () => castAuthor(author, { raise_posts: [{ id: ID2 }] }, "raise_posts"),
      /you are attempting to change embed raise_posts/,
    );
  });

  test("cast embeds_many with onReplace: markAsInvalid", () => {
    const author = newAuthor({ invalid_posts: [post({ id: ID1 })] });

    let cs = castAuthor(author, { invalid_posts: [] }, "invalid_posts");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_posts", "is invalid", INVALID_MANY],
    ]);
    assert.equal(cs.valid, false);

    cs = castAuthor(author, { invalid_posts: [{ id: ID2 }] }, "invalid_posts");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_posts", "is invalid", INVALID_MANY],
    ]);
    assert.equal(cs.valid, false);
  });

  test("sends index when casting embeds_many with arity 3 function", () => {
    const cs = castAuthor(
      newAuthor(),
      { posts: [{ title: "hello" }, { title: "bye" }] },
      "posts",
      { with: Post.changesetWithPosition },
    );
    const [p1, p2] = many(cs, "posts");
    assert.deepEqual(p1?.changes, { title: "hello", position: 0 });
    assert.deepEqual(p2?.changes, { title: "bye", position: 1 });
  });

  test("castEmbed rejects unknown options", () => {
    assert.throws(
      () => castAuthor(newAuthor(), {}, "posts", { nope: true } as never),
      /unknown option nope for castEmbed/,
    );
  });
});

// ---------------------------------------------------------------------------
// Others
// ---------------------------------------------------------------------------

describe("embeds: others", () => {
  test("validateLength does not count the records an embed drops", () => {
    // Ecto's list_length, through Relation.filter_empty.
    const [a, b] = [randomUUID(), randomUUID()];
    const author = newAuthor({
      posts: [post({ id: a, title: "aaa" }), post({ id: b, title: "bbb" })],
    });
    const one = cast(author, { posts: [{ id: a, title: "aaa2" }] }, [])
      .castEmbed("posts")
      .validateLength("posts", { max: 1 });
    assert.deepEqual(one.errors, []);
    const none = change(author)
      .putEmbed("posts", [])
      .validateLength("posts", { min: 1 });
    assert.deepEqual(
      none.errors.map(({ message }) => message),
      ["should have at least %{count} item(s)"],
    );
  });

  test("putEmbed takes records, changesets and plain objects only", () => {
    // Ecto raises for a struct of another kind (assert_changeset_struct!).
    const date = new Date() as never;
    assert.throws(
      () => change(newAuthor()).putEmbed("profile", date),
      (error) =>
        error instanceof TypeError &&
        /expected changeset data to be a record of/.test(error.message),
    );
    assert.throws(
      () => change(newAuthor()).putEmbed("posts", [date]),
      /expected changeset data to be a record of/,
    );
  });

  test("change, updateChange and validateChange with an embed", () => {
    // change takes what putEmbed takes; the change is a changeset.
    const cs = change(newAuthor(), { profile: { name: "michal" } });
    assert.equal(cs.changes.profile?.changes.name, "michal");
    assert.deepEqual(
      cs
        .validateChange("profile", (field, value) =>
          value.changes.name === "michal" ? [[field, "is taken"]] : [],
        )
        .errors.map(({ message }) => message),
      ["is taken"],
    );
    const updated = cs.updateChange("profile", (value) =>
      change(value?.data ?? Profile.new(), { name: "jose" }),
    );
    assert.equal(updated.changes.profile?.changes.name, "jose");
  });

  test("changed with an embed", () => {
    // Ecto's changed?/3: relation_changed?, and no options for a relation.
    const base = change(newAuthor());
    assert.equal(base.changed("profile"), false);
    const cs = base.putEmbed("profile", Profile.new());
    assert.equal(cs.changed("profile"), true);
    assert.throws(
      () => cs.changed("profile", { to: Profile.new() }),
      (error) =>
        error instanceof TypeError &&
        error.message === "invalid options for embed field",
    );
    assert.throws(
      () => cs.changed("profile", { from: null }),
      /invalid options for embed field/,
    );
    // Without a change, the options are not looked at.
    assert.equal(base.changed("profile", { from: null }), false);
    assert.equal(
      change(newAuthor({ profile: Profile.new() }))
        .putEmbed("profile", null)
        .changed("profile"),
      true,
    );
    assert.equal(base.putEmbed("posts", [Post.new()]).changed("posts"), true);
  });

  test("validateRequired with embeds_many warns", async () => {
    const warnings: string[] = [];
    const listener = (warning: Error) => warnings.push(warning.message);
    process.on("warning", listener);
    try {
      const cs = change(newAuthor()).validateRequired("posts");
      assert.equal(cs.valid, true);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("warning", listener);
    }
    assert.match(
      warnings.join("\n"),
      /attempting to determine the presence of embedsMany field posts/,
    );
  });

  test("change embeds_one", () => {
    // Ecto's Relation.change, through putEmbed.
    const base = change(newAuthor());
    assert.deepEqual(base.putEmbed("profile", null).changes, {});
    assert.deepEqual(
      change(newAuthor({ profile: profile() })).putEmbed("profile", null)
        .changes,
      { profile: null },
    );

    const record = profile();
    const recordChangeset = change(record, { name: "michal" });

    let p = one(base.putEmbed("profile", recordChangeset), "profile");
    assert.equal(p.action, "insert");
    assert.deepEqual(p.changes, { name: "michal" });

    p = one(
      change(newAuthor({ profile: record })).putEmbed(
        "profile",
        recordChangeset,
      ),
      "profile",
    );
    assert.equal(p.action, "update");
    assert.deepEqual(p.changes, { name: "michal" });

    assert.deepEqual(
      base.putEmbed("profile", withAction(recordChangeset, "ignore")).changes,
      {},
    );
    assert.deepEqual(
      change(newAuthor({ profile: record })).putEmbed("profile", change(record))
        .changes,
      {},
    );

    const cs = change(newAuthor({ profile: profile({ id: ID2 }) })).putEmbed(
      "profile",
      profile({ id: ID1 }),
    );
    assert.equal(one(cs, "profile").action, "insert");
  });

  test("change embeds_one with attributes", () => {
    let p = one(
      change(newAuthor()).putEmbed("profile", { name: "michal" }),
      "profile",
    );
    assert.equal(p.action, "insert");
    assert.deepEqual(p.changes, { name: "michal" });

    p = one(
      change(newAuthor({ profile: profile({ name: "other" }) })).putEmbed(
        "profile",
        {
          name: "michal",
        },
      ),
      "profile",
    );
    assert.equal(p.action, "update");
    assert.deepEqual(p.changes, { name: "michal" });
  });

  test("change embeds_one with structs", () => {
    const p = one(
      change(newAuthor()).putEmbed("profile", profile({ name: "michal" })),
      "profile",
    );
    assert.equal(p.action, "insert");
  });

  test("change embeds_one keeps appropriate action from changeset", () => {
    const record = profile({ id: ID1 });
    const base = change(newAuthor());

    // Adding
    let cs = withAction(change(record, { name: "michal" }), "insert");
    assert.equal(one(base.putEmbed("profile", cs), "profile").action, "insert");
    cs = withAction(cs, "update");
    assert.equal(one(base.putEmbed("profile", cs), "profile").action, "update");
    cs = withAction(cs, "delete");
    assert.equal(one(base.putEmbed("profile", cs), "profile").action, "delete");

    // Replacing
    const replacing = change(newAuthor({ profile: record }));
    cs = withAction(cs, "insert");
    assert.throws(
      () => replacing.putEmbed("profile", cs),
      /cannot insert related/,
    );
    cs = withAction(cs, "update");
    assert.equal(
      one(replacing.putEmbed("profile", cs), "profile").action,
      "update",
    );
    cs = withAction(cs, "delete");
    assert.equal(
      one(replacing.putEmbed("profile", cs), "profile").action,
      "delete",
    );
  });

  test("change embeds_one with onReplace: raise", () => {
    const base = change(newAuthor({ raise_profile: profile({ id: ID1 }) }));
    assert.throws(
      () => base.putEmbed("raise_profile", null),
      /you are attempting to change embed raise_profile/,
    );
    assert.throws(
      () => base.putEmbed("raise_profile", profile({ id: ID2 })),
      /you are attempting to change embed raise_profile/,
    );
  });

  test("change embeds_one with onReplace: markAsInvalid", () => {
    const base = change(newAuthor({ invalid_profile: profile({ id: ID1 }) }));

    let cs = base.putEmbed("invalid_profile", null);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "is invalid", { type: "map" }],
    ]);
    assert.equal(cs.valid, false);

    cs = base.putEmbed("invalid_profile", profile({ id: ID2 }));
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "is invalid", { type: "map" }],
    ]);
    assert.equal(cs.valid, false);
  });

  test("change embeds_many", () => {
    const base = change(newAuthor());
    assert.deepEqual(base.putEmbed("posts", []).changes, {});

    let cs = change(newAuthor({ posts: [post({ id: ID2 })] })).putEmbed(
      "posts",
      [post({ id: ID1 })],
    );
    const [old, created] = many(cs, "posts");
    assert.equal(old?.action, "replace");
    assert.equal(created?.action, "insert");

    let [p] = many(
      base.putEmbed("posts", [change(post(), { title: "hello" })]),
      "posts",
    );
    assert.equal(p?.action, "insert");
    assert.deepEqual(p?.changes, { title: "hello" });

    const record = post({ id: ID1 });
    const recordChangeset = change(record, { title: "hello" });
    const withRecord = change(newAuthor({ posts: [record] }));
    [p] = many(withRecord.putEmbed("posts", [recordChangeset]), "posts");
    assert.equal(p?.action, "update");
    assert.deepEqual(p?.changes, { title: "hello" });

    [p] = many(withRecord.putEmbed("posts", []), "posts");
    assert.equal(p?.action, "replace");

    const records = [post({ id: ID1 }), post({ id: ID2 })];
    cs = change(newAuthor({ posts: records })).putEmbed(
      "posts",
      [...records].reverse(),
    );
    assert.deepEqual(
      many(cs, "posts").map((c) => c.action),
      ["update", "update"],
    );

    assert.deepEqual(
      withRecord.putEmbed("posts", [withAction(recordChangeset, "ignore")])
        .changes,
      {},
    );
    assert.deepEqual(
      base.putEmbed("posts", [withAction(recordChangeset, "ignore")]).changes,
      {},
    );
    assert.deepEqual(
      withRecord.putEmbed("posts", [change(record)]).changes,
      {},
    );
  });

  test("change embeds_many with attributes", () => {
    let [p] = many(
      change(newAuthor()).putEmbed("posts", [{ title: "hello" }]),
      "posts",
    );
    assert.equal(p?.action, "insert");
    assert.deepEqual(p?.changes, { title: "hello" });

    const loaded = putMeta(post({ title: "other" }), { state: "loaded" });
    [p] = many(
      change(newAuthor({ posts: [loaded] })).putEmbed("posts", [
        { title: "hello" },
      ]),
      "posts",
    );
    assert.equal(p?.action, "update");
    assert.deepEqual(p?.changes, { title: "hello" });

    // Ecto's Post is a table schema, whose records have a state; embedded
    // records have none, so whether the record was loaded does not matter.
    [p] = many(
      change(newAuthor({ posts: [post({ title: "other" })] })).putEmbed(
        "posts",
        [{ title: "hello" }],
      ),
      "posts",
    );
    assert.equal(p?.action, "update");
    assert.deepEqual(p?.changes, { title: "hello" });
  });

  test("change embeds_many with structs", () => {
    // In Ecto, the state of a table schema's record gives the action; an
    // embedded record has none, so a record is inserted, whatever its meta.
    const record = post({ title: "hello" });
    const base = change(newAuthor());
    for (const value of [
      record,
      putMeta(record, { state: "loaded" }),
      putMeta(record, { state: "deleted" }),
    ]) {
      assert.equal(
        many(base.putEmbed("posts", [value]), "posts")[0]?.action,
        "insert",
      );
    }
    const deleting = withAction(change(record), "delete");
    assert.equal(
      many(base.putEmbed("posts", [deleting]), "posts")[0]?.action,
      "delete",
    );
  });

  test("change embeds_many with onReplace: raise", () => {
    const base = change(newAuthor({ raise_posts: [post({ id: ID1 })] }));
    assert.throws(
      () => base.putEmbed("raise_posts", []),
      /you are attempting to change embed raise_posts/,
    );
    assert.throws(
      () => base.putEmbed("raise_posts", [post({ id: ID2 })]),
      /you are attempting to change embed raise_posts/,
    );
  });

  test("change embeds_many with onReplace: markAsInvalid", () => {
    const base = change(newAuthor({ invalid_posts: [post({ id: ID1 })] }));
    const type = { type: ["array", "map"] };

    let cs = base.putEmbed("invalid_posts", []);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [["invalid_posts", "is invalid", type]]);
    assert.equal(cs.valid, false);

    cs = base.putEmbed("invalid_posts", [post({ id: ID2 })]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [["invalid_posts", "is invalid", type]]);
    assert.equal(cs.valid, false);
  });

  test("putEmbed insert with embeds_one", () => {
    const base = change(newAuthor());
    for (const value of [
      profile({ name: "michal" }),
      change(profile({ name: "michal" })),
      { name: "michal" },
    ]) {
      const cs = base.putEmbed("profile", value);
      assert.ok(cs.changes.profile instanceof Changeset);
      assert.equal(one(cs, "profile").action, "insert");
    }
  });

  test("putEmbed update with embeds_one", () => {
    const base = change(
      newAuthor({ profile: profile({ id: ID1, name: "michal" }) }),
    );

    let cs = base.putEmbed(
      "profile",
      change(profile({ id: ID1, name: "michal" }), { name: "tom" }),
    );
    assert.equal(one(cs, "profile").action, "update");

    cs = base.putEmbed("profile", { id: ID1, name: "tom" });
    assert.equal(one(cs, "profile").action, "update");

    cs = base.putEmbed("profile", profile({ id: ID1, name: "tom" }));
    assert.equal(Object.hasOwn(cs.changes, "profile"), false);

    cs = base.putEmbed("profile", profile({ id: ID1, name: "michal" }));
    assert.equal(Object.hasOwn(cs.changes, "profile"), false);
  });

  test("putEmbed with embeds_one and empty", () => {
    let cs = change(newAuthor()).putEmbed("profile", null);
    assert.equal(Object.hasOwn(cs.changes, "profile"), false);

    cs = change(newAuthor({ profile: null })).putEmbed("profile", null);
    assert.equal(Object.hasOwn(cs.changes, "profile"), false);

    cs = change(newAuthor({ profile: profile() })).putEmbed("profile", null);
    assert.equal(Object.hasOwn(cs.changes, "profile"), true);
    assert.equal(cs.changes.profile, null);

    cs = change(newAuthor(), { profile: profile() }).putEmbed("profile", null);
    assert.equal(Object.hasOwn(cs.changes, "profile"), false);
  });

  test("putChange with embeds_one", () => {
    let cs = change(newAuthor(), { profile: profile({ name: "michal" }) });
    assert.ok(cs.changes.profile instanceof Changeset);

    const base = change(newAuthor({ profile: profile({ name: "michal" }) }));
    cs = base.putChange("profile", change(profile({ name: "michal" })));
    assert.equal(Object.hasOwn(cs.changes, "profile"), false);
  });

  test("putChange with nested embed", () => {
    const cs = change(newAuthor()).putChange(
      "nested",
      Nested.new({ profile: profile({ name: "tom" }) }),
    );
    // The nested profile stays in the data of the nested changeset: the
    // Repo inserts it, giving both their ids (see embed.integration.test.ts).
    const nested = one(cs, "nested");
    assert.equal(nested.action, "insert");
    assert.deepEqual(nested.changes, {});
    assert.equal(cs.getField("nested")?.profile?.name, "tom");
  });

  test("putEmbed with embeds_many", () => {
    const base = change(newAuthor());
    for (const value of [{ title: "hello" }, post({ title: "hello" })]) {
      const cs = base.putEmbed("posts", [value]);
      assert.equal(many(cs, "posts").length, 1);
      assert.equal(many(cs, "posts")[0]?.action, "insert");
    }

    const record = post({ title: "hello" });
    const cs = change(newAuthor({ posts: [record] })).putEmbed("posts", [
      change(record),
    ]);
    assert.equal(Object.hasOwn(cs.changes, "posts"), false);
  });

  test("putEmbed with embeds_many and empty", () => {
    const cs = change(newAuthor({ posts: [] })).putEmbed("posts", []);
    assert.equal(Object.hasOwn(cs.changes, "posts"), false);
  });

  test("putChange with embeds_many", () => {
    let cs = change(newAuthor()).putChange("posts", [{ title: "hello" }]);
    assert.equal(many(cs, "posts")[0]?.action, "insert");

    cs = change(newAuthor()).putChange("posts", [post({ title: "hello" })]);
    assert.equal(many(cs, "posts")[0]?.action, "insert");

    const record = post({ title: "hello" });
    cs = change(newAuthor({ posts: [record] })).putChange("posts", [
      change(record),
    ]);
    assert.equal(Object.hasOwn(cs.changes, "posts"), false);
  });

  test("forceChange on an embed is not supported", () => {
    assert.throws(
      () => change(newAuthor()).forceChange("profile", profile()),
      /changing embeds with forceChange is not supported, use putEmbed instead/,
    );
  });

  test("getField, fetchField, getEmbed with embeds", () => {
    const profileChangeset = change(profile(), { name: "michal" });
    const applied = profileChangeset.applyChanges();

    let cs = change(newAuthor()).putEmbed("profile", profileChangeset);
    assert.deepEqual(cs.getField("profile"), applied);
    assert.deepEqual(
      cs.getChange("profile"),
      withAction(profileChangeset, "insert"),
    );
    assert.deepEqual(cs.fetchField("profile"), {
      from: "changes",
      value: applied,
    });
    assert.deepEqual(
      cs.getEmbed("profile"),
      withAction(profileChangeset, "insert"),
    );
    assert.deepEqual(cs.getEmbed("profile", "record"), applied);

    cs = change(newAuthor({ profile: applied }));
    assert.deepEqual(cs.getField("profile"), applied);
    assert.equal(cs.getChange("profile"), undefined);
    assert.deepEqual(cs.fetchField("profile"), {
      from: "data",
      value: applied,
    });
    assert.deepEqual(cs.getEmbed("profile"), change(applied));
    assert.deepEqual(cs.getEmbed("profile", "record"), applied);

    const record = post({ id: ID1 });
    const deleting = withAction(change(record), "delete");
    cs = change(newAuthor({ posts: [record] })).putEmbed("posts", [deleting]);
    assert.deepEqual(cs.getField("posts"), []);
    assert.deepEqual(cs.fetchField("posts"), { from: "changes", value: [] });
    assert.deepEqual(cs.getEmbed("posts"), [deleting]);
    assert.deepEqual(cs.getEmbed("posts", "record"), []);

    cs = change(newAuthor());
    assert.deepEqual(cs.getField("posts"), []);
    assert.deepEqual(cs.fetchField("posts"), { from: "data", value: [] });
    assert.deepEqual(cs.getEmbed("posts"), []);
    assert.deepEqual(cs.getEmbed("posts", "record"), []);
  });

  test("applyChanges", () => {
    // Ecto's Relation.apply_changes and Relation.empty, through applyChanges.
    const profileChangeset = change(profile(), { name: "michal" });
    let author = change(newAuthor())
      .putEmbed("profile", profileChangeset)
      .applyChanges();
    assert.equal(author.profile?.name, "michal");
    assert.equal(getMeta(author.profile as object)?.schema, Profile);

    const record = profile({ id: ID1 });
    author = change(newAuthor({ profile: record }))
      .putEmbed("profile", withAction(change(record), "delete"))
      .applyChanges();
    assert.equal(author.profile, null);

    const postChangeset = change(post(), { title: "hello" });
    const kept = post({ id: ID1 });
    author = change(newAuthor({ posts: [kept] }))
      .putEmbed("posts", [postChangeset, withAction(change(kept), "delete")])
      .applyChanges();
    assert.deepEqual(
      author.posts.map((p) => p.title),
      ["hello"],
    );
  });
});

// ---------------------------------------------------------------------------
// traverseErrors
// ---------------------------------------------------------------------------

describe("embeds: traverseErrors", () => {
  const upcase = ({ message, meta }: { message: string; meta: Params }) =>
    message.replace("%{count}", String(meta.count)).toUpperCase();

  test("traverses changeset errors with embeds_one error", () => {
    const cs = cast(newAuthor(), { name: "hi", profile: { name: "hi" } }, [
      "name",
    ])
      .castEmbed("profile")
      .addError("name", "is invalid");
    const errors = cs.traverseErrors(upcase);
    assert.deepEqual(errors, {
      profile: { name: ["SHOULD BE AT LEAST 3 CHARACTER(S)"] },
      name: ["IS INVALID"],
    });
  });

  test("traverses changeset errors with embeds_many errors", () => {
    const cs = cast(
      newAuthor(),
      { name: "hi", posts: [{ title: "hi" }, { title: "valid" }] },
      ["name"],
    )
      .castEmbed("posts")
      .addError("name", "is invalid");
    const errors = cs.traverseErrors(upcase);
    assert.deepEqual(errors, {
      posts: [{ title: ["SHOULD BE AT LEAST 3 CHARACTER(S)"] }, {}],
      name: ["IS INVALID"],
    });
  });

  test("traverses changeset errors with embeds_many when required", () => {
    const pair = ({ message, meta }: { message: string; meta: unknown }) => [
      message,
      meta,
    ];

    let cs = castAuthor(newAuthor({ posts: [] }), {}, "posts", {
      required: true,
    });
    assert.deepEqual(errorsOf(cs), [
      ["posts", "can't be blank", { validation: "required" }],
    ]);
    assert.deepEqual(cs.traverseErrors(pair), {
      posts: [["can't be blank", { validation: "required" }]],
    });

    cs = castAuthor(newAuthor(), { posts: [] }, "posts", { required: true });
    assert.deepEqual(errorsOf(cs), [
      ["posts", "can't be blank", { validation: "required" }],
    ]);
    assert.deepEqual(cs.traverseErrors(pair), {
      posts: [["can't be blank", { validation: "required" }]],
    });

    cs = castAuthor(newAuthor({ posts: [] }), { posts: null }, "posts", {
      required: true,
    });
    assert.deepEqual(errorsOf(cs), [["posts", "is invalid", INVALID_MANY]]);
    assert.deepEqual(cs.traverseErrors(pair), {
      posts: [["is invalid", INVALID_MANY]],
    });

    cs = castAuthor(
      newAuthor({ posts: [] }),
      { posts: [{ title: null }] },
      "posts",
      {
        required: true,
      },
    );
    assert.deepEqual(cs.errors, []);
    assert.deepEqual(cs.traverseErrors(pair), {
      posts: [{ title: [["can't be blank", { validation: "required" }]] }],
    });
  });
});

// ---------------------------------------------------------------------------
// embedded_no_pk_test.exs (Ecto.Changeset.EmbeddedNoPkTest)
// ---------------------------------------------------------------------------

describe("embeds without a primary key", () => {
  // Without a primary key, a record of the params never matches one in the
  // data: each is new, and the record it replaces goes as onReplace says.
  const PlainProfileSchema = embeddedSchema(
    { name: t.string({ nullable: true }) },
    { primaryKey: false },
  );
  type PlainProfileRecord = New<typeof PlainProfile>;
  class PlainProfile extends PlainProfileSchema {
    static changeset(profile: PlainProfileRecord, params: Params) {
      return cast(profile, params, ["name"])
        .validateRequired("name")
        .validateLength("name", { min: 3 });
    }

    static optionalChangeset(profile: PlainProfileRecord, params: Params) {
      return cast(profile, params, ["name"]);
    }

    static setAction(profile: PlainProfileRecord, params: Params) {
      return withAction(PlainProfile.changeset(profile, params), "update");
    }
  }

  const PlainPostSchema = embeddedSchema(
    { title: t.string({ nullable: true }) },
    { primaryKey: false },
  );
  type PlainPostRecord = New<typeof PlainPost>;
  class PlainPost extends PlainPostSchema {
    static changeset(post: PlainPostRecord, params: Params) {
      return cast(post, params, ["title"])
        .validateRequired("title")
        .validateLength("title", { min: 3 });
    }

    static optionalChangeset(post: PlainPostRecord, params: Params) {
      return cast(post, params, ["title"]);
    }

    static setAction(post: PlainPostRecord, params: Params) {
      return withAction(PlainPost.changeset(post, params), "update");
    }
  }

  const Owner = schema("authors", {
    id: t.id(),
    name: t.string({ nullable: true }),
    profile: t.embedsOne(PlainProfile, { onReplace: "delete" }),
    raise_profile: t.embedsOne(PlainProfile, { onReplace: "raise" }),
    invalid_profile: t.embedsOne(PlainProfile, { onReplace: "markAsInvalid" }),
    update_profile: t.embedsOne(PlainProfile, { onReplace: "update" }),
    posts: t.embedsMany(PlainPost, { onReplace: "delete" }),
    raise_posts: t.embedsMany(PlainPost, { onReplace: "raise" }),
    invalid_posts: t.embedsMany(PlainPost, { onReplace: "markAsInvalid" }),
  });
  type OwnerRecord = New<typeof Owner>;
  type OwnerEmbed = Exclude<keyof OwnerRecord, "id" | "name" | typeof meta>;

  const owner = (fields: Partial<OwnerRecord> = {}) => Owner.new(fields);
  const plainProfile = (fields: Partial<PlainProfileRecord> = {}) =>
    PlainProfile.new(fields);
  const plainPost = (fields: Partial<PlainPostRecord> = {}) =>
    PlainPost.new(fields);
  const castOwner = (
    record: OwnerRecord,
    params: Params,
    field: OwnerEmbed,
    options: CastEmbedOptions = {},
  ) => cast(record, params, []).castEmbed(field, options as never);

  // Cast embeds one

  test("cast embeds_one with valid params", () => {
    const cs = castOwner(owner(), { profile: { name: "michal" } }, "profile");
    const p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "michal" });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "insert");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_one with invalid params", () => {
    let cs = castOwner(owner(), { profile: {} }, "profile");
    assert.deepEqual(one(cs, "profile").changes, {});
    assert.deepEqual(errorsOf(one(cs, "profile")), [
      ["name", "can't be blank", { validation: "required" }],
    ]);
    assert.equal(one(cs, "profile").action, "insert");
    assert.equal(one(cs, "profile").valid, false);
    assert.equal(cs.valid, false);

    cs = castOwner(owner(), { profile: "value" }, "profile", {
      required: true,
    });
    assert.deepEqual(errorsOf(cs), [["profile", "is invalid", INVALID_ONE]]);
    assert.equal(cs.valid, false);
  });

  test("cast embeds_one replacing", () => {
    const record = owner({ profile: plainProfile({ name: "michal" }) });
    let cs = castOwner(record, { profile: { name: "new" } }, "profile");
    let p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "new" });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "insert");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);

    cs = castOwner(record, { profile: { name: "michal" } }, "profile");
    p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "michal" });
    assert.deepEqual(p.errors, []);
    assert.equal(p.action, "insert");
    assert.equal(p.valid, true);
    assert.equal(cs.valid, true);

    assert.throws(
      () =>
        castOwner(record, { profile: { name: "new" } }, "profile", {
          with: PlainProfile.setAction,
        }),
      /cannot update related/,
    );
  });

  test("cast embeds_one when required", () => {
    let cs = castOwner(owner({ profile: null }), {}, "profile", {
      required: true,
    });
    assert.deepEqual(cs.required, ["profile"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["profile", "can't be blank", { validation: "required" }],
    ]);

    cs = castOwner(owner({ profile: null }), {}, "profile", {
      required: true,
      requiredMessage: "a custom message",
    });
    assert.deepEqual(errorsOf(cs), [
      ["profile", "a custom message", { validation: "required" }],
    ]);

    cs = castOwner(owner({ profile: plainProfile() }), {}, "profile", {
      required: true,
    });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(cs.errors, []);

    cs = castOwner(owner({ profile: null }), { profile: null }, "profile", {
      required: true,
    });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["profile", "can't be blank", { validation: "required" }],
    ]);

    cs = castOwner(
      owner({ profile: plainProfile() }),
      { profile: null },
      "profile",
      { required: true },
    );
    assert.deepEqual(cs.changes, { profile: null });
    assert.deepEqual(errorsOf(cs), [
      ["profile", "can't be blank", { validation: "required" }],
    ]);
  });

  test("cast embeds_one with optional", () => {
    const cs = castOwner(
      owner({ profile: plainProfile() }),
      { profile: null },
      "profile",
    );
    assert.equal(cs.changes.profile, null);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_one with custom changeset", () => {
    const cs = castOwner(owner(), { profile: { name: "michal" } }, "profile", {
      with: PlainProfile.optionalChangeset,
    });
    const p = one(cs, "profile");
    assert.deepEqual(p.changes, { name: "michal" });
    assert.equal(p.action, "insert");
    assert.equal(cs.valid, true);
  });

  test("cast embeds_one with empty parameters", () => {
    assert.deepEqual(
      castOwner(owner({ profile: null }), {}, "profile").changes,
      {},
    );
    assert.deepEqual(
      castOwner(owner({ profile: plainProfile() }), {}, "profile").changes,
      {},
    );
  });

  test("cast embeds_one with onReplace: raise", () => {
    const record = owner({ raise_profile: plainProfile() });
    assert.throws(
      () => castOwner(record, { raise_profile: null }, "raise_profile"),
      /you are attempting to change embed raise_profile/,
    );
    assert.throws(
      () =>
        castOwner(record, { raise_profile: { name: "new" } }, "raise_profile"),
      /you are attempting to change embed raise_profile/,
    );
  });

  test("cast embeds_one with onReplace: markAsInvalid", () => {
    const record = owner({ invalid_profile: plainProfile() });

    let cs = castOwner(record, { invalid_profile: null }, "invalid_profile");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "is invalid", INVALID_ONE],
    ]);
    assert.equal(cs.valid, false);

    cs = castOwner(record, { invalid_profile: {} }, "invalid_profile");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "is invalid", INVALID_ONE],
    ]);
    assert.equal(cs.valid, false);

    cs = castOwner(record, { invalid_profile: null }, "invalid_profile", {
      invalidMessage: "a custom message",
    });
    assert.deepEqual(errorsOf(cs), [
      ["invalid_profile", "a custom message", INVALID_ONE],
    ]);
  });

  test("cast embeds_one with onReplace: update", () => {
    const record = putMeta(
      owner({ name: "Enio", update_profile: plainProfile({ name: "Enio" }) }),
      { state: "loaded" },
    );
    const cs = castOwner(
      record,
      { update_profile: { id: 2, name: "Jose" } },
      "update_profile",
    );
    assert.deepEqual(one(cs, "update_profile").changes, { name: "Jose" });
    assert.equal(one(cs, "update_profile").action, "update");
    assert.deepEqual(cs.errors, []);
    assert.equal(cs.valid, true);
  });

  // Cast embeds many

  test("cast embeds_many with only new schemas", () => {
    const cs = castOwner(owner(), { posts: [{ title: "hello" }] }, "posts");
    const [p] = many(cs, "posts");
    assert.deepEqual(p?.changes, { title: "hello" });
    assert.equal(p?.action, "insert");
    assert.equal(p?.valid, true);
    assert.equal(cs.valid, true);
  });

  test("cast embeds_many with map", () => {
    const cs = castOwner(
      owner(),
      { posts: { 0: { title: "hello" } } },
      "posts",
    );
    const [p] = many(cs, "posts");
    assert.deepEqual(p?.changes, { title: "hello" });
    assert.equal(p?.action, "insert");
    assert.equal(cs.valid, true);
  });

  test("cast embeds_many with map with numbered string keys", () => {
    const cs = castOwner(
      owner(),
      {
        posts: {
          1: { title: "one" },
          2: { title: "two" },
          10: { title: "ten" },
        },
      },
      "posts",
    );
    assert.deepEqual(
      many(cs, "posts").map((p) => p.changes),
      [{ title: "one" }, { title: "two" }, { title: "ten" }],
    );
    assert.equal(cs.valid, true);
  });

  test("cast embeds_many with map with non-numbered keys", () => {
    const cs = castOwner(
      owner(),
      { posts: { b: { title: "two" }, a: { title: "one" } } },
      "posts",
    );
    assert.deepEqual(
      many(cs, "posts").map((p) => p.changes),
      [{ title: "one" }, { title: "two" }],
    );
    assert.equal(cs.valid, true);
  });

  test("cast embeds_many with custom changeset", () => {
    const cs = castOwner(owner(), { posts: [{ title: "hello" }] }, "posts", {
      with: PlainPost.optionalChangeset,
    });
    const [p] = many(cs, "posts");
    assert.deepEqual(p?.changes, { title: "hello" });
    assert.equal(p?.action, "insert");
    assert.equal(cs.valid, true);
  });

  test("cast embeds_many with invalid operation", () => {
    assert.throws(
      () =>
        castOwner(
          owner({ posts: [] }),
          { posts: [{ title: "new" }] },
          "posts",
          {
            with: PlainPost.setAction,
          },
        ),
      /cannot update related/,
    );
  });

  test("cast embeds_many with invalid params", () => {
    for (const value of ["value", ["value"], null]) {
      const cs = castOwner(owner(), { posts: value }, "posts");
      assert.deepEqual(errorsOf(cs), [["posts", "is invalid", INVALID_MANY]]);
      assert.equal(cs.valid, false);
    }
  });

  test("cast embeds_many replacing", () => {
    const cs = castOwner(
      owner({ posts: [plainPost({ title: "hello" })] }),
      { posts: [{}] },
      "posts",
    );
    const [old, created] = many(cs, "posts");
    assert.deepEqual(old?.changes, {});
    assert.equal(old?.action, "replace");
    assert.deepEqual(created?.changes, {});
    assert.equal(created?.action, "insert");
  });

  test("cast embeds_many when required", () => {
    let cs = castOwner(owner({ posts: [] }), {}, "posts", { required: true });
    assert.deepEqual(cs.required, ["posts"]);
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["posts", "can't be blank", { validation: "required" }],
    ]);

    cs = castOwner(owner({ posts: [] }), { posts: null }, "posts", {
      required: true,
    });
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [["posts", "is invalid", INVALID_MANY]]);
  });

  test("cast embeds_many with empty parameters", () => {
    assert.deepEqual(castOwner(owner({ posts: [] }), {}, "posts").changes, {});
    assert.deepEqual(
      castOwner(owner({ posts: [plainPost()] }), {}, "posts").changes,
      {},
    );
  });

  test("cast embeds_many with onReplace: raise", () => {
    const record = owner({ raise_posts: [plainPost()] });
    assert.throws(
      () => castOwner(record, { raise_posts: [] }, "raise_posts"),
      /you are attempting to change embed raise_posts/,
    );
    assert.throws(
      () => castOwner(record, { raise_posts: [{}] }, "raise_posts"),
      /you are attempting to change embed raise_posts/,
    );
  });

  test("cast embeds_many with onReplace: markAsInvalid", () => {
    const record = owner({ invalid_posts: [plainPost()] });

    let cs = castOwner(record, { invalid_posts: [] }, "invalid_posts");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_posts", "is invalid", INVALID_MANY],
    ]);
    assert.equal(cs.valid, false);

    cs = castOwner(record, { invalid_posts: [{}] }, "invalid_posts");
    assert.deepEqual(cs.changes, {});
    assert.deepEqual(errorsOf(cs), [
      ["invalid_posts", "is invalid", INVALID_MANY],
    ]);
    assert.equal(cs.valid, false);
  });

  // Others

  test("change embeds_one", () => {
    const base = change(owner());
    assert.deepEqual(base.putEmbed("profile", null).changes, {});
    assert.deepEqual(
      change(owner({ profile: plainProfile() })).putEmbed("profile", null)
        .changes,
      { profile: null },
    );

    const record = plainProfile();
    const recordChangeset = change(record, { name: "michal" });
    const p = one(base.putEmbed("profile", recordChangeset), "profile");
    assert.equal(p.action, "insert");
    assert.deepEqual(p.changes, { name: "michal" });

    // Without a primary key, the same record is not recognised: it replaces.
    const withRecord = change(owner({ profile: record }));
    assert.ok(
      Object.hasOwn(
        withRecord.putEmbed("profile", change(record)).changes,
        "profile",
      ),
    );
    assert.ok(
      Object.hasOwn(
        withRecord.putEmbed("profile", plainProfile()).changes,
        "profile",
      ),
    );
  });

  test("change embeds_one with attributes", () => {
    let p = one(
      change(owner()).putEmbed("profile", { name: "michal" }),
      "profile",
    );
    assert.equal(p.action, "insert");
    assert.deepEqual(p.changes, { name: "michal" });

    p = one(
      change(owner({ profile: plainProfile({ name: "other" }) })).putEmbed(
        "profile",
        { name: "michal" },
      ),
      "profile",
    );
    assert.equal(p.action, "insert");
    assert.deepEqual(p.changes, { name: "michal" });
  });

  test("change embeds_one with structs", () => {
    const p = one(
      change(owner()).putEmbed("profile", plainProfile({ name: "michal" })),
      "profile",
    );
    assert.equal(p.action, "insert");
  });

  test("change embeds_one keeps appropriate action from changeset", () => {
    const record = plainProfile();
    const adding = change(owner());
    const replacing = change(owner({ profile: record }));
    for (const action of ["insert", "update", "delete"] as const) {
      const cs = withAction(change(record, { name: "michal" }), action);
      assert.equal(
        one(adding.putEmbed("profile", cs), "profile").action,
        action,
      );
      assert.equal(
        one(replacing.putEmbed("profile", cs), "profile").action,
        action,
      );
    }
  });

  test("change embeds_one with onReplace: raise", () => {
    const base = change(owner({ raise_profile: plainProfile() }));
    assert.throws(
      () => base.putEmbed("raise_profile", null),
      /you are attempting to change embed raise_profile/,
    );
    assert.throws(
      () => base.putEmbed("raise_profile", plainProfile()),
      /you are attempting to change embed raise_profile/,
    );
  });

  test("change embeds_one with onReplace: markAsInvalid", () => {
    const base = change(owner({ invalid_profile: plainProfile() }));
    for (const value of [null, plainProfile()]) {
      const cs = base.putEmbed("invalid_profile", value);
      assert.deepEqual(cs.changes, {});
      assert.deepEqual(errorsOf(cs), [
        ["invalid_profile", "is invalid", { type: "map" }],
      ]);
      assert.equal(cs.valid, false);
    }
  });

  test("change embeds_many", () => {
    const base = change(owner());
    assert.deepEqual(base.putEmbed("posts", []).changes, {});

    let [old, created] = many(
      change(owner({ posts: [plainPost()] })).putEmbed("posts", [plainPost()]),
      "posts",
    );
    assert.equal(old?.action, "replace");
    assert.equal(created?.action, "insert");

    const [p] = many(
      base.putEmbed("posts", [change(plainPost(), { title: "hello" })]),
      "posts",
    );
    assert.equal(p?.action, "insert");
    assert.deepEqual(p?.changes, { title: "hello" });

    const record = plainPost();
    const withRecord = change(owner({ posts: [record] }));
    [old, created] = many(
      withRecord.putEmbed("posts", [change(record, { title: "hello" })]),
      "posts",
    );
    assert.equal(old?.action, "replace");
    assert.deepEqual(old?.changes, {});
    assert.equal(created?.action, "insert");
    assert.deepEqual(created?.changes, { title: "hello" });

    assert.equal(
      many(withRecord.putEmbed("posts", []), "posts")[0]?.action,
      "replace",
    );
    assert.ok(
      Object.hasOwn(
        withRecord.putEmbed("posts", [change(record)]).changes,
        "posts",
      ),
    );
  });

  test("change embeds_many with attributes", () => {
    const [p] = many(
      change(owner()).putEmbed("posts", [{ title: "hello" }]),
      "posts",
    );
    assert.equal(p?.action, "insert");
    assert.deepEqual(p?.changes, { title: "hello" });

    const loaded = putMeta(plainPost({ title: "other" }), { state: "loaded" });
    const [old, created] = many(
      change(owner({ posts: [loaded] })).putEmbed("posts", [
        { title: "hello" },
      ]),
      "posts",
    );
    assert.equal(old?.action, "replace");
    assert.deepEqual(old?.changes, {});
    assert.equal(created?.action, "insert");
    assert.deepEqual(created?.changes, { title: "hello" });
  });

  test("change embeds_many with structs", () => {
    // Ecto's Post here is a table schema; see the test of the same name above.
    const record = plainPost({ title: "hello" });
    const base = change(owner());
    for (const value of [record, putMeta(record, { state: "loaded" })]) {
      assert.equal(
        many(base.putEmbed("posts", [value]), "posts")[0]?.action,
        "insert",
      );
    }
  });

  test("change embeds_many with onReplace: raise", () => {
    const base = change(owner({ raise_posts: [plainPost()] }));
    assert.throws(
      () => base.putEmbed("raise_posts", []),
      /you are attempting to change embed raise_posts/,
    );
    assert.throws(
      () => base.putEmbed("raise_posts", [plainPost()]),
      /you are attempting to change embed raise_posts/,
    );
  });

  test("change embeds_many with onReplace: markAsInvalid", () => {
    const base = change(owner({ invalid_posts: [plainPost()] }));
    for (const value of [[], [plainPost()]]) {
      const cs = base.putEmbed("invalid_posts", value);
      assert.deepEqual(cs.changes, {});
      assert.deepEqual(errorsOf(cs), [
        ["invalid_posts", "is invalid", { type: ["array", "map"] }],
      ]);
      assert.equal(cs.valid, false);
    }
  });
});

// ---------------------------------------------------------------------------
// The embed tests of changeset_test.exs (Ecto.ChangesetTest)
// ---------------------------------------------------------------------------

describe("embeds in changeset_test.exs", () => {
  const SocialSourceSchema = embeddedSchema(
    {
      origin: t.string({ nullable: true }),
      url: t.string({ nullable: true }),
    },
    { primaryKey: false },
  );
  class SocialSource extends SocialSourceSchema {
    static changeset(source: New<typeof SocialSource>, params: Params) {
      return cast(source, params, ["origin", "url"]);
    }
  }

  test("cast/4: with dynamic embed", () => {
    const params = {
      title: "world",
      source: { origin: "facebook", url: "http://example.com/social" },
    };
    const cs = schemaless(
      {
        title: types.string,
        source: t.embedsOne(SocialSource, { onReplace: "raise" }),
      },
      { title: "hello" },
    )
      .cast(params, ["title"])
      .castEmbed("source", { required: true });

    assert.deepEqual(cs.params, params);
    assert.deepEqual(cs.data, { title: "hello" });
    assert.equal(cs.changes.title, "world");
    assert.ok(cs.changes.source instanceof Changeset);
    assert.deepEqual(cs.errors, []);
    assert.equal(cs.valid, true);

    const applied = cs.applyChanges();
    assert.equal(applied.title, "world");
    assert.deepEqual(
      { ...applied.source },
      { origin: "facebook", url: "http://example.com/social" },
    );
    assert.equal(getMeta(applied.source as object)?.schema, SocialSource);
  });

  const RedactedEmbedded = embeddedSchema({
    password: t.string({ redact: true, nullable: true }),
    username: t.string({ nullable: true }),
    display_name: t.string({ redact: false, nullable: true }),
    virtual_pass: t.string({ redact: true, virtual: true, nullable: true }),
  });
  const RedactedParent = schema("redacted_parent_schema", {
    id: t.id(),
    api_key: t.string({ redact: true, nullable: true }),
    name: t.string({ nullable: true }),
    credential: t.embedsOne(RedactedEmbedded),
    credentials: t.embedsMany(RedactedEmbedded),
  });
  const credentialWith = (
    record: New<typeof RedactedEmbedded>,
    params: Params,
  ) => cast(record, params, ["username", "password"]);

  const messageOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof InvalidChangesetError);
      return error.message;
    }
    assert.fail("expected an InvalidChangesetError");
  };

  test("redacts fields marked redact: true in nested embeds", () => {
    const params = {
      api_key: "sk-live-123",
      name: "acme",
      credential: { username: "one", password: "one-secret" },
      credentials: [
        { username: "two", password: "two-secret" },
        { username: "three", password: "three-secret" },
      ],
    };
    const cs = cast(RedactedParent.new(), params, ["api_key", "name"])
      .castEmbed("credential", { with: credentialWith })
      .castEmbed("credentials", { with: credentialWith })
      .validateLength("name", { min: 10 });

    const message = messageOf(() => cs.applyActionOrThrow("insert"));
    assert.match(message, /\*\*redacted\*\*/);
    for (const secret of [
      "sk-live-123",
      "one-secret",
      "two-secret",
      "three-secret",
    ])
      assert.doesNotMatch(message, new RegExp(secret));
    assert.match(message, /acme/);
    assert.match(message, /username: "two"/);
  });

  test("redacts params of embeds_many given as an indexed map", () => {
    const params = {
      name: "acme",
      credentials: { 0: { username: "two", password: "two-secret" } },
    };
    const cs = cast(RedactedParent.new(), params, ["name"])
      .castEmbed("credentials", { with: credentialWith })
      .validateLength("name", { min: 10 });

    const message = messageOf(() => cs.applyActionOrThrow("insert"));
    assert.doesNotMatch(message, /two-secret/);
    assert.match(message, /username: "two"/);
  });

  test("the message gives the errors of embeds by path", () => {
    // Not in Ecto, whose message gives only the parent's errors.
    const message = messageOf(() =>
      cast(
        newAuthor(),
        { profile: {}, posts: [{ title: "fine" }, { title: "x" }] },
        [],
      )
        .castEmbed("profile")
        .castEmbed("posts")
        .applyActionOrThrow("insert"),
    );
    assert.match(
      message,
      /changeset is invalid: profile\.name: can't be blank, posts\[1\]\.title: should be at least %\{count\} character\(s\)\n/,
    );
    assert.match(
      message,
      /Applied changes\n\n {4}\{ posts: \[\{ title: "fine" \}, \{ title: "x" \}\], profile: \{\} \}/,
    );
  });
});

describe("embed types", () => {
  test("changes, embeds and errors are typed by the embedded schema", () => {
    const cs = change(Author.new());
    type _change = Expect<
      Equal<
        ReturnType<typeof cs.getChange<"posts">>,
        readonly Changeset<PostRecord>[] | undefined
      >
    >;
    type _plain = Expect<
      Equal<ReturnType<typeof cs.getChange<"name">>, string | null | undefined>
    >;
    const profile = cs.getEmbed("profile");
    type _embed = Expect<
      Equal<typeof profile, Changeset<ProfileRecord> | null>
    >;
    const record = cs.getEmbed("profile", "record");
    type _record = Expect<Equal<typeof record, ProfileRecord | null>>;
    const errors = cs.traverseErrors();
    type _errors = Expect<
      Equal<
        typeof errors.posts,
        string[] | TraversedErrors<PostRecord, string>[] | undefined
      >
    >;
    assert.equal(profile, null);
    assert.equal(record, null);
    assert.deepEqual(errors, {});
  });

  test("an inserted record's embeds have their ids", () => {
    type I = Inserted<AuthorRecord>;
    type _one = Expect<Equal<NonNullable<I["profile"]>["id"], string>>;
    type _many = Expect<Equal<I["posts"][number]["id"], string>>;
    type _plain = Expect<Equal<I["id"], number>>;
  });

  test("misuse does not typecheck", () => {
    const cs = change(Author.new());
    assert.throws(() =>
      // @ts-expect-error name is not an embed
      cs.putEmbed("name", "x"),
    );
    assert.throws(() =>
      // @ts-expect-error update is only for t.embedsOne
      t.embedsMany(Post, { onReplace: "update" }),
    );
    // @ts-expect-error an embedsMany takes a list
    cs.putEmbed("posts", Post.new()).applyChanges;
  });
});
