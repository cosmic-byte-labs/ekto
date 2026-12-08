import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  CompiledQuery,
  DummyDriver,
  type Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from "kysely";
import type { QueryEvent } from "./adapter.ts";
import {
  association,
  associations,
  autoJoin,
  belongsTo,
  buildAssoc,
  customPreload,
  hasMany,
  hasOne,
  manyToMany,
  type Preloaded,
  type PreloadLoaderResult,
} from "./association.ts";
import { type KyselyDB, postgres } from "./postgres/index.ts";
import { connectPg, skipWithoutPg } from "./postgres.test-helper.ts";
import { joinAssoc, queries } from "./query.ts";
import { createRepo, type Repo } from "./repo.ts";
import {
  type AnyField,
  getMeta,
  type Infer,
  load,
  schema,
  t,
} from "./schema.ts";
import { sqlite } from "./sqlite/index.ts";
import type { Equal, Expect } from "./type-test.test-helper.ts";

class User extends schema("pl_users", { id: t.id(), email: t.string() }) {
  static associations = {
    posts: hasMany(() => Post, { foreignKey: "author_id" }),
    profile: hasOne(() => Profile, { foreignKey: "user_id" }),
  };
}

class Post extends schema("pl_posts", {
  id: t.id(),
  title: t.string(),
  author_id: t.integer({ nullable: true }),
}) {
  static associations = {
    author: belongsTo(() => User),
    comments: hasMany(() => Comment, { foreignKey: "post_id" }),
    tags: manyToMany(() => Tag, {
      joinThrough: "pl_posts_tags",
      joinKeys: { post_id: "id", tag_id: "id" },
    }),
  };
}

class Comment extends schema("pl_comments", {
  id: t.id(),
  body: t.string(),
  post_id: t.integer(),
}) {
  static associations = {
    post: belongsTo(() => Post, { foreignKey: "post_id" }),
  };
}

const Profile = schema("pl_profiles", { id: t.id(), user_id: t.integer() });
const Tag = schema("pl_tags", { id: t.id(), name: t.string() });

/** Posts and tags with virtual fields, which a preload query may select. */
const Scored = schema("pl_posts", {
  id: t.id(),
  title: t.string(),
  author_id: t.integer({ nullable: true }),
  shout: t.string({ virtual: true }),
  first: t.boolean({ virtual: true }),
});
const Marked = schema("pl_tags", {
  id: t.id(),
  name: t.string(),
  first: t.boolean({ virtual: true }),
});

class Author extends schema("pl_users", { id: t.id(), email: t.string() }) {
  static associations = {
    posts: hasMany(() => Scored, { foreignKey: "author_id" }),
  };
}

class Tagged extends schema("pl_posts", { id: t.id(), title: t.string() }) {
  static associations = {
    tags: manyToMany(() => Marked, {
      joinThrough: "pl_posts_tags",
      joinKeys: { post_id: "id", tag_id: "id" },
    }),
  };
}

/** Associations with conditions and an order, over the same tables. */
class Picky extends schema("pl_users", { id: t.id(), email: t.string() }) {
  static associations = {
    posts: hasMany(() => PickyPost, {
      foreignKey: "author_id",
      where: { title: { in: ["a1", "a2", "p1"] }, author_id: { not: null } },
      preloadOrder: { title: "desc", id: "asc" },
    }),
    drafts: hasMany(() => PickyPost, {
      foreignKey: "author_id",
      where: { title: null },
    }),
    profile: hasOne(() => Profile, {
      foreignKey: "user_id",
      where: { id: 0 },
    }),
  };
}

class PickyPost extends schema("pl_posts", {
  id: t.id(),
  title: t.string(),
  author_id: t.integer({ nullable: true }),
}) {
  static associations = {
    author: belongsTo(() => Picky, {
      foreignKey: "author_id",
      where: { email: { in: ["ann@x", "u1@x"] } },
    }),
    tags: manyToMany(() => Tag, {
      joinThrough: "pl_posts_tags",
      joinKeys: { post_id: "id", tag_id: "id" },
      where: { name: { in: ["blue", "t1"] } },
      preloadOrder: { name: "asc" },
    }),
  };
}

/** Associations through other associations, over the same tables. */
class Reader extends schema("pl_users", { id: t.id(), email: t.string() }) {
  static associations = {
    posts: hasMany(() => Thread, {
      foreignKey: "author_id",
      preloadOrder: { id: "asc" },
    }),
    profile: hasOne(() => Profile, { foreignKey: "user_id" }),
    comments: hasMany(() => Reply, { through: ["posts", "comments"] }),
    tags: hasMany(() => Tag, { through: ["posts", "tags"] }),
    // Through a through association, back to the users.
    commented: hasMany(() => Reader, {
      through: ["comments", "post", "author"],
    }),
    firstComment: hasOne(() => Reply, { through: ["posts", "comments"] }),
  };
}

class Thread extends schema("pl_posts", {
  id: t.id(),
  title: t.string(),
  author_id: t.integer({ nullable: true }),
}) {
  static associations = {
    author: belongsTo(() => Reader),
    comments: hasMany(() => Reply, {
      foreignKey: "post_id",
      preloadOrder: { id: "asc" },
    }),
    tags: manyToMany(() => Tag, {
      joinThrough: "pl_posts_tags",
      joinKeys: { post_id: "id", tag_id: "id" },
      preloadOrder: { name: "asc" },
    }),
    profile: hasOne(() => Profile, { through: ["author", "profile"] }),
  };
}

class Reply extends schema("pl_comments", {
  id: t.id(),
  body: t.string(),
  post_id: t.integer(),
}) {
  static associations = {
    post: belongsTo(() => Thread, { foreignKey: "post_id" }),
    author: hasOne(() => Reader, { through: ["post", "author"] }),
  };
}

/**
 * Through associations are preloaded by the associations they go through,
 * for the given Repo, with the data of the tests below.
 */
async function preloadsThrough(Repo: Repo<DB>, events: QueryEvent[]) {
  const readers = await Repo.all(
    Reader,
    sql`SELECT * FROM pl_users ORDER BY id`,
  );
  events.length = 0;
  const loaded = await Repo.preload(readers, ["comments", "tags"]);
  // posts, their comments and their tags: the posts are loaded once.
  assert.equal(events.length, 3);
  const [ann, bob, cy] = loaded;
  assert.deepEqual(
    loaded.map((r) => r.comments.map((c) => c.body)),
    [["c1", "c2"], ["c3"], []],
  );
  // Each record once, in the order it is reached.
  assert.deepEqual(
    loaded.map((r) => r.tags.map((t) => t.name)),
    [["blue", "red"], ["blue"], []],
  );
  type _comments = Expect<
    Equal<(typeof loaded)[number]["comments"], Infer<typeof Reply>[]>
  >;
  // The associations on the way are loaded too.
  const posts = (ann as unknown as { posts: { comments: object[] }[] }).posts;
  assert.deepEqual(
    posts.map((p) => p.comments.length),
    [2, 0],
  );
  assert.equal(posts[0]?.comments[0], ann?.comments[0]);
  assert.equal(getMeta(ann?.comments[0] as object)?.schema, Reply);
  assert.ok(cy);

  // hasOne: the first record reached, or null; and belongsTo on the way.
  const first = await Repo.preload(readers, "firstComment");
  assert.deepEqual(
    first.map((r) => r.firstComment?.body ?? null),
    ["c1", "c3", null],
  );
  type _first = Expect<
    Equal<(typeof first)[number]["firstComment"], Infer<typeof Reply> | null>
  >;
  const replies = await Repo.all(
    Reply,
    sql`SELECT * FROM pl_comments ORDER BY id`,
  );
  const authored = await Repo.preload(replies, "author");
  assert.deepEqual(
    authored.map((r) => r.author?.email),
    ["ann@x", "ann@x", "bob@x"],
  );

  // Through a through association, with nested preloads at the end and a
  // query of its own for an association on the way.
  events.length = 0;
  const deep = await Repo.preload(readers, {
    commented: "profile",
    posts: (q) => q.where("title", "!=", "a1"),
  });
  assert.deepEqual(
    deep.map((r) => r.commented.map((u) => [u.email, u.profile?.user_id])),
    [[], [["bob@x", bob?.id]], []],
  );
  // posts, comments, post, author, profile.
  assert.equal(events.length, 5);
  assert.deepEqual(
    (deep as unknown as { comments: { body: string }[] }[]).map((r) =>
      r.comments.map((c) => c.body),
    ),
    [[], ["c3"], []],
    "the through association it goes through is set too, from the refined posts",
  );

  // In the preloads of a query.
  const queried = await Repo.all(
    queries<DB>().from(Reader, { preload: "tags" }).orderBy("pl_users.id"),
  );
  assert.deepEqual(
    queried.map((r) => r.tags.length),
    [2, 1, 0],
  );
}

/**
 * The `where` and `preloadOrder` of associations apply to preloads and to
 * `Repo.assoc`, for the given Repo, whose first user has posts.
 */
async function appliesWhereAndOrder(
  Repo: Repo<DB>,
  queries: QueryEvent[],
): Promise<void> {
  const users = await Repo.all(
    Picky,
    Repo.kysely.selectFrom("pl_users").selectAll().orderBy("id").limit(2),
  );
  const all = await Repo.all(
    PickyPost,
    Repo.kysely.selectFrom("pl_posts").selectAll().orderBy("id"),
  );
  const allowed = ["a1", "a2", "p1"];
  const expected = (id: number, compare: (a: string, b: string) => number) =>
    all
      .filter((post) => post.author_id === id && allowed.includes(post.title))
      .map((post) => post.title)
      .sort(compare);

  queries.length = 0;
  const loaded = await Repo.preload(users, ["posts", "drafts", "profile"], {
    inParallel: false,
  });
  assert.deepEqual(
    loaded.map((user) => user.posts.map((post) => post.title)),
    users.map((user) => expected(user.id, (a, b) => b.localeCompare(a))),
    "has many: filtered by the where, in the preload order",
  );
  assert.ok((loaded[0]?.posts.length ?? 0) > 0);
  assert.match(
    queries[0]?.sql ?? "",
    /"pl_posts"\."author_id" is not null order by "pl_posts"\."title" desc, "pl_posts"\."id" asc$/,
  );
  assert.deepEqual(
    loaded.map((user) => [user.drafts, user.profile]),
    users.map(() => [[], null]),
    "IS NULL and = conditions",
  );

  queries.length = 0;
  const [own] = await Repo.preload(users, {
    posts: (q) => q.orderBy("title", "asc"),
  });
  assert.deepEqual(
    own?.posts.map((post) => post.title),
    expected(own?.id ?? 0, (a, b) => a.localeCompare(b)),
    "the order of the preload's query replaces the preload order",
  );
  assert.doesNotMatch(queries[0]?.sql ?? "", /desc/);

  const [first] = users;
  assert.ok(first);
  const viaAssoc = await Repo.all(Repo.assoc(first, "posts"));
  assert.deepEqual(
    viaAssoc.map((post) => post.title).sort(),
    expected(first.id, (a, b) => a.localeCompare(b)),
    "Repo.assoc applies the where",
  );

  const posts = await Repo.preload(all, ["author", "tags"]);
  assert.deepEqual(
    posts.map((post) => post.author?.email ?? null),
    all.map((post) => (post.author_id === 1 ? users[0]?.email : null)),
    "belongs to: a record that does not meet the where is not loaded",
  );
  const names = posts.flatMap((post) => post.tags.map((tag) => tag.name));
  const unfiltered = (await Repo.preload(await Repo.all(Post), "tags")).flatMap(
    (post) => post.tags,
  );
  assert.ok(names.length > 0 && names.length < unfiltered.length);
  assert.ok(
    names.every((name) => name === "blue" || name === "t1"),
    "many to many: filtered by the where",
  );
}

/**
 * A preload query sets the virtual fields it selects, loaded with their
 * types (SQLite gives 0 and 1 for a boolean), for the given Repo.
 */
async function setsVirtualFields(
  Repo: Repo<DB>,
  queries: QueryEvent[],
): Promise<void> {
  const authors = await Repo.all(
    Author,
    Repo.kysely.selectFrom("pl_users").selectAll().orderBy("id").limit(1),
  );
  queries.length = 0;
  const [author] = await Repo.preload(authors, {
    posts: (q) =>
      q
        .select((eb) => [
          eb.fn<string>("upper", ["title"]).as("shout"),
          sql<boolean>`pl_posts.id = 1`.as("first"),
        ])
        .orderBy("pl_posts.id"),
  });
  assert.equal(author?.posts[0]?.first, true);
  assert.deepEqual(
    author?.posts.map((post) => [post.shout, post.first]),
    author?.posts.map((post) => [post.title.toUpperCase(), post.id === 1]),
  );
  assert.match(
    queries[0]?.sql ?? "",
    /^select "pl_posts"\."id", "pl_posts"\."title", "pl_posts"\."author_id", /,
    "the query selects the schema's persisted fields, not *",
  );

  const [post] = await Repo.preload(
    await Repo.all(
      Tagged,
      Repo.kysely
        .selectFrom("pl_posts")
        .select(["id", "title"])
        .orderBy("id")
        .limit(1),
    ),
    {
      tags: (q) =>
        q
          .select(sql<boolean>`pl_tags.id = 1`.as("first"))
          .orderBy("pl_tags.id"),
    },
  );
  assert.equal(post?.tags[0]?.first, true, "many to many");
  assert.deepEqual(
    post?.tags.map((tag) => tag.first),
    post?.tags.map((tag) => tag.id === 1),
  );

  const [plain] = await Repo.preload(authors, "posts");
  assert.equal(
    plain?.posts[0]?.shout,
    null,
    "a virtual field the query does not select keeps its default",
  );
}

type DB = KyselyDB<
  [typeof User, typeof Post, typeof Comment, typeof Profile, typeof Tag]
>;

/** A preload refinement whose query takes 300ms (Postgres). */
// biome-ignore lint/suspicious/noExplicitAny: any query
const sleepy = <Q extends { where(expression: any): Q }>(query: Q): Q =>
  query.where(sql<boolean>`(SELECT true FROM pg_sleep(0.3))`);

/** A Repo whose queries compile but never run, to check their SQL. */
function dummyRepo(): Repo<DB> {
  return createRepo<DB>({
    adapter: {
      ...postgres(),
      connect: () => ({
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      }),
    },
  });
}

describe("Repo.assoc queries", () => {
  const Repo = dummyRepo();
  const post = load(Post, { id: 1, title: "a", author_id: 7 });
  const other = load(Post, { id: 2, title: "b", author_id: null });

  test("filter the related table by the owner keys (Ecto.assoc)", () => {
    assert.deepEqual(Repo.toSql(Repo.assoc(post, "comments")), {
      sql: 'select "pl_comments"."id", "pl_comments"."body", "pl_comments"."post_id" from "pl_comments" where "pl_comments"."post_id" = $1',
      params: [1],
    });

    const authors = Repo.toSql(Repo.assoc([post, other, post], "author"));
    assert.equal(
      authors.sql,
      'select "pl_users"."id", "pl_users"."email" from "pl_users" where "pl_users"."id" = $1',
      "null keys are skipped and keys are unique",
    );

    const both = Repo.toSql(Repo.assoc([post, other], "comments"));
    assert.match(
      both.sql,
      /"pl_comments"."post_id" = any\(\$1\)/,
      "several keys are one array parameter on Postgres",
    );
    assert.deepEqual(both.params, [[1, 2]]);
  });

  test("join the join table for many to many", () => {
    const tags = Repo.toSql(Repo.assoc([post, other], "tags"));
    assert.equal(
      tags.sql,
      'select "pl_tags"."id", "pl_tags"."name" from "pl_tags" ' +
        'inner join "pl_posts_tags" on "pl_posts_tags"."tag_id" = "pl_tags"."id" ' +
        'where "pl_posts_tags"."post_id" = any($1)',
    );
    assert.match(
      Repo.toSql(Repo.assoc(post, "tags")).sql,
      /where "pl_posts_tags"\."post_id" = \$1$/,
      "one key is compared with =",
    );
  });

  test("add the conditions of the association's where", () => {
    const user = load(Picky, { id: 1, email: "a" });
    assert.deepEqual(Repo.toSql(Repo.assoc(user, "posts")), {
      sql:
        'select "pl_posts"."id", "pl_posts"."title", "pl_posts"."author_id" from "pl_posts" ' +
        'where "pl_posts"."author_id" = $1 and "pl_posts"."title" = any($2) ' +
        'and "pl_posts"."author_id" is not null',
      params: [1, ["a1", "a2", "p1"]],
    });
    assert.match(
      Repo.toSql(Repo.assoc(user, "drafts")).sql,
      /where "pl_posts"\."author_id" = \$1 and "pl_posts"\."title" is null$/,
    );
    assert.deepEqual(Repo.toSql(Repo.assoc(user, "profile")).params, [1, 0]);
    const picky = load(PickyPost, { id: 5, title: "x", author_id: 1 });
    assert.deepEqual(Repo.toSql(Repo.assoc(picky, "tags")), {
      sql:
        'select "pl_tags"."id", "pl_tags"."name" from "pl_tags" ' +
        'inner join "pl_posts_tags" on "pl_posts_tags"."tag_id" = "pl_tags"."id" ' +
        'where "pl_posts_tags"."post_id" = $1 and "pl_tags"."name" = any($2)',
      params: [5, ["blue", "t1"]],
    });
  });

  test("match nothing when no record has a key", () => {
    assert.equal(
      Repo.toSql(Repo.assoc(other, "author")).sql,
      'select "pl_users"."id", "pl_users"."email" from "pl_users" where false',
    );
  });

  test("reject null, empty lists and mixed schemas", () => {
    assert.throws(
      () => Repo.assoc(null as never, "author"),
      /cannot retrieve association author for null/,
    );
    assert.throws(
      () => Repo.assoc([] as (typeof post)[], "author"),
      /cannot retrieve association author for empty list/,
    );
    assert.throws(
      () =>
        Repo.assoc(
          [post, load(User, { id: 1, email: "x" })] as never,
          "author",
        ),
      /expected a homogeneous list containing records of the same schema, got: pl_posts and pl_users/,
    );
    assert.throws(
      () => Repo.assoc({ id: 1 } as never, "author"),
      /associations need records created by a schema/,
    );
  });
});

describe("Repo.preload spec errors", () => {
  const Repo = dummyRepo();
  const post = load(Post, { id: 1, title: "a", author_id: null });

  test("rejects invalid specs and conflicting queries", async () => {
    await assert.rejects(
      Repo.preload(post, 1 as never),
      /invalid preload 1 in 1; preload expects an association name/,
    );
    await assert.rejects(
      Repo.preload(post, { comments: false } as never),
      /invalid preload false/,
    );
    await assert.rejects(
      Repo.preload(post, "nope" as never),
      /schema pl_posts does not have association "nope"/,
    );
    await assert.rejects(
      Repo.preload(post, [{ comments: (q) => q }, { comments: (q) => q }]),
      /cannot preload comments as it has been supplied more than once with different queries/,
    );
    await assert.rejects(
      Repo.preload(post, { comments: (() => "x") as never }),
      /the preload query for comments must return a Kysely select query/,
    );
  });

  test("skips associations whose value is undefined", async () => {
    const post = load(Post, { id: 1, title: "a", author_id: null });
    const flag = false as boolean;
    const loaded = await Repo.preload(post, {
      author: flag ? true : undefined,
      comments: undefined,
    });
    assert.deepEqual({ ...loaded }, { ...post }, "nothing is loaded");
    type _maybe = Expect<
      Equal<(typeof loaded)["author"], Infer<typeof User> | null | undefined>
    >;
    type _never = Expect<
      Equal<"comments" extends keyof typeof loaded ? true : false, false>
    >;

    type Mixed = Preloaded<
      typeof Post,
      { author: true; comments: "post" | undefined }
    >;
    type _always = Expect<Equal<Mixed["author"], Infer<typeof User> | null>>;
    type _nested = Expect<
      Equal<Mixed["comments"], Preloaded<typeof Comment, "post">[] | undefined>
    >;
  });

  test("merges the types of loaded and preloaded associations", () => {
    type P = Infer<typeof Post>;
    type C = Infer<typeof Comment>;
    type U = Infer<typeof User>;
    const typed = async (
      plain: P,
      withComments: P & { comments: C[] },
      withPosted: P & { comments: (C & { post: P | null })[]; author: U },
    ) => {
      const fresh = await Repo.preload(plain, "comments");
      type _fresh = Expect<Equal<typeof fresh, P & { comments: C[] }>>;

      // Comments with their post, into a post with comments.
      const nested = await Repo.preload(withComments, { comments: "post" });
      type _nested = Expect<
        Equal<(typeof nested)["comments"], Preloaded<typeof Comment, "post">[]>
      >;
      const titles: string[] = nested.comments.map((c) => c.post?.title ?? "");

      // What is loaded more deeply is kept.
      const kept = await Repo.preload([withPosted], ["comments", "author"]);
      type _kept = Expect<
        Equal<
          NonNullable<(typeof kept)[0]>["comments"],
          (C & { post: P | null })[]
        >
      >;
      type _one = Expect<Equal<NonNullable<(typeof kept)[0]>["author"], U>>;

      // Both sides add to the records of an association.
      const both = await Repo.preload(withPosted, {
        comments: { post: "author" },
        author: "posts",
      });
      const email: string | undefined =
        both.comments[0]?.post?.author?.email ?? both.author?.posts[0]?.title;
      type _nullable = Expect<
        Equal<null extends (typeof both)["author"] ? true : false, true>
      >;

      // A forced preload replaces what was loaded.
      const forced = await Repo.preload(withPosted, "comments", {
        force: true,
      });
      type _forced = Expect<Equal<(typeof forced)["comments"], C[]>>;
      return [titles, email];
    };
    assert.ok(typed);
  });

  test("returns null and empty lists as they are, without queries", async () => {
    assert.equal(await Repo.preload(null, "author"), null);
    assert.deepEqual(await Repo.preload([] as (typeof post)[], "author"), []);
    assert.deepEqual(await Repo.preload([null], "author" as never), [null]);
  });
});

describe("through associations", () => {
  const Repo = dummyRepo();
  const reader = load(Reader, { id: 1, email: "a@x" });

  test("are only preloaded, with the queries of their associations", async () => {
    assert.throws(
      () => Repo.assoc(reader, "comments"),
      /cannot build a query of the association comments of pl_users, which goes through posts, comments: a through association is only preloaded/,
    );
    assert.throws(
      () => buildAssoc(reader, "comments"),
      /cannot build a record of the association comments/,
    );
    assert.throws(
      () => queries<DB>().from(Reader).$call(joinAssoc("comments")),
      /cannot join the association comments/,
    );
    assert.throws(
      () =>
        Repo.toSql(
          queries<DB>().from(Reader, { preload: { comments: autoJoin() } }),
        ),
      /cannot preload with a join the association comments/,
    );
    await assert.rejects(
      Repo.preload(reader, { comments: (q) => q }),
      /cannot preload with a query of its own the association comments/,
    );
    await assert.rejects(
      Repo.preload(reader, { comments: customPreload(async () => []) }),
      /cannot preload with a loader of its own the association comments/,
    );
  });

  test("reject options and paths that lead nowhere", async () => {
    assert.throws(
      () => hasMany(() => Tag, { through: ["posts"] as never }),
      /hasMany expects through to be the names of two or more associations/,
    );
    assert.throws(
      () =>
        hasOne(() => Tag, {
          through: ["posts", "tags"],
          foreignKey: "x",
        } as never),
      /hasOne with the through option takes no other option, got: foreignKey/,
    );
    class Lost extends schema("pl_users", { id: t.id() }) {
      static associations = {
        tags: hasMany(() => Tag, { through: ["nope", "tags"] }),
      };
    }
    assert.throws(
      () => association(Lost, "tags"),
      /schema pl_users does not have the association nope used by association tags/,
    );
    class Loop extends schema("pl_users", { id: t.id() }) {
      static associations = {
        a: hasMany(() => Tag, { through: ["b", "tags"] }),
        b: hasMany(() => Tag, { through: ["a", "tags"] }),
      };
    }
    assert.throws(
      () => association(Loop, "a"),
      /the through associations a, b of schema pl_users go through each other/,
    );
    class Astray extends schema("pl_users", { id: t.id() }) {
      static associations = {
        posts: hasMany(() => Post, { foreignKey: "author_id" }),
        missing: hasMany(() => Tag, { through: ["posts", "nope"] }),
        wrong: hasMany(() => Tag, { through: ["posts", "comments"] }),
      };
    }
    const astray = load(Astray, { id: 1 });
    await assert.rejects(
      Repo.preload(astray, "missing"),
      /schema pl_posts does not have the association nope used by the through association missing of pl_users/,
    );
    await assert.rejects(
      Repo.preload(astray, "wrong"),
      /the through association wrong of pl_users goes through posts, comments to pl_comments, which is not its related schema pl_tags/,
    );
    // The keys of a through association are those of its first association.
    const reflection = association(Reader, "comments");
    assert.deepEqual(
      [reflection.ownerKey, reflection.relatedKey, reflection.through],
      ["id", "author_id", ["posts", "comments"]],
    );
    assert.deepEqual(
      [...associations(Reader).keys()],
      ["posts", "profile", "comments", "tags", "commented", "firstComment"],
    );
  });
});

describe("customPreload", () => {
  // The loaders give the records; no query runs.
  const Repo = dummyRepo();
  const user = (id: number) => load(User, { id, email: `u${id}@x` });
  const post = (id: number, author_id: number | null) =>
    load(Post, { id, title: `p${id}`, author_id });
  const comment = (id: number, post_id: number) =>
    load(Comment, { id, body: `c${id}`, post_id });
  const tag = (id: number) => load(Tag, { id, name: `t${id}` });

  test("loads hasMany records by their foreign key, in the loader's order", async () => {
    const calls: (readonly number[])[] = [];
    const users = await Repo.preload([user(1), user(2), user(1), user(3)], {
      posts: customPreload(async (ids: readonly number[]) => {
        calls.push(ids);
        return [post(12, 1), post(20, 2), post(11, 1)];
      }),
    });
    assert.deepEqual(calls, [[1, 2, 3]], "once, with the distinct keys");
    assert.deepEqual(
      users.map((u) => u.posts.map((p) => p.id)),
      [[12, 11], [20], [12, 11], []],
    );
    type _posts = Expect<
      Equal<(typeof users)[number]["posts"], Infer<typeof Post>[]>
    >;
  });

  test("loads belongsTo and hasOne records, and is not called without keys", async () => {
    let calls = 0;
    const author = customPreload((ids: readonly number[]) => {
      calls++;
      // A loader may return its records without a promise.
      return ids.map(user);
    });
    const posts = await Repo.preload([post(1, 7), post(2, null), post(3, 7)], {
      author,
    });
    assert.deepEqual(
      posts.map((p) => p.author?.email ?? null),
      ["u7@x", null, "u7@x"],
    );
    assert.equal(calls, 1);
    const orphan = await Repo.preload(post(4, null), { author });
    assert.equal(orphan.author, null);
    assert.equal(calls, 1, "no record has a key");
    // Loaded associations are kept unless forced.
    await Repo.preload(posts, { author });
    assert.equal(calls, 1);
    await Repo.preload(posts, { author }, { force: true });
    assert.equal(calls, 2);

    // hasOne: as with a query, the last record wins.
    const [first] = await Repo.preload([user(1)], {
      profile: customPreload(async () => [
        load(Profile, { id: 1, user_id: 1 }),
        load(Profile, { id: 2, user_id: 1 }),
      ]),
    });
    assert.equal(first?.profile?.id, 2);
  });

  test("a many-to-many loader returns [ownerKey, record] pairs", async () => {
    const posts = await Repo.preload([post(1, null), post(2, null)], {
      tags: customPreload(
        async (ids: readonly number[]) =>
          [
            [ids[1], tag(5)],
            [ids[0], tag(6)],
            [ids[1], tag(6)],
          ] as const,
      ),
    });
    assert.deepEqual(
      posts.map((p) => p.tags.map((t) => t.name)),
      [["t6"], ["t5", "t6"]],
    );
    type _tags = Expect<
      Equal<(typeof posts)[number]["tags"], Infer<typeof Tag>[]>
    >;
    type _pairs = Expect<
      Equal<
        PreloadLoaderResult<typeof Post, "tags">,
        readonly (readonly [ownerKey: unknown, record: Infer<typeof Tag>])[]
      >
    >;
    type _records = Expect<
      Equal<
        PreloadLoaderResult<typeof Post, "comments">,
        readonly Infer<typeof Comment>[]
      >
    >;
    await assert.rejects(
      Repo.preload(post(1, null), {
        tags: customPreload(async () => [tag(5)]),
      } as never),
      /the customPreload loader of tags must return an array of \[ownerKey, record\] pairs, as the association is many-to-many, got an item/,
    );
    await assert.rejects(
      Repo.preload(post(1, null), {
        tags: customPreload(async () => [[null, tag(5)]] as const),
      }),
      /returned a pair without an owner key/,
    );
  });

  test("nested preloads load into the returned records", async () => {
    const users = await Repo.preload([user(1), user(2)], {
      posts: customPreload(async () => [post(10, 1), post(20, 2)], {
        comments: customPreload(async (ids: readonly number[]) =>
          ids.map((id) => comment(id + 1, id)),
        ),
      }),
    });
    assert.deepEqual(
      users.map((u) => u.posts.map((p) => p.comments.map((c) => c.id))),
      [[[11]], [[21]]],
    );
    type _comments = Expect<
      Equal<
        (typeof users)[number]["posts"][number]["comments"],
        Infer<typeof Comment>[]
      >
    >;
    // What is not a record of a schema cannot be preloaded into.
    await assert.rejects(
      Repo.preload(user(1), {
        posts: customPreload(
          async () => [{ id: 1, title: "x", author_id: 1 }],
          { comments: customPreload(async () => []) },
        ),
      }),
      TypeError,
    );
  });

  test("rejects what is not a loader or not its result", async () => {
    assert.throws(
      () => customPreload("posts" as never),
      /customPreload expects a function that loads the related records, got: 'posts'/,
    );
    await assert.rejects(
      Repo.preload(user(1), {
        posts: customPreload(async () => "nope"),
      } as never),
      /the customPreload loader of posts must return an array of pl_posts records, got: 'nope'/,
    );
    await assert.rejects(
      Repo.preload(user(1), {
        posts: customPreload(async () => [1]),
      } as never),
      /must return an array of pl_posts records, got an item: 1/,
    );
    await assert.rejects(
      Repo.preload(user(1), {
        posts: customPreload(async () => [{ id: 1, title: "x" }]),
      } as never),
      /returned a record without author_id, the key its owner is found by/,
    );
    await assert.rejects(
      Repo.preload(user(1), [
        { posts: customPreload(async () => []) },
        { posts: (q) => q },
      ]),
      /cannot preload posts both with a loader of its own \(customPreload\) and with a query/,
    );
    await assert.rejects(
      Repo.preload(user(1), [
        { posts: customPreload(async () => []) },
        { posts: customPreload(async () => []) },
      ]),
      /supplied more than once with different loaders/,
    );
    // An error of the loader is the error of the preload.
    await assert.rejects(
      Repo.preload(user(1), {
        posts: customPreload(async () => {
          throw new Error("cache is down");
        }),
      }),
      /cache is down/,
    );
  });
});

// As Ecto migrations would create them.
const DDL = `
  DROP TABLE IF EXISTS pl_posts_tags, pl_tags, pl_comments, pl_profiles, pl_posts, pl_users;
  CREATE TABLE pl_users (id bigserial PRIMARY KEY, email text NOT NULL);
  CREATE TABLE pl_posts (
    id bigserial PRIMARY KEY,
    title text NOT NULL,
    author_id bigint REFERENCES pl_users (id)
  );
  CREATE TABLE pl_comments (
    id bigserial PRIMARY KEY,
    body text NOT NULL,
    post_id bigint NOT NULL REFERENCES pl_posts (id)
  );
  CREATE TABLE pl_profiles (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES pl_users (id)
  );
  CREATE TABLE pl_tags (id bigserial PRIMARY KEY, name text NOT NULL);
  CREATE TABLE pl_posts_tags (
    post_id bigint NOT NULL REFERENCES pl_posts (id),
    tag_id bigint NOT NULL REFERENCES pl_tags (id)
  );
`;

describe("Repo.preload on Postgres", { skip: skipWithoutPg }, () => {
  let db: Kysely<DB>;
  let Repo: Repo<DB>;
  let queries: QueryEvent[] = [];

  const raw = (text: string) => db.executeQuery(CompiledQuery.raw(text));

  before(async () => {
    Repo = connectPg<DB>({ onQuery: (event) => queries.push(event) });
    db = Repo.kysely;
    await raw(DDL);
  });

  after(async () => {
    await raw(
      "DROP TABLE IF EXISTS pl_posts_tags, pl_tags, pl_comments, pl_profiles, pl_posts, pl_users",
    );
    await Repo.stop();
  });

  beforeEach(async () => {
    await raw(
      "TRUNCATE pl_posts_tags, pl_tags, pl_comments, pl_profiles, pl_posts, pl_users RESTART IDENTITY",
    );
    await raw(`
      INSERT INTO pl_users (email) VALUES ('ann@x'), ('bob@x'), ('cid@x');
      INSERT INTO pl_posts (title, author_id) VALUES ('a1', 1), ('a2', 1), ('b1', 2), ('orphan', NULL);
      INSERT INTO pl_comments (body, post_id) VALUES ('c1', 1), ('c2', 1), ('c3', 3);
      INSERT INTO pl_profiles (user_id) VALUES (2);
      INSERT INTO pl_tags (name) VALUES ('red'), ('blue');
      INSERT INTO pl_posts_tags VALUES (1, 1), (1, 2), (3, 2);
    `);
    queries = [];
  });

  const posts = () =>
    Repo.all(Post, db.selectFrom("pl_posts").selectAll().orderBy("id"));
  const users = () =>
    Repo.all(User, db.selectFrom("pl_users").selectAll().orderBy("id"));

  test("belongsTo: one query for all records; null keys load null", async () => {
    const list = await posts();
    queries = [];
    const loaded = await Repo.preload(list, "author");
    assert.deepEqual(
      loaded.map((p) => p.author?.email ?? null),
      ["ann@x", "ann@x", "bob@x", null],
    );
    assert.equal(queries.length, 1);
    assert.match(queries[0]?.sql ?? "", /"pl_users"."id" = any\(\$1\)/);
    assert.deepEqual(queries[0]?.params, [[1, 2]], "unique keys");

    assert.equal(Object.hasOwn(list[0] as object, "author"), false, "copies");
    assert.equal(getMeta(loaded[0] as object)?.state, "loaded");
    assert.equal(getMeta(loaded[0]?.author as object)?.schema, User);

    type _author = Expect<
      Equal<(typeof loaded)[number]["author"], Infer<typeof User> | null>
    >;
  });

  test("hasMany and hasOne: grouped by owner, [] or null when none", async () => {
    const loaded = await Repo.preload(await users(), ["posts", "profile"]);
    assert.deepEqual(
      loaded.map((u) => u.posts.map((p) => p.title)),
      [["a1", "a2"], ["b1"], []],
    );
    assert.deepEqual(
      loaded.map((u) => u.profile?.id ?? null),
      [null, 1, null],
    );
    assert.equal(queries.length - 1, 2, "one query per association");

    queries = [];
    const one = await Repo.preload(loaded[1] as Infer<typeof User>, "posts", {
      force: true,
    });
    assert.deepEqual(
      one.posts.map((p) => p.title),
      ["b1"],
    );
    assert.match(queries[0]?.sql ?? "", /"pl_posts"."author_id" = \$1/);
  });

  test("manyToMany: through the join table", async () => {
    const loaded = await Repo.preload(await posts(), "tags");
    assert.deepEqual(
      loaded.map((p) => p.tags.map((tag) => tag.name).sort()),
      [["blue", "red"], [], ["blue"], []],
    );
    const [first] = loaded;
    assert.deepEqual(
      Object.keys(first?.tags[0] ?? {}).sort(),
      ["id", "name"],
      "the join key is not part of the record",
    );
  });

  test("nested preloads run once per level", async () => {
    const loaded = await Repo.preload(await users(), {
      posts: { comments: "post", author: true },
    });
    assert.equal(queries.length - 1, 4);
    const [ann] = loaded;
    assert.deepEqual(
      ann?.posts.map((p) => p.comments.map((c) => c.body)),
      [["c1", "c2"], []],
    );
    assert.equal(ann?.posts[0]?.comments[0]?.post?.title, "a1");
    assert.equal(ann?.posts[0]?.author?.email, "ann@x");
    type _nested = Expect<
      Equal<
        NonNullable<typeof ann>["posts"][number]["comments"][number]["post"],
        Infer<typeof Post> | null
      >
    >;
  });

  test("refines the query with a function, and nests with a tuple", async () => {
    const loaded = await Repo.preload(await users(), {
      posts: [
        (q) => q.orderBy("id", "desc"),
        { comments: (q) => q.where("body", "!=", "c2") },
      ],
    });
    assert.deepEqual(
      loaded[0]?.posts.map((p) => [p.title, p.comments.map((c) => c.body)]),
      [
        ["a2", []],
        ["a1", ["c1"]],
      ],
    );
    assert.match(queries[1]?.sql ?? "", /order by "id" desc/);
  });

  test("a refined query sets the virtual fields it selects", async () => {
    await setsVirtualFields(Repo, queries);
  });

  test("associations apply their where and preloadOrder", async () => {
    await appliesWhereAndOrder(Repo, queries);
  });

  test("through associations preload the associations they go through", async () => {
    await preloadsThrough(Repo, queries);
  });

  test("a refined query must keep every column", async () => {
    await assert.rejects(
      Repo.preload(await users(), {
        posts: (q) => q.clearSelect().select("id"),
      }),
      /pl_posts/,
    );
  });

  test("keeps loaded associations unless forced, still running nested preloads", async () => {
    const [post] = await posts();
    const first = await Repo.preload(post as Infer<typeof Post>, "comments");
    // A copy keeping the metadata, with only the first comment loaded.
    const withMeta = Object.assign(
      await Repo.preload(post as Infer<typeof Post>, "comments"),
      { comments: first.comments.slice(0, 1) },
    );

    queries = [];
    const again = await Repo.preload(withMeta, { comments: "post" });
    assert.deepEqual(
      again.comments.map((c) => c.body),
      ["c1"],
      "not reloaded",
    );
    assert.equal(again.comments[0]?.post?.title, "a1", "nested preloaded");
    assert.equal(queries.length, 1, "only the nested query");

    const forced = await Repo.preload(withMeta, "comments", { force: true });
    assert.deepEqual(
      forced.comments.map((c) => c.body),
      ["c1", "c2"],
    );
  });

  test("lists may contain null; mixed schemas are rejected", async () => {
    const [post] = await posts();
    const loaded = await Repo.preload([null, post ?? null], "author");
    assert.equal(loaded[0], null);
    assert.equal(loaded[1]?.author?.email, "ann@x");

    const [user] = await users();
    await assert.rejects(
      Repo.preload([post, user] as never, "author"),
      /expected a homogeneous list containing records of the same schema, got: pl_posts and pl_users/,
    );
  });

  test("Repo.assoc builds a query to refine and run", async () => {
    const [post] = await posts();
    const comments = await Repo.all(
      Repo.assoc(post as Infer<typeof Post>, "comments").orderBy("id", "desc"),
    );
    type _loaded = Expect<Equal<typeof comments, Infer<typeof Comment>[]>>;
    assert.ok(comments.every((c) => getMeta(c)?.schema === Comment));
    assert.deepEqual(
      comments.map((c) => c.body),
      ["c2", "c1"],
    );
    const tags = await Repo.all(Repo.assoc(await posts(), "tags"));
    assert.ok(tags.every((tag) => getMeta(tag)?.schema === Tag));
    assert.deepEqual(
      await Repo.all(Tag, Repo.assoc(await posts(), "tags")),
      tags,
      "it runs with a schema too",
    );
    assert.deepEqual(tags.map((tag) => tag.name).sort(), [
      "blue",
      "blue",
      "red",
    ]);
  });

  test("loads sibling associations concurrently, except in a transaction or with inParallel: false", async () => {
    // Each query waits 300ms in the database.
    const slow = { posts: sleepy, profile: sleepy };
    const timed = async (fn: () => Promise<unknown>) => {
      const start = performance.now();
      await fn();
      return performance.now() - start;
    };
    const [user] = await users();
    assert.ok(user);
    assert.ok((await timed(() => Repo.preload(user, slow))) < 550);
    const inTx = await timed(() =>
      Repo.transact(async (tx) => {
        await tx.preload(user, slow);
        return { ok: true, value: null } as const;
      }),
    );
    assert.ok(inTx >= 600, `ran in turn in a transaction (${inTx}ms)`);
    const inTurn = await timed(() =>
      Repo.preload(user, slow, { inParallel: false }),
    );
    assert.ok(
      inTurn >= 600,
      `ran in turn with inParallel: false (${inTurn}ms)`,
    );
  });

  test("works in a transaction", async () => {
    const result = await Repo.transact(async (tx) => {
      const [post] = await tx.all(Post, db.selectFrom("pl_posts").selectAll());
      const loaded = await tx.preload(post as Infer<typeof Post>, "author");
      return { ok: true, value: loaded.author?.email } as const;
    });
    assert.deepEqual(result, { ok: true, value: "ann@x" });
  });

  test("Preloaded names the record type", async () => {
    const [post] = await Repo.preload(await posts(), { comments: "post" });
    const typed: Preloaded<typeof Post, { comments: "post" }> | undefined =
      post;
    assert.ok(typed);
  });
});

/**
 * Schemas of owners keyed by `key`, with children referring to them, to
 * preload over keys of each column type.
 */
function keyed(name: string, key: (primaryKey: boolean) => AnyField) {
  const Child = schema(`kt_${name}_children`, {
    id: t.id(),
    owner_id: key(false),
  });
  class Owner extends schema(`kt_${name}_owners`, { id: key(true) }) {
    static associations = {
      children: hasMany(() => Child, { foreignKey: "owner_id" }),
    };
  }
  return { Owner, Child };
}

describe("preload keys of each Postgres type", { skip: skipWithoutPg }, () => {
  // biome-ignore lint/suspicious/noExplicitAny: schemas built per key type
  let Repo: Repo<any>;
  let queries: QueryEvent[] = [];

  before(async () => {
    Repo = connectPg({ onQuery: (event) => queries.push(event) });
    await Repo.exec(sql.raw("CREATE EXTENSION IF NOT EXISTS citext"));
    await Repo.exec(sql.raw("DROP TYPE IF EXISTS kt_mood CASCADE"));
    await Repo.exec(sql.raw("CREATE TYPE kt_mood AS ENUM ('a', 'b', 'c')"));
  });

  after(async () => {
    await Repo.exec(sql.raw("DROP TYPE IF EXISTS kt_mood CASCADE"));
    await Repo.stop();
  });

  // The column type, the field of the key and three keys as SQL literals.
  const cases: [string, string, (pk: boolean) => AnyField, string[]][] = [
    ["int4", "integer", (pk) => t.integer({ primaryKey: pk }), ["1", "2", "3"]],
    [
      "bigint",
      "bigint",
      (pk) => t.integer({ primaryKey: pk }),
      ["1", "2", "3"],
    ],
    [
      "uuid",
      "uuid",
      (pk) => t.uuid({ primaryKey: pk }),
      [1, 2, 3].map((n) => `'00000000-0000-4000-8000-00000000000${n}'`),
    ],
    [
      "citext",
      "citext",
      (pk) => t.string({ primaryKey: pk }),
      ["'Ann'", "'Bob'", "'Cid'"],
    ],
    [
      "bytea",
      "bytea",
      (pk) => t.binary({ primaryKey: pk }),
      ["'\\x01'", "'\\x02ff'", "'\\x03'"],
    ],
    [
      "enum",
      "kt_mood",
      (pk) => t.string({ primaryKey: pk }),
      ["'a'", "'b'", "'c'"],
    ],
  ];

  for (const [name, column, key, [k1, k2, k3]] of cases) {
    test(`${name}: several keys are one array, typed by the column`, async () => {
      const { Owner, Child } = keyed(name, key);
      const owners = Owner.source;
      const children = Child.source;
      for (const statement of [
        `DROP TABLE IF EXISTS ${children}, ${owners}`,
        `CREATE TABLE ${owners} (id ${column} PRIMARY KEY)`,
        `CREATE TABLE ${children} (id bigserial PRIMARY KEY, owner_id ${column} NOT NULL)`,
        `INSERT INTO ${owners} VALUES (${k1}), (${k2}), (${k3})`,
        `INSERT INTO ${children} (owner_id) VALUES (${k1}), (${k1}), (${k2})`,
      ]) {
        await Repo.exec(sql.raw(statement));
      }
      try {
        const list = await Repo.all(
          Owner,
          Repo.kysely.selectFrom(owners).selectAll().orderBy("id"),
        );
        queries = [];
        const loaded = (await Repo.preload(
          list,
          "children" as never,
        )) as unknown as {
          children: unknown[];
        }[];
        assert.deepEqual(
          loaded.map((owner) => owner.children.length),
          [2, 1, 0],
        );
        assert.match(queries[0]?.sql ?? "", /"owner_id" = any\(\$1\)$/);
        assert.equal(queries[0]?.params.length, 1);

        const found = await Repo.all(Repo.assoc(list as never, "children"));
        assert.equal(found.length, 3);
      } finally {
        await Repo.exec(sql.raw(`DROP TABLE IF EXISTS ${children}, ${owners}`));
      }
    });
  }

  test("citext keys compare without case, as the column does", async () => {
    const { Owner } = keyed("ci", (pk) => t.string({ primaryKey: pk }));
    await Repo.exec(sql.raw("DROP TABLE IF EXISTS kt_ci_children"));
    await Repo.exec(
      sql.raw(
        "CREATE TABLE kt_ci_children (id bigserial PRIMARY KEY, owner_id citext)",
      ),
    );
    await Repo.exec(
      sql.raw(
        "INSERT INTO kt_ci_children (owner_id) VALUES ('ANN'), ('bob'), ('x')",
      ),
    );
    try {
      const owners = [load(Owner, { id: "Ann" }), load(Owner, { id: "Bob" })];
      const found = await Repo.all(Repo.assoc(owners as never, "children"));
      assert.equal(found.length, 2, "a cast to text[] would find none");
    } finally {
      await Repo.exec(sql.raw("DROP TABLE IF EXISTS kt_ci_children"));
    }
  });
});

describe("Repo.preload on SQLite", () => {
  const DDL = [
    "CREATE TABLE pl_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL)",
    "CREATE TABLE pl_posts (id INTEGER PRIMARY KEY, title TEXT NOT NULL, author_id INTEGER)",
    "CREATE TABLE pl_tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
    "CREATE TABLE pl_posts_tags (post_id INTEGER NOT NULL, tag_id INTEGER NOT NULL)",
    "CREATE TABLE pl_profiles (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL)",
  ];

  /** A Repo on a database of 7 users with a post and a tag each. */
  async function connect(maxParameters?: number) {
    const queries: QueryEvent[] = [];
    const adapter = sqlite();
    const Repo = createRepo<DB>({
      adapter:
        maxParameters === undefined ? adapter : { ...adapter, maxParameters },
      database: ":memory:",
      poolSize: 1,
      onQuery: (event) => queries.push(event),
    });
    for (const statement of DDL) await Repo.exec(sql.raw(statement));
    for (let id = 1; id <= 7; id++) {
      await Repo.exec(sql`INSERT INTO pl_users VALUES (${id}, ${`u${id}@x`})`);
      await Repo.exec(
        sql`INSERT INTO pl_posts VALUES (${id}, ${`p${id}`}, ${id})`,
      );
      await Repo.exec(sql`INSERT INTO pl_tags VALUES (${id}, ${`t${id}`})`);
      await Repo.exec(sql`INSERT INTO pl_posts_tags VALUES (${id}, ${id})`);
    }
    return { Repo, queries };
  }

  test("through associations preload the associations they go through", async () => {
    const queries: QueryEvent[] = [];
    const Repo = createRepo<DB>({
      adapter: sqlite(),
      database: ":memory:",
      poolSize: 1,
      onQuery: (event) => queries.push(event),
    });
    try {
      for (const statement of [
        ...DDL,
        "CREATE TABLE pl_comments (id INTEGER PRIMARY KEY, body TEXT NOT NULL, post_id INTEGER NOT NULL)",
        "INSERT INTO pl_users (email) VALUES ('ann@x'), ('bob@x'), ('cid@x')",
        "INSERT INTO pl_posts (title, author_id) VALUES ('a1', 1), ('a2', 1), ('b1', 2), ('orphan', NULL)",
        "INSERT INTO pl_comments (body, post_id) VALUES ('c1', 1), ('c2', 1), ('c3', 3)",
        "INSERT INTO pl_profiles (user_id) VALUES (2)",
        "INSERT INTO pl_tags (name) VALUES ('red'), ('blue')",
        "INSERT INTO pl_posts_tags VALUES (1, 1), (1, 2), (3, 2)",
      ]) {
        await Repo.exec(sql.raw(statement));
      }
      await preloadsThrough(Repo, queries);
    } finally {
      await Repo.stop();
    }
  });

  test("keys are an IN list, in one query when they fit", async () => {
    const { Repo, queries } = await connect();
    try {
      const users = await Repo.all(User);
      queries.length = 0;
      const loaded = await Repo.preload(users, "posts");
      assert.deepEqual(
        loaded.map((user) => user.posts.map((post) => post.title)),
        [1, 2, 3, 4, 5, 6, 7].map((id) => [`p${id}`]),
      );
      assert.equal(queries.length, 1);
      assert.match(
        queries[0]?.sql ?? "",
        /"author_id" in \(\?, \?, \?, \?, \?, \?, \?\)$/,
      );
    } finally {
      await Repo.stop();
    }
  });

  test("a refined query sets the virtual fields it selects", async () => {
    const { Repo, queries } = await connect();
    try {
      await setsVirtualFields(Repo, queries);
    } finally {
      await Repo.stop();
    }
  });

  test("associations apply their where and preloadOrder", async () => {
    const { Repo, queries } = await connect();
    try {
      await appliesWhereAndOrder(Repo, queries);
    } finally {
      await Repo.stop();
    }
  });

  test("more keys than a statement takes run in batches", async () => {
    const { Repo, queries } = await connect(4);
    try {
      const users = await Repo.all(User);
      queries.length = 0;
      const loaded = await Repo.preload(users, {
        // The parameter of the refinement leaves room for 3 keys a query.
        posts: (q) => q.where("title", "!=", "p7"),
      });
      assert.deepEqual(
        loaded.map((user) => user.posts.map((post) => post.title)),
        [["p1"], ["p2"], ["p3"], ["p4"], ["p5"], ["p6"], []],
      );
      assert.deepEqual(
        queries.map((query) => query.params.length),
        [4, 4, 2],
        "3 keys, 3 keys and 1 key, each with the refinement's parameter",
      );

      // Few keys, but a refinement that takes most of the parameters.
      queries.length = 0;
      await Repo.preload(users.slice(0, 2), {
        posts: (q) => q.where("title", "in", ["p1", "p2", "p3"]),
      });
      assert.deepEqual(
        queries.map((query) => query.params.length),
        [4, 4],
        "a key a query, though 2 keys are no more than half of 4",
      );

      queries.length = 0;
      const posts = await Repo.preload(await Repo.all(Post), "tags");
      assert.deepEqual(
        posts.map((post) => post.tags.map((tag) => tag.name)),
        [1, 2, 3, 4, 5, 6, 7].map((id) => [`t${id}`]),
      );
      assert.deepEqual(
        queries.slice(1).map((query) => query.params.length),
        [4, 3],
        "many to many, through the join table",
      );
    } finally {
      await Repo.stop();
    }
  });
});
