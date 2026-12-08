import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  type CompiledQuery,
  type KyselyPlugin,
  sql as ksql,
  type QueryId,
  type SelectQueryBuilder,
} from "kysely";
import type { QueryEvent } from "./adapter.ts";
import {
  autoJoin,
  belongsTo,
  customPreload,
  hasMany,
  hasOne,
  joined,
  manyToMany,
  type PreloadQuery,
} from "./association.ts";
import { change } from "./changeset.ts";
import {
  MultipleResultsError,
  NoResultsError,
  SchemaMismatchError,
} from "./errors.ts";
import { Multi } from "./multi.ts";
import { connectPg, skipWithoutPg } from "./postgres.test-helper.ts";
import {
  type FromQuery,
  isUnboundQuery,
  joinAssoc,
  preload,
  queries,
  type SchemaRow,
  schemaOfQuery,
  type UnboundQuery,
} from "./query.ts";
import {
  createRepo,
  type Repo,
  type RepoConfig,
  type ResultOf,
  type RowOf,
} from "./repo.ts";
import { getMeta, type Infer, schema, t } from "./schema.ts";
import { sql } from "./sql.ts";
import { type KyselyDB, sqlite } from "./sqlite/index.ts";
import { sandbox } from "./testing/index.ts";
import type { Equal, Expect } from "./type-test.test-helper.ts";

class User extends schema("q_users", { id: t.id(), email: t.string() }) {
  static associations = {
    posts: hasMany(() => Post, { foreignKey: "user_id" }),
  };
}

const Post = schema("q_posts", {
  id: t.id(),
  title: t.string(),
  user_id: t.integer(),
  views: t.integer({ default: 0 }),
  draft: t.boolean({ virtual: true }),
  score: t.integer({ virtual: true }),
});

/** The users and posts again, with associations both ways. */
class Author extends schema("q_users", { id: t.id(), email: t.string() }) {
  static associations = {
    posts: hasMany(() => Entry, { foreignKey: "user_id" }),
  };
}

class Entry extends schema("q_posts", {
  id: t.id(),
  title: t.string(),
  user_id: t.integer(),
  views: t.integer({ default: 0 }),
}) {
  static associations = {
    author: belongsTo(() => Author, { foreignKey: "user_id" }),
  };
}

/** The users and posts with associations that have conditions. */
class Fan extends schema("q_users", { id: t.id(), email: t.string() }) {
  static associations = {
    ecto: hasMany(() => Entry, {
      foreignKey: "user_id",
      where: { title: "Ecto" },
    }),
    read: hasMany(() => Entry, {
      foreignKey: "user_id",
      where: { views: { in: [1, 3] }, title: { not: null } },
    }),
    liked: manyToMany(() => Entry, {
      joinThrough: "q_likes",
      joinKeys: { user_id: "id", post_id: "id" },
      where: { views: 0 },
    }),
    friend: belongsTo(() => Fan, { foreignKey: "id" }),
    notes: hasMany(() => Note, { foreignKey: "user_id" }),
    note: hasOne(() => Note, { foreignKey: "user_id" }),
    loose: hasMany(() => Keyless, { foreignKey: "id", references: "id" }),
  };
}

/** The users without a primary key, with their posts. */
class Loose extends schema("q_users", { id: t.integer(), email: t.string() }) {
  static associations = {
    posts: hasMany(() => Entry, { foreignKey: "user_id", references: "id" }),
    post: belongsTo(() => Note, { foreignKey: "id" }),
  };
}

/** The posts with their user as associations to join. */
class Note extends schema("q_posts", {
  id: t.id(),
  title: t.string(),
  user_id: t.integer(),
  shout: t.string({ virtual: true }),
}) {
  static associations = {
    writer: belongsTo(() => Fan, { foreignKey: "user_id" }),
    ann: belongsTo(() => Fan, {
      foreignKey: "user_id",
      where: { email: "ann@x" },
    }),
    keyless: belongsTo(() => Keyless, { foreignKey: "user_id" }),
    loose: belongsTo(() => Loose, { foreignKey: "user_id" }),
    author: belongsTo(() => Author, { foreignKey: "user_id" }),
  };
}

/** The users without a primary key. */
const Keyless = schema("q_users", { id: t.integer(), email: t.string() });

const Other = schema("q_others", { id: t.id() });

type DB = KyselyDB<[typeof User, typeof Post]>;

const { from, kysely } = queries<DB>();

const compileUnbound = (query: { compile(): unknown }): UnboundQuery => {
  const compiled = query.compile();
  assert.ok(isUnboundQuery(compiled));
  return compiled;
};

describe("queries", () => {
  test("from(Schema) selects the persisted columns, qualified with the table", () => {
    const { query } = compileUnbound(from(Post));
    assert.equal(query.kind, "SelectQueryNode");
    const selections = (
      query as unknown as {
        selections: {
          selection: {
            table: { table: { identifier: { name: string } } };
            column: { column: { name: string } };
          };
        }[];
      }
    ).selections.map(
      ({ selection }) =>
        `${selection.table.table.identifier.name}.${selection.column.column.name}`,
    );
    assert.deepEqual(selections, [
      "q_posts.id",
      "q_posts.title",
      "q_posts.user_id",
      "q_posts.views",
    ]);
  });

  test("remembers the schema while its selection is kept", () => {
    const base = from(Post);
    const filtered = base.where("id", "=", 1).orderBy("id");
    assert.equal(schemaOfQuery(compileUnbound(base))?.schema, Post);
    assert.equal(schemaOfQuery(compileUnbound(filtered))?.schema, Post);
    assert.equal(
      schemaOfQuery(compileUnbound(base.select(ksql<string>`'x'`.as("title"))))
        ?.schema,
      Post,
      "a column of a field overrides it",
    );
    assert.equal(
      schemaOfQuery(compileUnbound(base.clearSelect().select("id")))?.schema,
      undefined,
      "clearSelect makes it a query of plain rows",
    );
    assert.equal(
      schemaOfQuery(compileUnbound(base))?.schema,
      Post,
      "branches of one query do not affect each other",
    );
    assert.equal(
      schemaOfQuery(compileUnbound(from("q_posts")))?.schema,
      undefined,
    );
    assert.equal(
      schemaOfQuery(compileUnbound(kysely.selectFrom("q_posts").selectAll()))
        ?.schema,
      undefined,
    );
  });

  test("selects besides only fields of the schema, like Ecto's select_merge", () => {
    const fields = (query: { compile(): unknown }) =>
      schemaOfQuery(compileUnbound(query as never))?.schema;
    assert.equal(fields(from(Post).select("title")), Post);
    assert.equal(
      fields(from(Post).select(ksql<boolean>`true`.as("draft"))),
      Post,
      "a virtual field",
    );
    const notAField = (name: string) =>
      new RegExp(
        `^TypeError: from\\(q_posts\\) selects ${name.replace(/[.*]/g, "\\$&")}, which is not a field of its schema`,
      );
    assert.throws(
      () => fields(from(Post).select(ksql<number>`1`.as("one"))),
      notAField("one"),
    );
    assert.throws(
      () =>
        fields(
          from(Post)
            .innerJoin("q_users", "q_users.id", "q_posts.user_id")
            .select("q_users.email"),
        ),
      notAField("email"),
    );
    assert.throws(() => fields(from(Post).selectAll()), notAField("*"));
    assert.throws(
      () => fields(from(Post).selectAll("q_posts")),
      notAField("q_posts.*"),
    );
    assert.equal(
      fields(from(Post).clearSelect().select(ksql<number>`1`.as("one"))),
      undefined,
      "after clearSelect, any column: a query of plain rows",
    );
  });

  test("its queries have no database of their own", async () => {
    const message = /this query has no database of its own: run it with a Repo/;
    await assert.rejects(from(Post).execute(), message);
    await assert.rejects(
      from("q_posts").selectAll().executeTakeFirst(),
      message,
    );
    await assert.rejects(
      kysely.deleteFrom("q_posts").where("id", "=", 1).execute(),
      message,
    );
    await assert.rejects(ksql`SELECT 1`.execute(kysely), message);
    await assert.rejects(
      kysely.transaction().execute(async () => {}),
      message,
    );
    assert.throws(() => from(Post).compile().sql, message);
  });

  test("from expects a schema or a table", () => {
    assert.throws(
      () => from(42 as unknown as "q_posts"),
      /from expects a schema or a table, got: 42/,
    );
    assert.throws(
      () => from(null as unknown as "q_posts"),
      /from expects a schema or a table, got: null/,
    );
  });

  test("each call to queries() is its own Kysely instance", () => {
    const other = queries<DB>();
    assert.notEqual(other.kysely, kysely);
    assert.ok(Object.isFrozen(other));
  });

  test("types: a from(Schema) query selects besides only the schema's fields", () => {
    const repo = undefined as unknown as Repo<DB>;
    const typeOnly = () => {
      repo.all(from(Post).select("title"));
      repo.all(from(Post).select(ksql<boolean>`true`.as("draft")));
      repo.all(from(Post).clearSelect().select(ksql<number>`1`.as("one")));
      repo.all(from("q_posts").select(ksql<number>`1`.as("one")));
      repo.all(
        // @ts-expect-error: email is not a field of Post
        from(Post)
          .innerJoin("q_users", "q_users.id", "q_posts.user_id")
          .select("q_users.email"),
      );
      // @ts-expect-error: one is not a field of Post
      repo.one(from(Post).select(ksql<number>`1`.as("one")));
      // @ts-expect-error: one is not a field of Post
      repo.oneOrThrow(from(Post).select(ksql<number>`1`.as("one")));
      Multi.new<DB>()
        // @ts-expect-error: one is not a field of Post
        .all("posts", from(Post).select(ksql<number>`1`.as("one")))
        // @ts-expect-error: one is not a field of Post
        .one("post", () => from(Post).select(ksql<number>`1`.as("one")));
    };
    assert.equal(typeof typeOnly, "function");
  });

  test("types", () => {
    const posts = from(Post).where("title", "like", "E%").orderBy("id");
    type _row = Expect<Equal<ResultOf<typeof posts>, Infer<typeof Post>>>;
    type _plain = Expect<
      Equal<
        RowOf<typeof posts>,
        {
          id: number;
          title: string;
          user_id: number;
          views: number;
        }
      >
    >;
    const preloading = from(User, { preload: "posts" });
    type _preloading = Expect<
      Equal<RowOf<typeof preloading>, { id: number; email: string }>
    >;
    const withUsers = from(Post).innerJoin("q_users", "q_users.id", "user_id");
    type _withUsers = Expect<
      Equal<ResultOf<typeof withUsers>, Infer<typeof Post>>
    >;
    const cleared = from(Post).clearSelect().select("user_id");
    type _cleared = Expect<
      Equal<ResultOf<typeof cleared>, { user_id: number }>
    >;
    const counted = from(Post)
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .groupBy("id");
    type _counted = Expect<
      Equal<keyof RowOf<typeof counted>, keyof DB["q_posts"] | "n">
    >;
    const table = from("q_users").select("email");
    type _table = Expect<Equal<ResultOf<typeof table>, { email: string }>>;
    const aliased = from("q_users as u").select("u.email");
    type _aliased = Expect<Equal<ResultOf<typeof aliased>, { email: string }>>;
    const nested = from(from(Post).as("p")).select("p.title");
    type _nested = Expect<Equal<ResultOf<typeof nested>, { title: string }>>;
    // biome-ignore lint/suspicious/noExplicitAny: a query of any rows
    type AnyRows = SelectQueryBuilder<DB, "q_posts", any>;
    type _any = Expect<Equal<ResultOf<AnyRows>, RowOf<AnyRows>>>;
    type _untyped = Expect<
      Equal<ResultOf<CompiledQuery>, Record<string, unknown>>
    >;
    const raw = kysely.selectFrom("q_users").select("id");
    type _raw = Expect<Equal<ResultOf<typeof raw>, { id: number }>>;
    const fromPost: FromQuery<DB, typeof Post> = from(Post);
    void fromPost;
    const marked: SelectQueryBuilder<
      DB,
      "q_posts",
      SchemaRow<typeof Post>
    > = from(Post);
    void marked;
    // A function of plain post queries takes a from(Post) query.
    const published = <O>(q: SelectQueryBuilder<DB, "q_posts", O>) =>
      q.where("views", ">", 0);
    const called = from(Post).$call(published);
    type _called = Expect<Equal<ResultOf<typeof called>, Infer<typeof Post>>>;

    // @ts-expect-error unknown column
    assert.throws(() => from(Post).where("nope", "=", 1).compile().sql);
    // @ts-expect-error wrong value type
    from(Post).where("id", "=", "x");
    // @ts-expect-error a schema of another database
    from(Other);
    // @ts-expect-error a table of another database
    from("q_others");
  });
});

/**
 * Records the queries a Repo's plugin sees, and marks the rows of those
 * queries (the Repo's own queries do not go through plugins).
 */
function spyPlugin(seen: QueryId[]): KyselyPlugin {
  return {
    transformQuery: ({ node, queryId }) => {
      seen.push(queryId);
      return node;
    },
    transformResult: async ({ result, queryId }) =>
      seen.includes(queryId)
        ? {
            ...result,
            rows: result.rows.map((row) => ({ ...row, plugged: true })),
          }
        : result,
  };
}

const DDL = (idType: string) => [
  "DROP TABLE IF EXISTS q_likes",
  "CREATE TABLE q_likes (user_id INTEGER NOT NULL, post_id INTEGER NOT NULL)",
  "DROP TABLE IF EXISTS q_posts",
  "DROP TABLE IF EXISTS q_users",
  `CREATE TABLE q_users (id ${idType}, email TEXT NOT NULL)`,
  `CREATE TABLE q_posts (id ${idType}, title TEXT NOT NULL, user_id INTEGER NOT NULL, views INTEGER NOT NULL DEFAULT 0)`,
];

function suite(
  name: string,
  connect: (options: Partial<Omit<RepoConfig, "adapter">>) => Repo<DB>,
  idType: string,
) {
  describe(name, () => {
    const seen: QueryId[] = [];
    const events: QueryEvent[] = [];
    const repo = connect({
      plugins: [spyPlugin(seen)],
      onQuery: (event) => events.push(event),
    });
    let ann: { readonly id: number };
    let bob: { readonly id: number };

    const insertPost = (title: string, user_id: number, views = 0) =>
      repo.insertOrThrow(change(Post.new(), { title, user_id, views }));

    before(async () => {
      for (const statement of DDL(idType)) await repo.exec(ksql.raw(statement));
    });
    after(async () => {
      await repo.exec(ksql.raw("DROP TABLE IF EXISTS q_likes"));
      await repo.exec(ksql.raw("DROP TABLE IF EXISTS q_posts"));
      await repo.exec(ksql.raw("DROP TABLE IF EXISTS q_users"));
      await repo.stop();
    });
    beforeEach(async () => {
      await repo.exec(ksql.raw("DELETE FROM q_likes"));
      await repo.exec(kysely.deleteFrom("q_posts"));
      await repo.exec(kysely.deleteFrom("q_users"));
      ann = await repo.insertOrThrow(change(User.new(), { email: "ann@x" }));
      bob = await repo.insertOrThrow(change(User.new(), { email: "bob@x" }));
      await insertPost("Ecto", ann.id, 3);
      await insertPost("Elixir", ann.id, 1);
      await insertPost("Kysely", bob.id, 0);
      seen.length = 0;
      events.length = 0;
    });

    test("columns of fields override them and set virtual fields (select_merge)", async () => {
      const [post] = await repo.all(
        from(Post)
          .select((eb) => [
            eb.fn<string>("upper", ["title"]).as("title"),
            eb.lit(true).as("draft"),
            // a bigint, which node-postgres returns as a string
            ksql<string>`cast(views * 10 as bigint)`.as("score"),
          ])
          .where("title", "=", "Ecto"),
      );
      assert.equal(post?.title, "ECTO");
      assert.equal(post?.draft, true, "loaded with the field's type");
      assert.equal(post?.score, 30, "loaded with the field's type");
      assert.equal(getMeta(post ?? {})?.schema, Post);
      const [plain] = await repo.all(from(Post).where("title", "=", "Ecto"));
      assert.equal(plain?.draft, Post.new().draft, "not selected: its default");

      events.length = 0;
      const notAField = /from\(q_posts\) selects one, which is not a field/;
      await assert.rejects(
        // @ts-expect-error: one is not a field of Post
        repo.all(from(Post).select(ksql<number>`1`.as("one"))),
        notAField,
      );
      assert.throws(
        // @ts-expect-error: one is not a field of Post
        () => repo.toSql(from(Post).select(ksql<number>`1`.as("one"))),
        notAField,
      );
      assert.deepEqual(events, [], "it throws before running the query");
    });

    test("all loads the records of a from(Schema) query", async () => {
      const posts = await repo.all(
        from(Post).where("title", "like", "E%").orderBy("views", "desc"),
      );
      type _ = Expect<Equal<typeof posts, Infer<typeof Post>[]>>;
      assert.deepEqual(
        posts.map((p) => p.title),
        ["Ecto", "Elixir"],
      );
      const [post] = posts;
      assert.equal(getMeta(post ?? {})?.state, "loaded");
      assert.equal(getMeta(post ?? {})?.schema, Post);
      assert.equal(
        (post as unknown as Record<string, unknown>).plugged,
        undefined,
        "columns the schema does not have are dropped",
      );
      assert.equal(events.at(-1)?.source, "q_posts");
      assert.match(
        events.at(-1)?.sql ?? "",
        /select "q_posts"\."id", "q_posts"\."title", "q_posts"\."user_id", "q_posts"\."views" from "q_posts"/,
      );
    });

    test("one and oneOrThrow", async () => {
      const post = await repo.one(from(Post).where("title", "=", "Ecto"));
      type _one = Expect<Equal<typeof post, Infer<typeof Post> | null>>;
      assert.equal(post?.views, 3);
      assert.equal(getMeta(post ?? {})?.state, "loaded");
      assert.equal(
        await repo.one(from(Post).where("title", "=", "none")),
        null,
      );
      const thrown = await repo.oneOrThrow(
        from(Post).where("title", "=", "Kysely"),
      );
      type _thrown = Expect<Equal<typeof thrown, Infer<typeof Post>>>;
      assert.equal(thrown.user_id, bob.id);
      await assert.rejects(
        repo.oneOrThrow(from(Post).where("title", "=", "none")),
        NoResultsError,
      );
      await assert.rejects(repo.one(from(Post)), MultipleResultsError);
    });

    test("from(Schema, { preload }) preloads into the records it loads", async () => {
      const query = from(User, {
        preload: { posts: (q) => q.orderBy("views", "desc") },
      }).orderBy("id");
      events.length = 0;
      const users = await repo.all(query);
      assert.equal(events.length, 2, "one query for users, one for posts");
      const viaPreload = await repo.preload(await repo.all(User), "posts");
      type _all = Expect<Equal<typeof users, typeof viaPreload>>;
      assert.deepEqual(
        users.map((u) => u.posts.map((p) => p.title)),
        [["Ecto", "Elixir"], ["Kysely"]],
      );

      const one = await repo.one(
        from(User, { preload: "posts" }).where("email", "=", "bob@x"),
      );
      type _one = Expect<Equal<typeof one, (typeof viaPreload)[number] | null>>;
      assert.deepEqual(
        one?.posts.map((p) => p.title),
        ["Kysely"],
      );
      const none = await repo.oneOrThrow(
        from(User, { preload: "posts" }).where("email", "=", "ann@x"),
      );
      assert.equal(none.posts.length, 2);
      const got = await repo.get(from(User, { preload: "posts" }), none.id);
      type _got = Expect<Equal<typeof got, (typeof viaPreload)[number] | null>>;
      assert.equal(got?.posts.length, 2);
      const by = await repo
        .getByOrThrow(from(User, { preload: "posts" }), {
          email: "bob@x",
          // @ts-expect-error clauses are fields, not associations
          posts: undefined,
        })
        .catch(String);
      assert.match(String(by), /posts/);
      // @ts-expect-error not a from(Schema) query
      await assert.rejects(repo.get(from("users").selectAll(), 1), TypeError);
      assert.equal(
        await repo.one(
          from(User, { preload: "posts" }).where("email", "=", "none"),
        ),
        null,
      );

      const plain = await repo.all(from(User));
      assert.equal(
        "posts" in (plain[0] ?? {}),
        false,
        "from(User) is unchanged",
      );
    });

    test("preload() adds preloads to a query, in a pipeline or given the query", async () => {
      const base = from(Author).orderBy("q_users.id");
      const piped = base.$call(preload("posts"));
      events.length = 0;
      const users = await repo.all(piped);
      assert.equal(events.length, 2, "one query for users, one for posts");
      assert.deepEqual(
        users.map((u) => u.posts.map((p) => p.title).sort()),
        [["Ecto", "Elixir"], ["Kysely"]],
      );
      type _piped = Expect<
        Equal<(typeof users)[number]["posts"], Infer<typeof Entry>[]>
      >;

      const given = preload(base.where("email", "=", "bob@x"), {
        posts: (q) => q.orderBy("views", "desc"),
      });
      const bob = await repo.oneOrThrow(given);
      assert.deepEqual(
        bob.posts.map((p) => p.title),
        ["Kysely"],
      );

      // The query it was given, and its other forks, do not preload.
      const [plain] = await repo.all(base);
      assert.equal("posts" in (plain ?? {}), false);
      const [fork] = await repo.all(base.where("email", "=", "ann@x"));
      assert.equal("posts" in (fork ?? {}), false);

      // The preload is kept as the query is refined further.
      const refined = await repo.all(piped.where("email", "=", "ann@x"));
      assert.equal(refined[0]?.posts.length, 2);
    });

    test("preload() merges the specs of several calls", async () => {
      const query = from(Author, { preload: "posts" })
        .$call(preload({ posts: "author" }))
        .$call(preload({ posts: { author: "posts" } }))
        .orderBy("q_users.id");
      events.length = 0;
      const [ann] = await repo.all(query);
      assert.equal(events.length, 4, "each level is loaded once");
      assert.equal(ann?.posts[0]?.author?.posts.length, 2);
      const email: string | undefined = ann?.posts[0]?.author?.email;
      assert.equal(email, "ann@x");

      const entries = await repo.all(
        preload(repo.assoc(ann as Infer<typeof Author>, "posts"), "author"),
      );
      assert.deepEqual(
        entries.map((entry) => entry.author?.email),
        ["ann@x", "ann@x"],
        "a Repo.assoc query preloads too",
      );

      const order = (q: PreloadQuery<DB, typeof Entry>) => q.orderBy("id");
      assert.throws(
        () =>
          from(Author, { preload: { posts: order } }).$call(
            preload({ posts: (q) => q.orderBy("views") }),
          ),
        /cannot preload posts as it has been supplied more than once with different queries/,
      );
    });

    test("preload() types an association named twice as one merged type", async () => {
      // Arrays that were intersected, not merged, typed the parameter of a
      // map or filter callback by the first spec alone.
      const chained = await repo.all(
        from(Fan)
          .$call(preload("notes"))
          .$call(preload({ notes: "writer" }))
          .$call(preload({ notes: "author" })),
      );
      const listed = await repo.all(
        from(Fan, { preload: ["notes", { notes: "writer" }] }).$call(
          preload({ notes: "author" }),
        ),
      );
      const again = await repo.preload(
        await repo.preload(await repo.all(from(Fan, { preload: "notes" })), {
          notes: "writer",
        }),
        { notes: "author" },
      );
      type _listed = Expect<Equal<typeof listed, typeof chained>>;
      for (const fans of [chained, listed, again]) {
        const notes = fans.flatMap((fan) => fan.notes);
        assert.ok(notes.length > 0);
        assert.deepEqual(
          notes.map((note) => [note.writer?.id, note.author?.id]),
          notes.map((note) => [note.user_id, note.user_id]),
        );
        assert.equal(
          notes.filter((note) => note.writer?.id !== note.author?.id).length,
          0,
        );
      }
    });

    test("preload(spec) kept in a variable types the queries it is given", async () => {
      const withNotes = preload("notes");
      const withWriters = preload({ notes: "writer" });
      const inline = await repo.all(
        from(Fan)
          .$call(preload("notes"))
          .$call(preload({ notes: "writer" })),
      );
      const piped = await repo.all(
        from(Fan).$call(withNotes).$call(withWriters),
      );
      const called = await repo.all(withWriters(withNotes(from(Fan))));
      type _piped = Expect<Equal<typeof piped, typeof inline>>;
      type _called = Expect<Equal<typeof called, typeof inline>>;
      for (const fans of [piped, called]) {
        const notes = fans.flatMap((fan) => fan.notes);
        assert.ok(notes.length > 0);
        assert.deepEqual(
          notes.map((note) => note.writer?.id),
          notes.map((note) => note.user_id),
        );
      }
      // The spec is checked against the query it is given.
      const withAuthor = preload("author");
      const _wrong = () => {
        // @ts-expect-error a fan has no author
        from(Fan).$call(withAuthor);
        // @ts-expect-error a fan has no author
        withAuthor(from(Fan));
      };
    });

    test("preload() rejects what cannot preload", async () => {
      assert.throws(
        () => preload(from("q_users").selectAll() as never, "posts" as never),
        /preload expects a from\(Schema\) query/,
      );
      assert.throws(
        () => preload(kysely.selectFrom("q_users") as never, "posts" as never),
        /preload expects a from\(Schema\) query/,
      );
      assert.throws(
        () => preload(null as never, "posts" as never),
        /preload expects a from\(Schema\) query, got: null/,
      );
      assert.throws(
        () =>
          preload(
            from(Author).clearSelect().select("id") as never,
            "posts" as never,
          ),
        /preload expects a from\(Schema\) query/,
      );
      assert.throws(() => preload(1 as never), /invalid preload 1/);
      assert.throws(
        () => from(Author).$call(preload({ posts: 1 as never })),
        /invalid preload/,
      );
      await assert.rejects(
        // @ts-expect-error: Author has no association nope
        repo.all(from(Author).$call(preload("nope"))),
        /does not have association "nope"/,
      );
      // @ts-expect-error: not an association of the posts
      preload(from(Author), { posts: "nope" });
    });

    test("from(Schema, { preload }) rejects what cannot preload", async () => {
      assert.throws(
        () => from(User, { preload: 1 as never }),
        /invalid preload 1/,
      );
      assert.throws(
        () => from(User, { nope: true } as never),
        /unknown from option nope/,
      );
      await assert.rejects(
        // @ts-expect-error: User has no association nope
        repo.all(from(User, { preload: "nope" })),
        /does not have association "nope"/,
      );
      await assert.rejects(
        repo.all(from(User, { preload: "posts" }).clearSelect().select("id")),
        /preloads associations, but its selection was cleared/,
      );
    });

    test("joinAssoc joins an association on its keys", async () => {
      // An inner join by default, under the table's name.
      const authored = from(Entry)
        .$call(joinAssoc("author"))
        .where("q_users.email", "=", "bob@x");
      assert.deepEqual(
        (await repo.all(authored)).map((p) => p.title),
        ["Kysely"],
      );
      assert.match(
        repo.toSql(authored).sql,
        /inner join "q_users" on "q_users"."id" = "q_posts"."user_id"/,
      );

      // Given the query, with an alias; each record comes once per row.
      const cat = await repo.insertOrThrow(
        change(User.new(), { email: "cat@x" }),
      );
      const inner = joinAssoc(from(Author), "posts", { as: "p" })
        .where("p.views", ">", 0)
        .orderBy("p.views");
      assert.deepEqual(
        (await repo.all(inner)).map((u) => u.email),
        ["ann@x", "ann@x"],
      );
      assert.equal("posts" in ((await repo.all(inner))[0] ?? {}), false);

      // A left join keeps the records without a match, with null columns.
      const left = from(Author)
        .$call(joinAssoc("posts", { type: "left", as: "p" }))
        .where("p.id", "is", null);
      assert.deepEqual(
        (await repo.all(left)).map((u) => u.id),
        [cat.id],
      );
      const titles = from(Author)
        .$call(joinAssoc("posts", { type: "left", as: "p" }))
        .clearSelect()
        .select("p.title");
      type _left = Expect<
        Equal<Awaited<ReturnType<typeof run>>, { title: string | null }[]>
      >;
      const run = () => repo.all(titles) as Promise<{ title: string | null }[]>;
      type _row = Expect<Equal<RowOf<typeof titles>, { title: string | null }>>;
      assert.equal((await run()).length, 4);

      // The join does not depend on the selection, and counts as written.
      assert.equal(
        await repo.aggregate(from(Author).$call(joinAssoc("posts")), "count"),
        3,
      );
    });

    test("joinAssoc puts the association's where into the join", async () => {
      const ecto = from(Fan)
        .$call(joinAssoc("ecto", { type: "left", as: "e" }))
        .clearSelect()
        .select(["q_users.email", "e.title"])
        .orderBy("q_users.id");
      assert.deepEqual(
        (await repo.all(ecto)).map((row) => [row.email, row.title]),
        [
          ["ann@x", "Ecto"],
          ["bob@x", null],
        ],
      );
      const { sql: text, params } = repo.toSql(ecto);
      assert.match(
        text,
        /left join "q_posts" as "e" on .* and "e"\."title" = /,
      );
      assert.deepEqual(params, ["Ecto"]);

      const read = from(Fan)
        .$call(joinAssoc("read", { as: "r" }))
        .clearSelect()
        .select("r.title")
        .orderBy("r.title");
      assert.deepEqual(
        (await repo.all(read)).map((row) => row.title),
        ["Ecto", "Elixir"],
      );
      assert.match(
        repo.toSql(read).sql,
        /"r"\."views" in \(.*\) and "r"\."title" is not null/,
      );

      // The values are cast as the field's: a string is not an integer.
      const Wrong = class extends schema("q_users", { id: t.id() }) {
        static associations = {
          posts: hasMany(() => Entry, {
            foreignKey: "user_id",
            where: { views: "many" },
          }),
        };
      };
      assert.throws(
        () => repo.toSql(joinAssoc(from(Wrong), "posts")),
        /cannot be cast to type integer/,
      );
    });

    test("joinAssoc joins a many-to-many association through its join table", async () => {
      const posts = await repo.all(from(Entry).orderBy("q_posts.id"));
      for (const post of posts) {
        await repo.exec(
          sql`INSERT INTO q_likes (user_id, post_id) VALUES (${bob.id}, ${post.id})`,
        );
      }
      const liked = from(Fan)
        .$call(joinAssoc("liked", { as: "l" }))
        .clearSelect()
        .select(["q_users.email", "l.title"]);
      // Only the liked posts the association's where lets through.
      assert.deepEqual(
        (await repo.all(liked)).map((row) => [row.email, row.title]),
        [["bob@x", "Kysely"]],
      );
      assert.match(
        repo.toSql(liked).sql,
        /inner join "q_likes" as "l__through" on "l__through"\."user_id" = "q_users"\."id" inner join "q_posts" as "l" on "l"\."id" = "l__through"\."post_id" and "l"\."views" = /,
      );
      // As in Ecto, a left join joins both tables left: a row of the join
      // table whose record the where excludes gives a row without one.
      const everyone = from(Fan)
        .$call(joinAssoc("liked", { type: "left", as: "l" }))
        .clearSelect()
        .select(["q_users.email", "l.title"])
        .orderBy("q_users.id")
        .orderBy("l.title", (ob) => ob.asc().nullsFirst());
      assert.deepEqual(
        (await repo.all(everyone)).map((row) => [row.email, row.title]),
        [
          ["ann@x", null],
          ["bob@x", null],
          ["bob@x", null],
          ["bob@x", "Kysely"],
        ],
      );
    });

    test("joinAssoc rejects what it cannot join", () => {
      assert.throws(
        // @ts-expect-error a query of plain rows has no associations
        () => joinAssoc(from("q_posts").selectAll(), "author"),
        /joinAssoc expects a from\(Schema\) query/,
      );
      assert.throws(
        // @ts-expect-error not an association of the schema
        () => from(Entry).$call(joinAssoc("nope")),
        /nope/,
      );
      assert.throws(
        () => from(Fan).$call(joinAssoc("friend")),
        /give the join an alias with the as option/,
      );
      assert.equal(
        repo
          .toSql(from(Fan).$call(joinAssoc("friend", { as: "f" })))
          .sql.includes(
            'inner join "q_users" as "f" on "f"."id" = "q_users"."id"',
          ),
        true,
      );
      assert.throws(
        // @ts-expect-error not a kind of join
        () => from(Entry).$call(joinAssoc("author", { type: "full" })),
        /type to be "inner" or "left"/,
      );
      assert.throws(
        // @ts-expect-error not an option
        () => from(Entry).$call(joinAssoc("author", { on: "x" })),
        /unknown joinAssoc option on/,
      );
    });

    test("autoJoin preloads a belongsTo association in the query itself", async () => {
      await insertPost("Orphan", 0);
      const query = from(Note, { preload: { writer: autoJoin() } }).orderBy(
        "q_posts.id",
      );
      events.length = 0;
      const notes = await repo.all(query);
      assert.equal(events.length, 1, "one query for the posts and their users");
      assert.deepEqual(
        notes.map((n) => [n.title, n.writer?.email ?? null]),
        [
          ["Ecto", "ann@x"],
          ["Elixir", "ann@x"],
          ["Kysely", "bob@x"],
          ["Orphan", null],
        ],
      );
      type _writer = Expect<
        Equal<(typeof notes)[number]["writer"], Infer<typeof Fan> | null>
      >;
      // The records are records of their schemas.
      assert.equal(getMeta(notes[0]?.writer as object)?.schema, Fan);
      assert.equal(getMeta(notes[0]?.writer as object)?.state, "loaded");
      assert.equal(notes[0]?.writer?.id, ann.id);
      assert.deepEqual(Object.keys(notes[0] ?? {}).sort(), [
        "id",
        "shout",
        "title",
        "user_id",
        "writer",
      ]);

      const { sql: text } = repo.toSql(query);
      assert.match(
        text,
        /"__ekto_j0"\."id" as "_e0_id", "__ekto_j0"\."email" as "_e0_email" from "q_posts" left join "q_users" as "__ekto_j0" on "__ekto_j0"\."id" = "q_posts"\."user_id"/,
      );

      // one and oneOrThrow load it too.
      const one = await repo.oneOrThrow(query.where("title", "=", "Kysely"));
      assert.equal(one.writer?.email, "bob@x");
      const none = await repo.one(query.where("title", "=", "Orphan"));
      assert.equal(none?.writer, null);

      // What does not load the records runs the query as written.
      assert.equal(await repo.aggregate(query.clearOrderBy(), "count"), 4);
      assert.equal(await repo.exists(query), true);
      const ids = await repo.all(
        from(Post).where("id", "in", query.clearSelect().select("q_posts.id")),
      );
      assert.equal(ids.length, 4);
    });

    test("joined preloads from a join of the query", async () => {
      await insertPost("Orphan", 0);
      const query = from(Note)
        .$call(joinAssoc("writer", { as: "w" }))
        .where("w.email", "like", "%@x")
        .orderBy("w.email", "desc")
        .orderBy("q_posts.id")
        .$call(preload({ writer: joined("w") }));
      events.length = 0;
      const notes = await repo.all(query);
      assert.equal(events.length, 1);
      // The inner join leaves out the post without a user.
      assert.deepEqual(
        notes.map((n) => [n.title, n.writer?.email]),
        [
          ["Kysely", "bob@x"],
          ["Ecto", "ann@x"],
          ["Elixir", "ann@x"],
        ],
      );
      type _writer = Expect<
        Equal<(typeof notes)[number]["writer"], Infer<typeof Fan> | null>
      >;

      // The alias is checked: in types for preload(), and when the query runs.
      assert.throws(
        // @ts-expect-error the query has no join named x
        () => query.$call(preload({ writer: joined("x") })),
        /more than once with different joins/,
      );
      assert.throws(
        () => repo.toSql(from(Note, { preload: { writer: joined("x") } })),
        /preloads writer from the join x, which it does not have/,
      );

      // A join of any kind will do, a subquery included, and its conditions
      // decide what is loaded.
      const sub = from(Note)
        .leftJoin(
          (eb) =>
            eb
              .selectFrom("q_users")
              .select(["q_users.id", "q_users.email"])
              .where("q_users.email", "=", "bob@x")
              .as("u"),
          (join) => join.onRef("u.id", "=", "q_posts.user_id"),
        )
        .orderBy("q_posts.id")
        .$call(preload({ writer: joined("u") }));
      assert.deepEqual(
        (await repo.all(sub)).map((n) => n.writer?.email ?? null),
        [null, null, "bob@x", null],
      );

      // The virtual fields a query selects are still set.
      const shouting = await repo.all(
        query.select((eb) => eb.fn<string>("upper", ["title"]).as("shout")),
      );
      assert.equal(shouting[0]?.shout, "KYSELY");
      assert.equal(shouting[0]?.writer?.email, "bob@x");
    });

    test("join preloads nest, and mix with preloads that run a query", async () => {
      // Two joins of one table, each under an alias of its own.
      const nested = from(Note, {
        preload: { writer: autoJoin({ friend: autoJoin() }) },
      }).orderBy("q_posts.id");
      events.length = 0;
      const notes = await repo.all(nested);
      assert.equal(events.length, 1);
      assert.deepEqual(
        notes.map((n) => n.writer?.friend?.email),
        ["ann@x", "ann@x", "bob@x"],
      );
      type _friend = Expect<
        Equal<
          NonNullable<(typeof notes)[number]["writer"]>["friend"],
          Infer<typeof Fan> | null
        >
      >;
      assert.match(
        repo.toSql(nested).sql,
        /"__ekto_j1"\."id" = "__ekto_j0"\."id"/,
      );

      // A joined alias with an added join under it, and a query under that.
      const mixed = from(Note)
        .$call(joinAssoc("author", { type: "left", as: "a" }))
        .orderBy("q_posts.id")
        .$call(preload({ author: joined("a", "posts"), ann: autoJoin() }));
      events.length = 0;
      const loaded = await repo.all(mixed);
      assert.equal(events.length, 2, "the posts with both joins, then posts");
      assert.deepEqual(
        loaded.map((n) => [
          n.author?.email,
          n.author?.posts.length,
          n.ann?.email ?? null,
        ]),
        [
          ["ann@x", 2, "ann@x"],
          ["ann@x", 2, "ann@x"],
          ["bob@x", 1, null],
        ],
      );
      type _posts = Expect<
        Equal<
          NonNullable<(typeof loaded)[number]["author"]>["posts"],
          Infer<typeof Entry>[]
        >
      >;
      // The where of the association is in the join the Repo adds.
      const { sql: text, params } = repo.toSql(mixed);
      assert.match(
        text,
        /left join "q_users" as "__ekto_j0" on .* and "__ekto_j0"\."email" = /,
      );
      assert.deepEqual(params, ["ann@x"]);

      // Beside a preload with a query of its own, given in several calls.
      const beside = from(Note)
        .$call(preload("author"))
        .$call(preload({ writer: autoJoin() }))
        .$call(preload({ writer: autoJoin({ friend: autoJoin() }) }))
        .where("title", "=", "Kysely");
      events.length = 0;
      const kysely = await repo.oneOrThrow(beside);
      assert.equal(events.length, 2);
      assert.equal(kysely.author?.email, "bob@x");
      assert.equal(kysely.writer?.friend?.email, "bob@x");
    });

    test("a join preload of a schema without a primary key", async () => {
      await insertPost("Orphan", 0);
      const notes = await repo.all(
        from(Note, { preload: { keyless: autoJoin() } }).orderBy("q_posts.id"),
      );
      assert.deepEqual(
        notes.map((n) => n.keyless?.email ?? null),
        ["ann@x", "ann@x", "bob@x", null],
      );
    });

    test("autoJoin preloads hasMany, hasOne and manyToMany associations, merging the rows of a record", async () => {
      const cy = await repo.insertOrThrow(
        change(User.new(), { email: "cy@x" }),
      );
      for (const post of await repo.all(from(Entry))) {
        await repo.exec(
          sql`INSERT INTO q_likes (user_id, post_id) VALUES (${bob.id}, ${post.id})`,
        );
      }
      const query = from(Fan, {
        preload: { notes: autoJoin(), liked: autoJoin(), ecto: autoJoin() },
      }).orderBy("q_users.id");
      events.length = 0;
      const fans = await repo.all(query);
      assert.equal(events.length, 1, "one query for everything");
      assert.deepEqual(
        fans.map((f) => [
          f.email,
          f.notes.map((n) => n.title).sort(),
          f.liked.map((e) => e.title),
          f.ecto.map((e) => e.title),
        ]),
        [
          ["ann@x", ["Ecto", "Elixir"], [], ["Ecto"]],
          // The where of liked (views: 0) lets one of the three through.
          ["bob@x", ["Kysely"], ["Kysely"], []],
          ["cy@x", [], [], []],
        ],
      );
      type _notes = Expect<
        Equal<(typeof fans)[number]["notes"], Infer<typeof Note>[]>
      >;
      assert.equal(getMeta(fans[0]?.notes[0] as object)?.schema, Note);
      assert.match(
        repo.toSql(query).sql,
        /left join "q_likes" as "__ekto_j1__through" on "__ekto_j1__through"\."user_id" = "q_users"\."id" left join "q_posts" as "__ekto_j1" on "__ekto_j1"\."id" = "__ekto_j1__through"\."post_id" and "__ekto_j1"\."views" = /,
      );

      // What does not load the records counts them, not their rows.
      assert.equal(await repo.aggregate(query.clearOrderBy(), "count"), 3);
      // one and oneOrThrow count the records after merging their rows.
      const one = await repo.oneOrThrow(
        query.where("q_users.email", "=", "ann@x"),
      );
      assert.equal(one.notes.length, 2);
      await assert.rejects(
        repo.one(query),
        (error: unknown) =>
          error instanceof MultipleResultsError && error.count === 3,
      );

      // hasOne: the record of the last row.
      const ones = await repo.all(
        from(Fan, { preload: { note: autoJoin() } })
          .orderBy("q_users.id")
          .orderBy("__ekto_j0.id" as never),
      );
      assert.deepEqual(
        ones.map((f) => [f.email, f.note?.title ?? null]),
        [
          ["ann@x", "Elixir"],
          ["bob@x", "Kysely"],
          ["cy@x", null],
        ],
      );
      assert.equal(cy.id > bob.id, true);
    });

    test("join preloads of to-many associations nest and take the rows of the query's join", async () => {
      // Users with their posts and each post's user from joins, and that
      // user's posts from a query of their own.
      const nested = await repo.all(
        from(Fan, {
          preload: { notes: autoJoin({ writer: autoJoin("notes") }) },
        }).orderBy("q_users.id"),
      );
      const [first] = nested;
      assert.equal(first?.notes.length, 2);
      assert.equal(first?.notes[0]?.writer?.email, "ann@x");
      // A record under each of its parents is a record of its own.
      assert.notEqual(first?.notes[0]?.writer, first?.notes[1]?.writer);
      assert.deepEqual(
        first?.notes[0]?.writer?.notes.map((n) => n.title).sort(),
        ["Ecto", "Elixir"],
      );

      // A record without a primary key on the way is found by its columns:
      // ann, the user of two posts, has both of her posts under each.
      const through = await repo.all(
        from(Note, {
          preload: { loose: autoJoin({ posts: autoJoin() }) },
        }).orderBy("q_posts.id"),
      );
      const keyed = await repo.all(
        from(Note, {
          preload: { author: autoJoin({ posts: autoJoin() }) },
        }).orderBy("q_posts.id"),
      );
      assert.ok(through.length > 2);
      assert.deepEqual(
        through.map((n) => [
          n.title,
          n.loose?.email,
          n.loose?.posts.map((p) => p.title).sort(),
        ]),
        keyed.map((n) => [
          n.title,
          n.author?.email,
          n.author?.posts.map((p) => p.title).sort(),
        ]),
      );
      assert.deepEqual(through[0]?.loose?.posts.map((p) => p.title).sort(), [
        "Ecto",
        "Elixir",
      ]);

      // joined: the query's join decides which records are loaded and in
      // which order.
      const filtered = await repo.all(
        from(Fan)
          .$call(joinAssoc("notes", { as: "n" }))
          .where("n.title", "like", "E%")
          .orderBy("n.title", "desc")
          .$call(preload({ notes: joined("n") })),
      );
      assert.deepEqual(
        filtered.map((f) => [f.email, f.notes.map((n) => n.title)]),
        [["ann@x", ["Elixir", "Ecto"]]],
      );

      // The records come in the order of their first rows, also when
      // their rows are apart.
      const apart = await repo.all(
        from(Fan)
          .$call(joinAssoc("notes", { as: "n" }))
          .orderBy("n.title")
          .$call(preload({ notes: joined("n") })),
      );
      assert.deepEqual(
        apart.map((f) => [f.email, f.notes.map((n) => n.title)]),
        [
          ["ann@x", ["Ecto", "Elixir"]],
          ["bob@x", ["Kysely"]],
        ],
      );
      await insertPost("Zig", ann.id);
      const interleaved = await repo.all(
        from(Fan)
          .$call(joinAssoc("notes", { as: "n" }))
          .orderBy("n.title", "desc")
          .$call(preload({ notes: joined("n") })),
      );
      assert.deepEqual(
        interleaved.map((f) => [f.email, f.notes.map((n) => n.title)]),
        [
          ["ann@x", ["Zig", "Elixir", "Ecto"]],
          ["bob@x", ["Kysely"]],
        ],
      );

      // As in Ecto, a limit counts rows, not records: it cuts the posts
      // of the last record short.
      const limited = await repo.all(
        from(Fan, { preload: { notes: autoJoin() } })
          .orderBy("q_users.id")
          .orderBy("__ekto_j0.id" as never)
          .limit(1),
      );
      assert.deepEqual(
        limited.map((f) => [f.email, f.notes.map((n) => n.title)]),
        [["ann@x", ["Ecto"]]],
      );
    });

    test("a query preloads with a loader of its own (customPreload)", async () => {
      const calls: (readonly number[])[] = [];
      const writer = customPreload(async (ids: readonly number[]) => {
        calls.push(ids);
        return repo.all(from(Fan).where("id", "in", ids));
      });
      const notes = await repo.all(
        from(Note, { preload: { writer } }).orderBy("q_posts.id"),
      );
      assert.deepEqual(calls, [[ann.id, bob.id]]);
      assert.deepEqual(
        notes.map((n) => [n.title, n.writer?.email]),
        [
          ["Ecto", "ann@x"],
          ["Elixir", "ann@x"],
          ["Kysely", "bob@x"],
        ],
      );
      // Under a join preload, and not with a join.
      const fans = await repo.all(
        from(Fan, {
          preload: { notes: autoJoin({ writer }) },
        }).where("q_users.id", "=", bob.id),
      );
      assert.equal(fans[0]?.notes[0]?.writer?.email, "bob@x");
      assert.throws(
        () =>
          from(Note, { preload: { writer } }).$call(
            preload({ writer: autoJoin() }),
          ),
        /cannot preload writer both with a loader of its own \(customPreload\) and with a join/,
      );
    });

    test("join preloads reject what they cannot do", async () => {
      const posts = await repo.all(Note);
      await assert.rejects(
        repo.preload(posts, { writer: autoJoin() } as never),
        /cannot preload writer with a join [\s\S]*Repo\.preload loads into records/,
      );
      await assert.rejects(
        repo.preload(posts, { writer: joined("w") } as never),
        /Repo\.preload loads into records/,
      );
      // Under a preload that runs a query of its own.
      assert.throws(
        () =>
          from(Author, {
            // @ts-expect-error a join preload under a preload with a query
            preload: { posts: { author: autoJoin() } },
          }),
        /a join preload goes at the root of a query's preloads or under another join preload/,
      );
      assert.throws(
        () =>
          from(Author).$call(
            // @ts-expect-error a join preload under a preload with a query
            preload({ posts: [(q) => q, { author: joined("a") }] }),
          ),
        /under another join preload/,
      );
      // Given twice, differently.
      assert.throws(
        () =>
          from(Note, { preload: { writer: joined("a") } }).$call(
            preload({ writer: autoJoin() }),
          ),
        /cannot preload writer as it has been supplied more than once with different joins/,
      );
      assert.throws(
        () =>
          from(Note, { preload: { writer: autoJoin() } }).$call(
            preload({ writer: (q) => q }),
          ),
        /cannot preload writer both with a join and with a query of its own/,
      );
      // Clauses the columns of a join cannot be selected with.
      const query = from(Note, { preload: { writer: autoJoin() } });
      assert.throws(
        () => repo.toSql(query.groupBy("q_posts.id")),
        /preloads writer with a join and uses groupBy/,
      );
      assert.throws(
        () => repo.toSql(query.distinct()),
        /preloads writer with a join and uses distinct/,
      );
      await assert.rejects(
        repo.all(query.union(from(Note))),
        /preloads writer with a join and uses a set operation/,
      );
      // The rows of a record are merged by primary key.
      assert.throws(
        () => repo.toSql(from(Loose, { preload: { posts: autoJoin() } })),
        /cannot preload posts of q_users with a join: q_users has no primary key to merge/,
      );
      assert.throws(
        () =>
          repo.toSql(
            from(Loose, {
              preload: {
                post: autoJoin({ writer: autoJoin({ notes: autoJoin() }) }),
              },
            }),
          ),
        /cannot preload notes of q_users with a join: q_users has no primary key to merge/,
      );
      assert.throws(
        () => repo.toSql(from(Fan, { preload: { loose: autoJoin() } })),
        /cannot preload loose of q_users with a join: q_users has no primary key to merge/,
      );
      assert.throws(() => joined("" as string), /joined expects the alias/);
    });

    test("joins keep the schema's columns", async () => {
      const posts = await repo.all(
        from(Post)
          .innerJoin("q_users", "q_users.id", "q_posts.user_id")
          .where("q_users.email", "=", "bob@x"),
      );
      assert.deepEqual(
        posts.map((p) => p.title),
        ["Kysely"],
      );
      assert.equal(posts[0]?.user_id, bob.id);
      const all = await repo.all(from(Post).orderBy("q_posts.id"));
      assert.equal(posts[0]?.id, all[2]?.id, "the post's id, not the user's");
    });

    test("plain rows after clearSelect, and from a table", async () => {
      const ids = await repo.all(
        from(Post)
          .clearSelect()
          .select("user_id")
          .distinct()
          .orderBy("user_id"),
      );
      assert.deepEqual(
        ids.map(({ user_id }) => Number(user_id)),
        [ann.id, bob.id],
      );
      assert.equal(getMeta(ids[0] ?? {}), undefined);
      const counts = await repo.all(
        from("q_posts")
          .select(["user_id", (eb) => eb.fn.countAll<number>().as("count")])
          .groupBy("user_id")
          .orderBy("user_id"),
      );
      assert.deepEqual(
        counts.map((row) => [Number(row.user_id), Number(row.count)]),
        [
          [ann.id, 2],
          [bob.id, 1],
        ],
      );
      assert.equal(
        (counts[0] as Record<string, unknown>).plugged,
        true,
        "the Repo's plugins transform the result",
      );
      const aliased = await repo.all(
        from("q_users as u").select("u.email").orderBy("u.email"),
      );
      assert.deepEqual(aliased, [
        { email: "ann@x", plugged: true },
        { email: "bob@x", plugged: true },
      ]);
      const titles = await repo.all(
        from(from(Post).where("views", ">", 0).as("p"))
          .select("p.title")
          .orderBy("p.title"),
      );
      assert.deepEqual(
        titles.map(({ title }) => title),
        ["Ecto", "Elixir"],
      );
      assert.equal(events.at(-1)?.source, undefined);
    });

    test("an explicit schema wins over the remembered one", async () => {
      const posts = await repo.all(Post, from(Post).orderBy("id"));
      assert.equal(posts.length, 3);
      await assert.rejects(
        repo.all(User, from(Post) as never),
        SchemaMismatchError,
      );
      const users = await repo.all(
        User,
        from(User).where("email", "=", "ann@x"),
      );
      assert.equal(users[0]?.email, "ann@x");
      assert.deepEqual(
        await repo
          .query(from(Post).where("title", "=", "Ecto"))
          .then(({ rows }) => rows.map((row) => row.title)),
        ["Ecto"],
        "Repo.query gives rows as the driver does",
      );
    });

    test("subqueries", async () => {
      const authors = await repo.all(
        from(User)
          .where(
            "id",
            "in",
            from(Post).clearSelect().select("user_id").where("views", ">", 0),
          )
          .orderBy("id"),
      );
      type _ = Expect<Equal<typeof authors, Infer<typeof User>[]>>;
      assert.deepEqual(
        authors.map((u) => u.email),
        ["ann@x"],
      );
      const bound = await repo.all(
        User,
        repo.kysely
          .selectFrom("q_users")
          .selectAll()
          .where(
            "id",
            "in",
            from(Post)
              .clearSelect()
              .select("user_id")
              .where("title", "=", "Kysely"),
          ),
      );
      assert.deepEqual(
        bound.map((u) => u.email),
        ["bob@x"],
      );
    });

    test("a compiled query, and Kysely's sql tag around one", async () => {
      const posts = await repo.all(from(Post).where("id", ">", 0).compile());
      assert.equal(posts.length, 3);
      assert.equal(getMeta(posts[0] ?? {})?.schema, Post);
      const titles = await repo.all(
        ksql<{
          title: string;
        }>`SELECT title FROM (${from(Post).where("views", ">", 0)}) AS p ORDER BY title`,
      );
      assert.deepEqual(
        titles.map((row) => row.title),
        ["Ecto", "Elixir"],
      );
    });

    test("toSql gives the SQL the Repo runs, without running it", async () => {
      const p = /serial/i.test(idType) ? (n: number) => `$${n}` : () => "?";
      const columns = `"q_posts"."id", "q_posts"."title", "q_posts"."user_id", "q_posts"."views"`;
      const query = from(Post).where("title", "=", "Ecto").limit(1);
      events.length = 0;
      assert.deepEqual(repo.toSql(query), {
        sql: `select ${columns} from "q_posts" where "title" = ${p(1)} limit ${p(2)}`,
        params: ["Ecto", 1],
      });
      assert.equal(events.length, 0);
      await repo.all(query);
      assert.equal(events.at(-1)?.sql, repo.toSql(query).sql);
      assert.ok(seen.includes(compileUnbound(query).queryId));

      assert.match(
        repo.toSql(Post).sql,
        /^SELECT "id", "title", "user_id", "views" FROM "q_posts"$/,
      );
      assert.deepEqual(
        repo.toSql(kysely.deleteFrom("q_posts").where("id", "=", 1)),
        { sql: `delete from "q_posts" where "id" = ${p(1)}`, params: [1] },
      );
      assert.deepEqual(repo.toSql(sql`SELECT ${1} AS one`).params, [1]);
      assert.throws(
        () => repo.toSql(42 as never),
        /Repo\.toSql expects a query/,
      );
    });

    test("the Repo's plugins see the query", async () => {
      const query = from(Post).where("id", ">", 0);
      await repo.all(query);
      assert.ok(seen.includes(compileUnbound(query).queryId));
    });

    test("exists and aggregate", async () => {
      assert.equal(
        await repo.exists(from(Post).where("title", "=", "Ecto")),
        true,
      );
      assert.equal(
        await repo.exists(from(Post).where("title", "=", "none")),
        false,
      );
      assert.equal(
        await repo.aggregate(from(Post).where("user_id", "=", ann.id), "count"),
        2,
      );
      assert.equal(
        Number(
          await repo.aggregate(
            from(Post).where("user_id", "=", ann.id),
            "sum",
            "views",
          ),
        ),
        4,
      );
    });

    test("writes run with exec, and are rejected by reads", async () => {
      const updated = await repo.exec(
        kysely
          .updateTable("q_posts")
          .set((eb) => ({ views: eb("views", "+", 10) }))
          .where("user_id", "=", ann.id),
      );
      assert.equal(updated.count, 2);
      const inserted = await repo.exec(
        kysely
          .insertInto("q_posts")
          .values({ title: "New", user_id: bob.id, views: 0 })
          .returning(["id", "title"]),
      );
      type _ = Expect<
        Equal<typeof inserted.rows, { id: number; title: string }[]>
      >;
      assert.equal(inserted.rows[0]?.title, "New");
      const views = await repo.all(
        from(Post).where("user_id", "=", ann.id).orderBy("id"),
      );
      assert.deepEqual(
        views.map((p) => p.views),
        [13, 11],
      );
      await assert.rejects(
        repo.all(kysely.deleteFrom("q_posts")),
        /Repo.all was given a Kysely delete query; run writes with Repo.exec/,
      );
      await assert.rejects(
        repo.query(kysely.deleteFrom("q_posts")),
        /run writes with Repo.exec/,
      );
      await assert.rejects(
        repo.exists(kysely.deleteFrom("q_posts")),
        /run writes with Repo.exec/,
      );
      assert.equal((await repo.all(Post)).length, 4);
    });

    test("updateAll and deleteAll refine with a from() subquery", async () => {
      const bobs = from(User)
        .clearSelect()
        .select("id")
        .where("email", "=", "bob@x");
      const { count } = await repo.updateAll(Post, { inc: { views: 1 } }, (q) =>
        q.where("user_id", "in", bobs),
      );
      assert.equal(count, 1);
      const deleted = await repo.deleteAll(Post, (q) =>
        q.where("user_id", "in", bobs),
      );
      assert.equal(deleted.count, 1);
    });

    test("preload refinements may use from() subqueries", async () => {
      const users = await repo.all(from(User).orderBy("id"));
      const loaded = await repo.preload(users, {
        posts: (q) =>
          q
            .where(
              "id",
              "in",
              from(Post).clearSelect().select("id").where("views", ">", 0),
            )
            .orderBy("id"),
      });
      assert.deepEqual(
        loaded.map((u) => u.posts.map((p) => p.title)),
        [["Ecto", "Elixir"], []],
      );
    });

    test("in a transaction, on its connection", async () => {
      const result = await repo.transact(async (tx) => {
        await tx.insertOrThrow(
          change(Post.new(), { title: "Draft", user_id: ann.id }),
        );
        const posts = await tx.all(from(Post).where("title", "=", "Draft"));
        const nested = await tx.transact(async (inner) => ({
          ok: true,
          value: await inner.oneOrThrow(
            from(Post).where("title", "=", "Draft"),
          ),
        }));
        return { ok: false, error: [posts.length, nested.ok] } as const;
      });
      assert.deepEqual(result, { ok: false, error: [1, true] });
      assert.equal(
        await repo.one(from(Post).where("title", "=", "Draft")),
        null,
      );
    });

    test("in a Multi", async () => {
      const result = await repo.transact(
        Multi.new<DB>()
          .all("posts", from(Post).where("user_id", "=", ann.id).orderBy("id"))
          .one("kysely", from(Post).where("title", "=", "Kysely"))
          .all("ids", from(Post).clearSelect().select("id"))
          .all("later", (changes) =>
            from(Post).where("id", "=", changes.kysely?.id ?? 0),
          )
          .exists("any", from(Post)),
      );
      assert.ok(result.ok);
      const { posts, kysely: one, ids, later } = result.value;
      type _posts = Expect<Equal<typeof posts, Infer<typeof Post>[]>>;
      type _one = Expect<Equal<typeof one, Infer<typeof Post> | null>>;
      type _ids = Expect<Equal<typeof ids, { id: number }[]>>;
      type _later = Expect<Equal<typeof later, Infer<typeof Post>[]>>;
      assert.deepEqual(
        posts.map((p) => p.title),
        ["Ecto", "Elixir"],
      );
      assert.equal(getMeta(one ?? {})?.schema, Post);
      assert.equal(ids.length, 3);
      assert.equal(later[0]?.title, "Kysely");
      assert.equal(result.value.any, true);
    });

    describe("in the test sandbox", () => {
      const box = sandbox(repo);

      test("queries run on the sandbox's transaction", async () => {
        await box.repo.insertOrThrow(
          change(Post.new(), { title: "Sandboxed", user_id: ann.id }),
        );
        const post = await repo.oneOrThrow(
          from(Post).where("title", "=", "Sandboxed"),
        );
        assert.equal(getMeta(post)?.schema, Post);
        assert.equal(
          (await box.repo.all(from(Post).where("title", "=", "Sandboxed")))
            .length,
          1,
        );
      });

      test("and are rolled back after it", async () => {
        assert.equal(
          await repo.one(from(Post).where("title", "=", "Sandboxed")),
          null,
        );
      });
    });
  });
}

suite(
  "queries on SQLite",
  (options) =>
    createRepo<DB>({
      adapter: sqlite(),
      database: ":memory:",
      poolSize: 1,
      ...options,
    }),
  "INTEGER PRIMARY KEY AUTOINCREMENT",
);

describe("queries on Postgres", { skip: skipWithoutPg }, () => {
  if (skipWithoutPg) return;
  suite("pool", (options) => connectPg<DB>(options), "bigserial PRIMARY KEY");
});
