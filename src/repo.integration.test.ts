// Ecto's integration_test/cases/repo.exs (Ecto.Integration.RepoTest), on ekto.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "kysely";
import { type AnyChangeset, Changeset, cast, change } from "./changeset.ts";
import { ConstraintError, NoResultsError, StaleEntryError } from "./errors.ts";
import {
  Barebone,
  Comment,
  CompositePk,
  Custom,
  from,
  type Item,
  integrationSuites,
  kysely,
  Order,
  Permalink,
  Post,
  PostUserCompositePk,
  User,
} from "./integration.test-helper.ts";
import { Multi } from "./multi.ts";
import { getMeta, type New, putMeta, schema, t } from "./schema.ts";
import { CastError } from "./type.ts";

const byId = <R extends { id: unknown }>(records: readonly R[]) =>
  [...records].sort((a, b) => Number(a.id) - Number(b.id));

/** Ecto's `RAW` schema of the read_after_writes test. */
const RAW = schema("comments", {
  id: t.id(),
  text: t.string({ nullable: true }),
  lock_version: t.integer({ nullable: true, readAfterWrites: true }),
});

integrationSuites("RepoTest", "ekto_int_repo", (s) => {
  const isPg = s.adapter === "postgres";
  // A plain row is the driver's: pg gives a bigint as a string, where Ecto gives an integer.
  const int8 = (n: number | null) => (isPg ? String(n) : n);

  test("all empty", async () => {
    assert.deepEqual(await s.repo.all(Post), []);
    assert.deepEqual(await s.repo.all(from(Post)), []);
  });

  test("all with in", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ title: "hello" }));

    assert.deepEqual(
      await repo.all(
        from(Post).where("title", "in", [
          sql.lit("1"),
          sql.lit("2"),
          sql.lit("3"),
        ]),
      ),
      [],
    );
    assert.equal(
      (
        await repo.all(
          from(Post).where("title", "in", [
            sql.lit("1"),
            sql.lit("hello"),
            sql.lit("3"),
          ]),
        )
      ).length,
      1,
    );
    assert.equal(
      (
        await repo.all(
          from(Post).where("title", "in", [
            sql.lit("1"),
            sql.val("hello"),
            sql.lit("3"),
          ]),
        )
      ).length,
      1,
    );
    assert.equal(
      (await repo.all(from(Post).where("title", "in", ["1", "hello", "3"])))
        .length,
      1,
    );
  });

  test("all with in: empty list", {}, async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ title: "hello" }));
    assert.deepEqual(await repo.all(from(Post).where("title", "in", [])), []);
    const none: string[] = [];
    assert.deepEqual(await repo.all(from(Post).where("title", "in", none)), []);

    assert.equal(
      (await repo.all(from(Post).where("title", "not in", []))).length,
      1,
    );
  });

  test("all with in: nil list", {}, async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ title: "hello" }));
    await assert.rejects(
      repo.all(from(Post).where("title", "in", null as never)),
      CastError,
    );
  });

  test("all using named from", async () => {
    await s.repo.insertOrThrow(Post.new({ title: "hello" }));
    const query = from(Post).where("posts.title", "=", "hello");
    assert.equal((await s.repo.all(query)).length, 1);
  });

  test("all without schema", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ title: "title1" }));
    await repo.insertOrThrow(Post.new({ title: "title2" }));

    assert.deepEqual(
      (await repo.all(from("posts").orderBy("title").select("title"))).map(
        (r) => r.title,
      ),
      ["title1", "title2"],
    );
    assert.equal(
      (await repo.all(from("posts").where("title", "=", "title1").select("id")))
        .length,
      1,
    );
  });

  test("insert, update and delete", async () => {
    const { repo } = s;
    const post = Post.new({ title: "insert, update, delete", visits: 1 });
    const meta = getMeta(post);

    const inserted = await repo.insertOrThrow(post);
    const updated = await repo.updateOrThrow(change(inserted, { visits: 2 }));

    const deleted = await repo.deleteOrThrow(updated);
    assert.deepEqual(getMeta(deleted), { ...meta, state: "deleted" });

    const reinserted = await repo.insertOrThrow(post);
    assert.deepEqual(getMeta(reinserted), { ...meta, state: "loaded" });

    const loaded = await repo.oneOrThrow(Post);
    assert.equal(getMeta(loaded)?.state, "loaded");
    assert.ok(loaded.inserted_at);
  });

  test("insert, update and delete with field source", async () => {
    const { repo } = s;
    const inserted = await repo.insertOrThrow(Permalink.new({ url: "url" }));
    assert.equal(inserted.url, "url");
    const updated = await repo.updateOrThrow(change(inserted, { url: "new" }));
    assert.equal(updated.url, "new");
    assert.equal((await repo.deleteOrThrow(updated)).url, "new");
  });

  test("insert, update and delete with composite pk", async () => {
    const { repo } = s;
    let c1 = await repo.insertOrThrow(
      CompositePk.new({ a: 1, b: 2, name: "first" }),
    );
    const c2 = await repo.insertOrThrow(
      CompositePk.new({ a: 1, b: 3, name: "second" }),
    );

    assert.deepEqual(
      await repo.one(from(CompositePk).orderBy(["a", "b"]).limit(1)),
      c1,
    );
    assert.deepEqual(
      await repo.one(
        from(CompositePk).orderBy("a", "desc").orderBy("b", "desc").limit(1),
      ),
      c2,
    );

    c1 = await repo.updateOrThrow(cast(c1, { name: "first change" }, ["name"]));
    assert.deepEqual(await repo.getByOrThrow(CompositePk, { a: 1, b: 2 }), c1);

    await repo.deleteOrThrow(c2);
    assert.deepEqual(await repo.all(CompositePk), [c1]);

    await assert.rejects(
      repo.get(CompositePk, []),
      /to have exactly one primary key/,
    );
    await assert.rejects(
      repo.getOrThrow(CompositePk, [1, 2]),
      /to have exactly one primary key/,
    );
  });

  test("insert, update and delete with associated composite pk", async () => {
    const { repo } = s;
    const user = await repo.insertOrThrow(User.new({}));
    const post = await repo.insertOrThrow(Post.new({ title: "post title" }));

    const userPost = await repo.insertOrThrow(
      PostUserCompositePk.new({ user_id: user.id, post_id: post.id }),
    );
    assert.deepEqual(
      await repo.getByOrThrow(PostUserCompositePk, {
        user_id: user.id,
        post_id: post.id,
      }),
      userPost,
    );
    await repo.deleteOrThrow(userPost);
    assert.deepEqual(await repo.all(PostUserCompositePk), []);
  });

  test("insert and update with changeset", async () => {
    const { repo } = s;
    const changeset = cast(
      Post.new({ visits: 13, title: "wrong" }),
      { title: "hello", temp: "unknown" },
      ["title", "temp"],
    );

    const post = await repo.insertOrThrow(changeset);
    assert.equal(post.visits, 13);
    assert.equal(post.title, "hello");
    assert.equal(post.temp, "unknown");
    let loaded = await repo.getOrThrow(Post, post.id);
    assert.equal(loaded.visits, 13);
    assert.equal(loaded.title, "hello");
    assert.equal(loaded.temp, "temp");

    const updated = await repo.updateOrThrow(
      cast(
        Object.assign(putMeta(post, {}), { visits: 17 }),
        { title: "world", temp: "unknown" },
        ["title", "temp"],
      ),
    );
    assert.equal(updated.visits, 17);
    assert.equal(updated.title, "world");
    assert.equal(updated.temp, "unknown");
    loaded = await repo.getOrThrow(Post, post.id);
    assert.equal(loaded.visits, 13);
    assert.equal(loaded.title, "world");
    assert.equal(loaded.temp, "temp");
  });

  test("insert and update with empty changeset", async () => {
    const { repo } = s;
    const permalink = await repo.insertOrThrow(cast(Permalink.new({}), {}, []));
    const changeset = cast(permalink, {}, []);
    assert.deepEqual(await repo.updateOrThrow(changeset), permalink);
    assert.deepEqual(await repo.updateOrThrow(changeset), permalink);
  });

  test("insert with no primary key", async () => {
    const { repo } = s;
    assert.equal((await repo.insertOrThrow(Barebone.new({}))).num, null);
    assert.equal((await repo.insertOrThrow(Barebone.new({ num: 13 }))).num, 13);
  });

  test("insert and update with changeset read after writes", async () => {
    const { repo } = s;
    const raw = await repo.insertOrThrow(cast(RAW.new({}), {}, []));
    const cid = raw.id;
    assert.equal(raw.lock_version, 1);

    await repo.updateAll(RAW, { set: { lock_version: 11 } }, (q) =>
      q.where("id", "=", String(cid)),
    );

    const updated = await repo.updateOrThrow(
      cast(raw, { text: "0" }, ["text"]),
    );
    assert.equal(updated.id, cid);
    assert.equal(updated.lock_version, 11);
    assert.equal(updated.text, "0");
  });

  test("insert autogenerates for custom type", async () => {
    const { repo } = s;
    const post = await repo.insertOrThrow(Post.new({ uuid: null }));
    assert.equal(post.uuid?.length, 36);
    assert.deepEqual(await repo.getBy(Post, { uuid: post.uuid }), post);
  });

  test("insert with user-assigned primary key", async () => {
    assert.equal((await s.repo.insertOrThrow(Post.new({ id: 1 }))).id, 1);
  });

  test("insert and update with user-assigned primary key in changeset", async () => {
    const { repo } = s;
    const post = await repo.insertOrThrow(
      cast(Post.new({ id: 11 }), { id: "13" }, ["id"]),
    );
    assert.equal(post.id, 13);
    assert.equal(
      (await repo.updateOrThrow(cast(post, { id: "15" }, ["id"]))).id,
      15,
    );
  });

  test("insert and fetch a schema with utc timestamps", async () => {
    const { repo } = s;
    const datetime = new Date(Math.floor(Date.now() / 1000) * 1000);
    await repo.insertOrThrow(User.new({ inserted_at: datetime }));
    assert.deepEqual(
      (await repo.all(User)).map((u) => u.inserted_at),
      [datetime],
    );
  });

  test("optimistic locking in update/delete operations", async () => {
    const { repo } = s;
    const baseComment = await repo.insertOrThrow(Comment.new({}));

    const changesetOk = cast(baseComment, { text: "foo.bar" }, [
      "text",
    ]).optimisticLock("lock_version");
    await repo.updateOrThrow(changesetOk);

    const changesetStale = cast(baseComment, { text: "foo.bat" }, [
      "text",
    ]).optimisticLock("lock_version");

    await assert.rejects(repo.updateOrThrow(changesetStale), StaleEntryError);
    await assert.rejects(repo.deleteOrThrow(changesetStale), StaleEntryError);
  });

  const incrementer = (value: number | null) =>
    value === null ? 1 : value + 1;

  test("optimistic locking in update operation with nil field", async () => {
    const { repo } = s;
    const baseComment = await repo.insertOrThrow(
      cast(Comment.new({}), { lock_version: null }, ["lock_version"]),
    );
    const changesetOk = cast(baseComment, { text: "foo.bar" }, [
      "text",
    ]).optimisticLock("lock_version", incrementer);

    const updated = await repo.updateOrThrow(changesetOk);
    assert.equal(updated.text, "foo.bar");
    assert.equal(updated.lock_version, 1);
  });

  test("optimistic locking in delete operation with nil field", async () => {
    const { repo } = s;
    const baseComment = await repo.insertOrThrow(
      cast(Comment.new({}), { lock_version: null }, ["lock_version"]),
    );
    const changesetOk = change(baseComment).optimisticLock(
      "lock_version",
      incrementer,
    );
    await repo.deleteOrThrow(changesetOk);
    assert.equal(await repo.get(Comment, baseComment.id), null);
  });

  test("unique constraint", async () => {
    const { repo } = s;
    let changeset = change(Post.new({}), { uuid: randomUUID() });
    assert.ok((await repo.insert(changeset)).ok);

    let exception = await rejection(repo.insert(changeset), ConstraintError);
    assert.match(
      exception.message,
      /constraint error when attempting to insert record/,
    );
    assert.match(exception.message, /'posts_uuid_index' \(uniqueConstraint\)/);
    assert.match(
      exception.message,
      /The changeset has not defined any constraint\./,
    );
    assert.match(exception.message, /call `uniqueConstraint`/);

    exception = await rejection(
      repo.insert(
        changeset.uniqueConstraint("uuid", { name: "posts_email_changeset" }),
      ),
      ConstraintError,
    );
    assert.match(
      exception.message,
      /constraint error when attempting to insert record/,
    );
    assert.match(
      exception.message,
      /'posts_email_changeset' \(uniqueConstraint\)/,
    );

    const result = await repo.insert(changeset.uniqueConstraint("uuid"));
    assert.ok(!result.ok);
    changeset = result.changeset;
    assert.deepEqual(changeset.errors, [
      {
        field: "uuid",
        message: "has already been taken",
        meta: { constraint: "unique", constraintName: "posts_uuid_index" },
      },
    ]);
    assert.equal(getMeta(changeset.data)?.state, "built");
  });

  test("unique constraint with binary_id", async () => {
    const { repo } = s;
    const changeset = change(Custom.new({}), { uuid: randomUUID() });
    assert.ok((await repo.insert(changeset)).ok);

    const result = await repo.insert(changeset.uniqueConstraint("uuid"));
    assert.ok(!result.ok);
    assert.deepEqual(result.changeset.errors, [
      {
        field: "uuid",
        message: "has already been taken",
        meta: { constraint: "unique", constraintName: "customs_uuid_index" },
      },
    ]);
    assert.equal(getMeta(result.changeset.data)?.state, "built");
  });

  test("foreign key constraint", {
    skip: s.excluded("foreign_key_constraint"),
  }, async () => {
    const { repo } = s;
    const changeset = change(Comment.new({ post_id: 0 }));

    let exception = await rejection(repo.insert(changeset), ConstraintError);
    assert.match(
      exception.message,
      /constraint error when attempting to insert record/,
    );
    assert.match(
      exception.message,
      /'comments_post_id_fkey' \(foreignKeyConstraint\)/,
    );
    assert.match(
      exception.message,
      /The changeset has not defined any constraint\./,
    );
    assert.match(exception.message, /call `foreignKeyConstraint`/);

    exception = await rejection(
      repo.insert(
        changeset.foreignKeyConstraint("post_id", {
          name: "comments_post_id_other",
        }),
      ),
      ConstraintError,
    );
    assert.match(
      exception.message,
      /constraint error when attempting to insert record/,
    );
    assert.match(
      exception.message,
      /'comments_post_id_other' \(foreignKeyConstraint\)/,
    );

    const result = await repo.insert(changeset.foreignKeyConstraint("post_id"));
    assert.ok(!result.ok);
    assert.deepEqual(result.changeset.errors, [
      {
        field: "post_id",
        message: "does not exist",
        meta: {
          constraint: "foreign",
          constraintName: "comments_post_id_fkey",
        },
      },
    ]);
  });

  test("no assoc constraint error", {
    skip: s.excluded("foreign_key_constraint"),
  }, async () => {
    const { repo } = s;
    const user = await repo.insertOrThrow(User.new({}));
    await repo.insertOrThrow(Permalink.new({ user_id: user.id }));

    const exception = await rejection(
      repo.deleteOrThrow(user),
      ConstraintError,
    );
    assert.match(
      exception.message,
      /constraint error when attempting to delete record/,
    );
    assert.match(
      exception.message,
      /'permalinks_user_id_fkey' \(foreignKeyConstraint\)/,
    );
    assert.match(
      exception.message,
      /The changeset has not defined any constraint\./,
    );
  });

  test("insert and update with embeds during failing child foreign key", {
    skip: s.excluded("foreign_key_constraint"),
  }, async () => {
    // ekto has no cast_assoc: Ecto's failing child, a permalink with post_id
    // 0, is here the order's own permalink_id.
    const { repo } = s;
    const orderChangeset = (
      order: New<typeof Order>,
      params: Record<string, unknown>,
    ) =>
      cast(order, params, ["permalink_id"])
        .castEmbed("item", {
          with: (item: New<typeof Item>, params) =>
            cast(item, params, ["price"]),
        })
        .foreignKeyConstraint("permalink_id");
    const isChangeset = (value: unknown): value is AnyChangeset =>
      value instanceof Changeset;

    const inserted = await repo.insert(
      orderChangeset(Order.new(), { item: { price: 10 }, permalink_id: 0 }),
    );
    assert.ok(!inserted.ok);
    assert.ok(isChangeset(inserted.changeset.changes.item));

    const order = await repo.insertOrThrow(orderChangeset(Order.new(), {}));
    const changeset = orderChangeset(order, {
      item: { price: 10 },
      permalink_id: 0,
    });
    assert.ok(isChangeset(changeset.changes.item));

    const updated = await repo.update(changeset);
    assert.ok(!updated.ok);
    assert.ok(isChangeset(updated.changeset.changes.item));
  });

  test("get(!)", async () => {
    const { repo } = s;
    const post1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const post2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    assert.deepEqual(await repo.get(Post, post1.id), post1);
    assert.deepEqual(await repo.get(Post, String(post2.id)), post2);

    assert.deepEqual(await repo.getOrThrow(Post, post1.id), post1);
    assert.deepEqual(await repo.getOrThrow(Post, String(post2.id)), post2);

    await repo.deleteOrThrow(post1);

    assert.equal(await repo.get(Post, post1.id), null);
    await assert.rejects(repo.getOrThrow(Post, post1.id), NoResultsError);
  });

  test("get(!) with binary_id", async () => {
    const { repo } = s;
    const custom = await repo.insertOrThrow(Custom.new({}));
    assert.equal((await repo.get(Custom, custom.bid))?.bid, custom.bid);
  });

  test("get_by(!)", async () => {
    const { repo } = s;
    const post1 = await repo.insertOrThrow(Post.new({ title: "1", visits: 1 }));
    const post2 = await repo.insertOrThrow(Post.new({ title: "2", visits: 2 }));

    assert.deepEqual(await repo.getBy(Post, { id: post1.id }), post1);
    assert.deepEqual(await repo.getBy(Post, { title: post1.title }), post1);
    assert.deepEqual(
      await repo.getBy(Post, { id: post1.id, title: post1.title }),
      post1,
    );
    assert.deepEqual(
      await repo.getBy(Post, { id: String(post2.id) as never }),
      post2,
    );
    assert.equal(await repo.getBy(Post, { title: "hey" }), null);
    assert.equal(await repo.getBy(Post, { id: post2.id, visits: 3 }), null);

    assert.deepEqual(await repo.getByOrThrow(Post, { id: post1.id }), post1);
    assert.deepEqual(
      await repo.getByOrThrow(Post, { title: post1.title }),
      post1,
    );
    assert.deepEqual(
      await repo.getByOrThrow(Post, { id: post1.id, visits: 1 }),
      post1,
    );
    assert.deepEqual(
      await repo.getByOrThrow(Post, { id: String(post2.id) as never }),
      post2,
    );

    assert.deepEqual(await repo.getByOrThrow(Post, { id: post1.id }), post1);

    await assert.rejects(
      repo.getByOrThrow(Post, { id: post2.id, title: "hey" }),
      NoResultsError,
    );
  });

  test("first, last and one(!)", async () => {
    const { repo } = s;
    const post1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const post2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    assert.deepEqual(await repo.one(from(Post).orderBy("id").limit(1)), post1);
    assert.deepEqual(
      await repo.one(from(Post).orderBy("id", "desc").limit(1)),
      post2,
    );

    assert.deepEqual(
      await repo.one(from(Post).orderBy("title").limit(1)),
      post1,
    );
    assert.deepEqual(
      await repo.one(from(Post).orderBy("title", "desc").limit(1)),
      post2,
    );

    assert.deepEqual(
      await repo.one(from(Post).orderBy("title", "desc").limit(1)),
      post2,
    );
    assert.deepEqual(
      await repo.one(from(Post).orderBy("title", "asc").limit(1)),
      post1,
    );

    const query = from(Post).where("id", "is", null);
    assert.equal(await repo.one(query.orderBy("id").limit(1)), null);
    assert.equal(await repo.one(query.orderBy("id", "desc").limit(1)), null);
    await assert.rejects(
      repo.oneOrThrow(query.orderBy("id").limit(1)),
      NoResultsError,
    );
    await assert.rejects(
      repo.oneOrThrow(query.orderBy("id", "desc").limit(1)),
      NoResultsError,
    );
  });

  test("exists?", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ title: "1", visits: 2 }));
    await repo.insertOrThrow(Post.new({ title: "2", visits: 1 }));

    assert.equal(
      await repo.exists(from(Post).where("title", "is not", null).limit(2)),
      true,
    );
    assert.equal(
      await repo.exists(from("posts").where("title", "=", "1").select("title")),
      true,
    );
    assert.equal(await repo.exists(from(Post).where("id", "is", null)), false);
    assert.equal(await repo.exists(from(Post).where("id", "is", null)), false);
    assert.equal(
      await repo.exists(
        from("posts")
          .select((eb) => ["visits", eb.fn.avg("visits").as("avg")])
          .groupBy("visits")
          .having((eb) => eb(eb.fn.avg("visits"), ">", 1)),
      ),
      true,
    );
  });

  test("aggregate", async () => {
    const { repo } = s;
    assert.equal(await repo.aggregate(Post, "max", "visits"), null);

    for (const visits of [10, 12, 14, 14])
      await repo.insertOrThrow(Post.new({ visits }));

    assert.equal(await repo.aggregate(Post, "max", "visits"), 14);
    assert.equal(await repo.aggregate(Post, "min", "visits"), 10);
    assert.equal(await repo.aggregate(Post, "count", "visits"), 4);
    assert.equal(String(await repo.aggregate(Post, "sum", "visits")), "50");

    assert.equal(
      await repo.aggregate(
        from(Post).orderBy("visits", "asc"),
        "max",
        "visits",
      ),
      14,
    );
    assert.equal(
      await repo.aggregate(
        from(Post).orderBy("visits", "asc").limit(2),
        "max",
        "visits",
      ),
      12,
    );
  });

  test("aggregate avg", { skip: s.excluded("decimal_precision") }, async () => {
    const { repo } = s;
    for (const visits of [10, 12, 14, 14])
      await repo.insertOrThrow(Post.new({ visits }));
    assert.match(String(await repo.aggregate(Post, "avg", "visits")), /^12\.5/);
  });

  test("aggregate with distinct", {
    skip: s.excluded("inline_order_by"),
  }, async () => {
    const { repo } = s;
    for (const visits of [10, 12, 14, 14])
      await repo.insertOrThrow(Post.new({ visits }));
    const query = from("posts")
      .select("visits")
      .orderBy("visits", "asc")
      .distinct();
    assert.equal(await repo.aggregate(query, "count", "visits"), 3);
  });

  test("insert all", {
    skip: s.excluded("insert_cell_wise_defaults"),
  }, async () => {
    const { repo } = s;
    assert.equal(
      (
        await repo.exec(
          kysely
            .insertInto("comments")
            .values([{ text: "1" }, { text: "2", lock_version: 2 }]),
        )
      ).count,
      2,
    );
    assert.deepEqual(
      await repo.insertAll(Comment, [
        { text: "3" },
        { text: "4", lock_version: 2 },
      ]),
      { count: 2, rows: [] },
    );
    assert.deepEqual(
      byId(await repo.all(Comment)).map((c) => [c.text, c.lock_version]),
      [
        ["1", 1],
        ["2", 2],
        ["3", 1],
        ["4", 2],
      ],
    );

    assert.deepEqual(await repo.insertAll(Post, []), { count: 0, rows: [] });
    assert.deepEqual(await repo.insertAll(Post, []), { count: 0, rows: [] });
  });

  test("insert all with empty rows", {
    skip: s.excluded("insert_cell_wise_defaults"),
  }, async () => {
    const { repo } = s;
    assert.deepEqual(await repo.insertAll(Post, [{}, {}]), {
      count: 2,
      rows: [],
    });
    assert.equal((await repo.all(Post)).length, 2);
  });

  test("insert all with returning with schema", {
    skip: s.excluded("insert_cell_wise_defaults"),
  }, async () => {
    const { repo } = s;
    assert.deepEqual(await repo.insertAll(Comment, [], { returning: true }), {
      count: 0,
      rows: [],
    });
    assert.deepEqual(await repo.insertAll(Comment, [], { returning: false }), {
      count: 0,
      rows: [],
    });

    let { count, rows } = await repo.insertAll(
      Comment,
      [{ text: "1" }, { text: "2" }],
      { returning: ["id", "text"] },
    );
    assert.equal(count, 2);
    assert.deepEqual(
      rows.map((c) => [c.text, getMeta(c)?.state]),
      [
        ["1", "loaded"],
        ["2", "loaded"],
      ],
    );

    ({ count, rows } = await repo.insertAll(
      Comment,
      [{ text: "3" }, { text: "4" }],
      { returning: true },
    ));
    assert.equal(count, 2);
    assert.deepEqual(
      rows.map((c) => [c.text, getMeta(c)?.state]),
      [
        ["3", "loaded"],
        ["4", "loaded"],
      ],
    );
  });

  test("insert all with returning with schema with field source", {
    skip: s.excluded("insert_cell_wise_defaults"),
  }, async () => {
    const { repo } = s;
    assert.deepEqual(await repo.insertAll(Permalink, [], { returning: true }), {
      count: 0,
      rows: [],
    });
    assert.deepEqual(
      await repo.insertAll(Permalink, [], { returning: false }),
      { count: 0, rows: [] },
    );

    let { count, rows } = await repo.insertAll(
      Permalink,
      [{ url: "1" }, { url: "2" }],
      { returning: ["id", "url"] },
    );
    assert.equal(count, 2);
    assert.deepEqual(
      rows.map((c) => [c.url, getMeta(c)?.state]),
      [
        ["1", "loaded"],
        ["2", "loaded"],
      ],
    );

    ({ count, rows } = await repo.insertAll(
      Permalink,
      [{ url: "3" }, { url: "4" }],
      { returning: true },
    ));
    assert.equal(count, 2);
    assert.deepEqual(
      rows.map((c) => [c.url, getMeta(c)?.state]),
      [
        ["3", "loaded"],
        ["4", "loaded"],
      ],
    );
  });

  test("insert all with returning without schema", {
    skip: s.excluded("insert_cell_wise_defaults"),
  }, async () => {
    const { rows, count } = await s.repo.exec(
      kysely
        .insertInto("comments")
        .values([{ text: "1" }, { text: "2" }])
        .returning(["id", "text"]),
    );
    assert.equal(count, 2);
    const [c1, c2] = rows;
    assert.ok(c1?.id);
    assert.equal(c1?.text, "1");
    assert.ok(c2?.id);
    assert.equal(c2?.text, "2");
  });

  test("insert all with dumping", {
    skip: s.excluded("insert_cell_wise_defaults"),
  }, async () => {
    const { repo } = s;
    const uuid = randomUUID();
    assert.deepEqual(await repo.insertAll(Post, [{ uuid }]), {
      count: 1,
      rows: [],
    });
    assert.deepEqual(
      (await repo.all(Post)).map((p) => [p.uuid, p.title]),
      [[uuid, null]],
    );
  });

  test("insert all autogenerates for binary_id type", {
    skip: s.excluded("insert_cell_wise_defaults"),
  }, async () => {
    const { repo } = s;
    const custom = await repo.insertOrThrow(Custom.new({ bid: null as never }));
    assert.ok(custom.bid);
    assert.ok(await repo.get(Custom, custom.bid));
    assert.ok(await repo.deleteOrThrow(custom));
    assert.equal(await repo.get(Custom, custom.bid), null);

    const uuid = randomUUID();
    assert.deepEqual(
      await repo.insertAll(Custom, [{ uuid }, { bid: custom.bid }]),
      { count: 2, rows: [] },
    );
    const customs = (await repo.all(Custom)).sort((a, b) =>
      a.uuid === null ? -1 : b.uuid === null ? 1 : 0,
    );
    const [c2, c1] = customs;
    assert.equal(c2?.uuid, null);
    assert.equal(c1?.uuid, uuid);
    assert.ok(c1?.bid && c2?.bid);
    assert.notEqual(custom.bid, c1?.bid);
    assert.equal(custom.bid, c2?.bid);
  });

  test("update all", async () => {
    const { repo } = s;
    const post1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const post2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const post3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    assert.deepEqual(await repo.updateAll(Post, { set: { title: "x" } }), {
      count: 3,
      rows: [],
    });

    for (const post of [post1, post2, post3])
      assert.equal((await repo.getOrThrow(Post, post.id)).title, "x");

    assert.equal(
      (await repo.exec(kysely.updateTable("posts").set({ title: null }))).count,
      3,
    );

    for (const post of [post1, post2, post3])
      assert.equal((await repo.getOrThrow(Post, post.id)).title, null);
  });

  test("update all with returning with schema", {
    skip: s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: id2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: id3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    let { count, rows } = await repo.updateAll(
      Post,
      { set: { title: "x" } },
      (q) => q.returningAll(),
    );
    assert.equal(count, 3);
    assert.deepEqual(
      byId(rows).map((p) => [p.id, p.title]),
      [
        [id1, "x"],
        [id2, "x"],
        [id3, "x"],
      ],
    );

    ({ count, rows } = await repo.updateAll(
      Post,
      { set: { visits: 11 } },
      (q) => q.returning(["id", "visits"]),
    ));
    assert.equal(count, 3);
    assert.deepEqual(
      byId(rows).map((p) => [p.id, p.title, p.visits]),
      [
        [id1, null, 11],
        [id2, null, 11],
        [id3, null, 11],
      ],
    );
  });

  test("update all with returning without schema", {
    skip: s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: id2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: id3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { count, rows } = await repo.exec(
      kysely
        .updateTable("posts")
        .set({ title: "x" })
        .returning(["id", "title"]),
    );
    assert.equal(count, 3);
    assert.deepEqual(byId(rows), [
      { id: int8(id1), title: "x" },
      { id: int8(id2), title: "x" },
      { id: int8(id3), title: "x" },
    ]);
  });

  test("update all with filter", async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: id2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: id3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    assert.deepEqual(
      await repo.updateAll(Post, { set: { visits: 17, title: "x" } }, (q) =>
        q.where((eb) => eb.or([eb("title", "=", "1"), eb("title", "=", "2")])),
      ),
      { count: 2, rows: [] },
    );

    for (const [id, title, visits] of [
      [id1, "x", 17],
      [id2, "x", 17],
      [id3, "3", null],
    ] as const) {
      const post = await repo.getOrThrow(Post, id);
      assert.equal(post.title, title);
      assert.equal(post.visits, visits);
    }
  });

  test("update all no entries", async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: id2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: id3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    assert.deepEqual(
      await repo.updateAll(Post, { set: { title: "x" } }, (q) =>
        q.where("title", "=", "4"),
      ),
      { count: 0, rows: [] },
    );

    assert.equal((await repo.getOrThrow(Post, id1)).title, "1");
    assert.equal((await repo.getOrThrow(Post, id2)).title, "2");
    assert.equal((await repo.getOrThrow(Post, id3)).title, "3");
  });

  test("update all increment syntax", async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(
      Post.new({ title: "1", visits: 0 }),
    );
    const { id: id2 } = await repo.insertOrThrow(
      Post.new({ title: "2", visits: 1 }),
    );

    assert.deepEqual(
      await repo.updateAll(Post, { inc: { visits: 2 } }, (q) =>
        q.where("id", "is not", null),
      ),
      { count: 2, rows: [] },
    );
    assert.equal((await repo.getOrThrow(Post, id1)).visits, 2);
    assert.equal((await repo.getOrThrow(Post, id2)).visits, 3);

    assert.deepEqual(
      await repo.updateAll(Post, { inc: { visits: -1 } }, (q) =>
        q.where("id", "is not", null),
      ),
      { count: 2, rows: [] },
    );
    assert.equal((await repo.getOrThrow(Post, id1)).visits, 1);
    assert.equal((await repo.getOrThrow(Post, id2)).visits, 2);
  });

  test("update all with casting and dumping on id type field", async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({}));
    assert.deepEqual(
      await repo.updateAll(Post, { set: { counter: String(id1) as never } }),
      { count: 1, rows: [] },
    );
    assert.equal((await repo.getOrThrow(Post, id1)).counter, id1);
  });

  test("update all with casting and dumping", async () => {
    const { repo } = s;
    const datetime = new Date("2014-01-16T20:26:51Z");
    const { id } = await repo.insertOrThrow(Post.new({}));

    assert.deepEqual(
      await repo.updateAll(Post, {
        set: { visits: 13, inserted_at: datetime },
      }),
      { count: 1, rows: [] },
    );
    const post = await repo.getOrThrow(Post, id);
    assert.equal(post.visits, 13);
    assert.deepEqual(post.inserted_at, datetime);
  });

  test("delete all", async () => {
    const { repo } = s;
    for (const title of ["1", "2", "3"])
      await repo.insertOrThrow(Post.new({ title }));
    assert.deepEqual(await repo.deleteAll(Post), { count: 3, rows: [] });
    assert.deepEqual(await repo.all(Post), []);
  });

  test("delete all with returning with schema", {
    skip: s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: id2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: id3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { count, rows } = await repo.deleteAll(Post, (q) => q.returningAll());
    assert.equal(count, 3);
    assert.deepEqual(
      byId(rows).map((p) => [p.id, p.title]),
      [
        [id1, "1"],
        [id2, "2"],
        [id3, "3"],
      ],
    );
  });

  test("delete all with returning without schema", {
    skip: s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: id2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: id3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { count, rows } = await repo.exec(
      kysely.deleteFrom("posts").returning(["id", "title"]),
    );
    assert.equal(count, 3);
    assert.deepEqual(byId(rows), [
      { id: int8(id1), title: "1" },
      { id: int8(id2), title: "2" },
      { id: int8(id3), title: "3" },
    ]);
  });

  test("delete all with filter", async () => {
    const { repo } = s;
    for (const title of ["1", "2", "3"])
      await repo.insertOrThrow(Post.new({ title }));

    assert.deepEqual(
      await repo.deleteAll(Post, (q) =>
        q.where((eb) => eb.or([eb("title", "=", "1"), eb("title", "=", "2")])),
      ),
      { count: 2, rows: [] },
    );
    assert.equal((await repo.all(Post)).length, 1);
  });

  test("delete all no entries", async () => {
    const { repo } = s;
    const { id: id1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: id2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: id3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    assert.deepEqual(
      await repo.deleteAll(Post, (q) => q.where("title", "=", "4")),
      { count: 0, rows: [] },
    );
    assert.equal((await repo.get(Post, id1))?.title, "1");
    assert.equal((await repo.get(Post, id2))?.title, "2");
    assert.equal((await repo.get(Post, id3))?.title, "3");
  });

  test("virtual field", async () => {
    const { id } = await s.repo.insertOrThrow(Post.new({ title: "1" }));
    assert.equal((await s.repo.get(Post, id))?.temp, "temp");
  });

  test("query select take with maps", async () => {
    const { repo } = s;
    const { id: pid1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: pid2 } = await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: pid3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    assert.deepEqual(
      await repo.all(from("posts").select(["title"]).orderBy("title")),
      [{ title: "1" }, { title: "2" }, { title: "3" }],
    );
    assert.deepEqual(
      await repo.all(from("posts").select(["id"]).orderBy("id")),
      [{ id: int8(pid1) }, { id: int8(pid2) }, { id: int8(pid3) }],
    );
  });

  test("query select field source", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Permalink.new({ url: "url" }));
    assert.deepEqual(
      (await repo.all(from("permalinks").select("url"))).map((r) => r.url),
      ["url"],
    );
    assert.deepEqual(
      (
        await repo.all(
          from("permalinks").select((eb) => eb.fn.count("url").as("n")),
        )
      ).map((r) => r.n),
      [int8(1)],
    );
  });

  test("query count distinct", {
    skip: s.excluded("distinct_count"),
  }, async () => {
    const { repo } = s;
    for (const title of ["1", "1", "2"])
      await repo.insertOrThrow(Post.new({ title }));

    assert.deepEqual(
      (
        await repo.all(
          from("posts").select((eb) => eb.fn.count("title").as("n")),
        )
      ).map((r) => r.n),
      [int8(3)],
    );
    assert.deepEqual(
      (
        await repo.all(
          from("posts").select((eb) => eb.fn.count("title").distinct().as("n")),
        )
      ).map((r) => r.n),
      [int8(2)],
    );
  });

  test("query where interpolation", async () => {
    const { repo } = s;
    const post1 = await repo.insertOrThrow(Post.new({ title: "hello" }));
    const post2 = await repo.insertOrThrow(Post.new({ title: "goodbye" }));

    assert.deepEqual(byId(await repo.all(from(Post))), [post1, post2]);
    assert.deepEqual(await repo.all(from(Post).where("title", "=", "hello")), [
      post1,
    ]);
    assert.deepEqual(
      await repo.all(
        from(Post)
          .where("title", "=", "hello")
          .where("id", "=", String(post1.id)),
      ),
      [post1],
    );

    const params0 = {};
    const params1 = { title: "hello" };
    const params2 = { title: "hello", id: post1.id };
    assert.deepEqual(
      byId(await repo.all(from(Post).where((eb) => eb.and(params0)))),
      [post1, post2],
    );
    assert.deepEqual(
      await repo.all(from(Post).where((eb) => eb.and(params1))),
      [post1],
    );
    assert.deepEqual(
      await repo.all(from(Post).where((eb) => eb.and(params2 as never))),
      [post1],
    );

    const post3 = await repo.insertOrThrow(
      Post.new({ title: "goodbye", uuid: null }),
    );
    const params3 = { title: "goodbye", uuid: post3.uuid };
    assert.deepEqual(
      await repo.all(from(Post).where((eb) => eb.and(params3 as never))),
      [post3],
    );
  });

  // upsert via insert

  const withTarget = s.excluded("with_conflict_target");
  const withoutTarget = s.excluded("without_conflict_target");

  test("upsert via insert: on conflict raise", async () => {
    const { repo } = s;
    const result = await repo.insert(Post.new({ title: "first" }), {
      onConflict: "raise",
    });
    assert.ok(result.ok);
    await assert.rejects(
      repo.insert(Post.new({ id: result.value.id, title: "second" }), {
        onConflict: "raise",
      }),
    );
  });

  test("upsert via insert: on conflict ignore", async () => {
    const { repo } = s;
    const post = Post.new({ title: "first", uuid: randomUUID() });
    const inserted = await repo.insertOrThrow(post, { onConflict: "nothing" });
    assert.ok(inserted.id);
    assert.equal(getMeta(inserted)?.state, "loaded");

    const notInserted = await repo.insertOrThrow(post, {
      onConflict: "nothing",
    });
    assert.equal(notInserted.id, null);
    assert.equal(getMeta(notInserted)?.state, "loaded");
  });

  test("upsert via insert: on conflict with inc", {
    skip: withTarget,
  }, async () => {
    const { repo } = s;
    const uuid = "6fa459ea-ee8a-3ca4-894e-db77e160355e";
    await repo.insertOrThrow(Post.new({ title: "first", uuid }));
    await repo.insertAll(Post, [{ title: "upsert", uuid }], {
      onConflict: { inc: { visits: 1 } },
      conflictTarget: ["uuid"],
    });
  });

  test("upsert via insert: on conflict ignore and conflict target", {
    skip: withTarget,
  }, async () => {
    const { repo } = s;
    const post = Post.new({ title: "first", uuid: randomUUID() });
    const inserted = await repo.insertOrThrow(post, {
      onConflict: "nothing",
      conflictTarget: ["uuid"],
    });
    assert.ok(inserted.id);

    await assert.rejects(
      repo.insert(post, { onConflict: "nothing", conflictTarget: ["id"] }),
    );

    const notInserted = await repo.insertOrThrow(post, {
      onConflict: "nothing",
      conflictTarget: ["uuid"],
    });
    assert.equal(notInserted.id, null);
  });

  for (const name of ["on conflict keyword list", "on conflict query"])
    test(`upsert via insert: ${name}`, {
      skip: withoutTarget,
    }, async () => {
      const { repo } = s;
      const onConflict = { set: { title: "second" } };
      const post = Post.new({ title: "first", uuid: randomUUID() });
      const inserted = await repo.insertOrThrow(post, { onConflict });
      assert.ok(inserted.id);

      const updated = await repo.insertOrThrow(post, { onConflict });
      assert.equal(updated.id, inserted.id);
      assert.notEqual(updated.title, "second");
      assert.equal((await repo.getOrThrow(Post, inserted.id)).title, "second");
    });

  for (const name of [
    "on conflict keyword list and conflict target",
    "on conflict query and conflict target",
  ])
    test(`upsert via insert: ${name}`, { skip: withTarget }, async () => {
      const { repo } = s;
      const onConflict = { set: { title: "second" } };
      const post = Post.new({ title: "first", uuid: randomUUID() });
      const inserted = await repo.insertOrThrow(post, {
        onConflict,
        conflictTarget: ["uuid"],
      });
      assert.ok(inserted.id);

      await assert.rejects(
        repo.insert(post, { onConflict, conflictTarget: ["id"] }),
      );

      const updated = await repo.insertOrThrow(post, {
        onConflict,
        conflictTarget: ["uuid"],
      });
      assert.equal(updated.id, inserted.id);
      assert.notEqual(updated.title, "second");
      assert.equal((await repo.getOrThrow(Post, inserted.id)).title, "second");
    });

  test("upsert via insert: on conflict keyword list and conflict target and returning", {
    skip: withTarget || s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const c1 = await repo.insertOrThrow(Post.new({}));
    const options = {
      onConflict: { set: { id: c1.id } },
      conflictTarget: ["id"] as const,
    };
    const c2 = await repo.insertOrThrow(Post.new({ id: c1.id }), {
      ...options,
      returning: ["id", "uuid"],
    });
    const c3 = await repo.insertOrThrow(Post.new({ id: c1.id }), {
      ...options,
      returning: true,
    });
    const c4 = await repo.insertOrThrow(Post.new({ id: c1.id }), {
      ...options,
      returning: false,
    });

    assert.equal(c2.uuid, c1.uuid);
    assert.equal(c3.uuid, c1.uuid);
    assert.notEqual(c4.uuid, c1.uuid);
  });

  test("upsert via insert: on conflict keyword list and conflict target and returning and field source", {
    skip: withTarget || s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    await repo.insertOrThrow(Permalink.new({ url: "old" }));
    const c1 = await repo.insertOrThrow(Permalink.new({ url: "old" }), {
      onConflict: { set: { url: "new1" } },
      conflictTarget: ["url"],
      returning: ["url"],
    });

    await repo.insertOrThrow(Permalink.new({ url: "old" }));
    const c2 = await repo.insertOrThrow(Permalink.new({ url: "old" }), {
      onConflict: { set: { url: "new2" } },
      conflictTarget: ["url"],
      returning: true,
    });

    assert.equal(c1.url, "new1");
    assert.equal(c2.url, "new2");
  });

  test("upsert via insert: on conflict ignore and returning", {
    skip: withTarget || s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const post = Post.new({ title: "first", uuid: randomUUID() });
    const inserted = await repo.insertOrThrow(post, {
      onConflict: "nothing",
      conflictTarget: ["uuid"],
    });
    assert.ok(inserted.id);

    const notInserted = await repo.insertOrThrow(post, {
      onConflict: "nothing",
      conflictTarget: ["uuid"],
      returning: true,
    });
    assert.equal(notInserted.id, null);
  });

  const replaceAll = async (conflictTarget?: readonly ["uuid"]) => {
    const { repo } = s;
    const first = Post.new({ title: "first", visits: 13, uuid: randomUUID() });
    const inserted = await repo.insertOrThrow(first, {
      onConflict: "replaceAll",
      conflictTarget,
    });
    assert.ok(inserted.id);

    const post = await repo.insertOrThrow(
      Post.new({ title: "updated", visits: 17, uuid: first.uuid }),
      { onConflict: "replaceAll", conflictTarget },
    );
    assert.notEqual(post.id, inserted.id);
    assert.equal(post.title, "updated");
    assert.equal(post.visits, 17);

    assert.deepEqual(
      (await repo.all(Post)).map((p) => [p.id, p.title, p.visits]),
      [[post.id, "updated", 17]],
    );
    assert.equal(await repo.aggregate(Post, "count", "id"), 1);
  };

  test(
    "upsert via insert: on conflict replace_all",
    { skip: withoutTarget },
    () => replaceAll(),
  );

  test(
    "upsert via insert: on conflict replace_all and conflict target",
    { skip: withTarget },
    () => replaceAll(["uuid"]),
  );

  // upsert via insert_all

  test("upsert via insert_all: on conflict raise", async () => {
    const { repo } = s;
    const post = { title: "first", uuid: randomUUID() };
    assert.deepEqual(
      await repo.insertAll(Post, [post], { onConflict: "raise" }),
      { count: 1, rows: [] },
    );
    await assert.rejects(repo.insertAll(Post, [post], { onConflict: "raise" }));
  });

  test("upsert via insert_all: on conflict ignore", async () => {
    const { repo } = s;
    const post = { title: "first", uuid: randomUUID() };
    assert.deepEqual(
      await repo.insertAll(Post, [post], { onConflict: "nothing" }),
      { count: 1, rows: [] },
    );
    const { count, rows } = await repo.insertAll(Post, [post], {
      onConflict: "nothing",
    });
    assert.ok(count === 0 || count === 1);
    assert.deepEqual(rows, []);
    assert.equal((await repo.all(Post)).length, 1);
  });

  test("upsert via insert_all: on conflict ignore and conflict target", {
    skip: withTarget,
  }, async () => {
    const { repo } = s;
    const post = { title: "first", uuid: randomUUID() };
    assert.deepEqual(
      await repo.insertAll(Post, [post], {
        onConflict: "nothing",
        conflictTarget: ["uuid"],
      }),
      { count: 1, rows: [] },
    );
    await assert.rejects(
      repo.insertAll(Post, [post], {
        onConflict: "nothing",
        conflictTarget: ["id"],
      }),
    );
    assert.deepEqual(
      await repo.insertAll(Post, [post], {
        onConflict: "nothing",
        conflictTarget: ["uuid"],
      }),
      { count: 0, rows: [] },
    );
  });

  for (const name of [
    "on conflict keyword list and conflict target",
    "on conflict query and conflict target",
  ])
    test(`upsert via insert_all: ${name}`, { skip: withTarget }, async () => {
      const { repo } = s;
      const onConflict = { set: { title: "second" } };
      const post = { title: "first", uuid: randomUUID() };
      assert.deepEqual(
        await repo.insertAll(Post, [post], {
          onConflict,
          conflictTarget: ["uuid"],
        }),
        { count: 1, rows: [] },
      );
      await assert.rejects(
        repo.insertAll(Post, [post], { onConflict, conflictTarget: ["id"] }),
      );
      assert.deepEqual(
        await repo.insertAll(Post, [post], {
          onConflict,
          conflictTarget: ["uuid"],
        }),
        { count: 1, rows: [] },
      );
      assert.deepEqual(
        (await repo.all(Post)).map((p) => p.title),
        ["second"],
      );
    });

  test("upsert via insert_all: on conflict keyword list and conflict target and returning and source field", {
    skip: withTarget || s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const options = {
      onConflict: { set: { url: "new" } },
      conflictTarget: ["url"],
      returning: ["url"],
    } as const;
    let { count, rows } = await repo.insertAll(
      Permalink,
      [{ url: "old" }],
      options,
    );
    assert.equal(count, 1);
    assert.deepEqual(
      rows.map((p) => p.url),
      ["old"],
    );
    ({ count, rows } = await repo.insertAll(
      Permalink,
      [{ url: "old" }],
      options,
    ));
    assert.equal(count, 1);
    assert.deepEqual(
      rows.map((p) => p.url),
      ["new"],
    );
  });

  test("upsert via insert_all: on conflict query and conflict target and returning", {
    skip: withTarget || s.excluded("returning"),
  }, async () => {
    const { repo } = s;
    const onConflict = { set: { title: "second" } };
    const post = { title: "first", uuid: randomUUID() };
    const first = await repo.insertAll(Post, [post], {
      onConflict,
      conflictTarget: ["uuid"],
      returning: ["id"],
    });
    assert.equal(first.count, 1);
    const id = first.rows[0]?.id;
    assert.ok(id);

    await assert.rejects(
      repo.insertAll(Post, [post], {
        onConflict,
        conflictTarget: ["id"],
        returning: ["id"],
      }),
    );

    const { count, rows } = await repo.insertAll(Post, [post], {
      onConflict,
      conflictTarget: ["uuid"],
      returning: ["id", "title"],
    });
    assert.equal(count, 1);
    assert.deepEqual(
      rows.map((p) => [p.id, p.title]),
      [[id, "second"]],
    );
  });

  test("upsert via insert_all: source (without an Ecto schema) on conflict query and conflict target", {
    skip: withTarget,
  }, async () => {
    const { repo } = s;
    const post = { title: "first", uuid: randomUUID() };
    const upsert = (column: "uuid" | "id") =>
      repo.exec(
        kysely
          .insertInto("posts")
          .values(post as never)
          .onConflict((oc) =>
            oc.column(column).doUpdateSet({ title: "second" }),
          ),
      );
    assert.equal((await upsert("uuid")).count, 1);
    await assert.rejects(upsert("id"));
    assert.equal((await upsert("uuid")).count, 1);
    assert.deepEqual(
      (await repo.all(Post)).map((p) => p.title),
      ["second"],
    );
  });

  const replaceAllMany = async (
    onConflict: "replaceAll" | { replaceAllExcept: ["id"] },
    conflictTarget: readonly ["uuid"] | undefined,
    ids: (first: number, second: number) => readonly [number, number],
    found: (first: number, second: number) => readonly [number, number],
  ) => {
    const { repo } = s;
    const postFirst = await repo.insertOrThrow(
      Post.new({ title: "first", public: true, uuid: randomUUID() }),
      { onConflict, conflictTarget },
    );
    const postSecond = await repo.insertOrThrow(
      Post.new({ title: "second", public: false, uuid: randomUUID() }),
      { onConflict, conflictTarget },
    );

    assert.ok(postFirst.id);
    assert.ok(postSecond.id);
    assert.equal(await repo.aggregate(Post, "count", "id"), 2);

    const [id1, id2] = ids(postFirst.id, postSecond.id);
    await repo.insertAll(
      Post,
      [
        { id: id1, title: "first_updated", visits: 1, uuid: postFirst.uuid },
        { id: id2, title: "second_updated", visits: 2, uuid: postSecond.uuid },
      ],
      { onConflict, conflictTarget },
    );
    assert.equal(await repo.aggregate(Post, "count", "id"), 2);

    const [get1, get2] = found(postFirst.id, postSecond.id);
    const updatedFirst = await repo.get(Post, get1);
    assert.equal(updatedFirst?.title, "first_updated");
    assert.equal(updatedFirst?.visits, 1);

    const updatedSecond = await repo.get(Post, get2);
    assert.equal(updatedSecond?.title, "second_updated");
    assert.equal(updatedSecond?.visits, 2);
  };

  test(
    "upsert via insert_all: on conflict replace_all",
    { skip: withoutTarget },
    () =>
      replaceAllMany(
        "replaceAll",
        undefined,
        (a, b) => [a + 2, b + 2],
        (a, b) => [a + 2, b + 2],
      ),
  );

  test(
    "upsert via insert_all: on conflict replace_all and conflict_target",
    { skip: withTarget },
    () =>
      replaceAllMany(
        "replaceAll",
        ["uuid"],
        (_, b) => [b + 1, b + 2],
        (_, b) => [b + 1, b + 2],
      ),
  );

  test(
    "upsert via insert_all: on conflict replace_all_except",
    { skip: withoutTarget },
    () =>
      replaceAllMany(
        { replaceAllExcept: ["id"] },
        undefined,
        (a, b) => [a + 2, b + 2],
        (a, b) => [a, b],
      ),
  );

  test(
    "upsert via insert_all: on conflict replace_all_except and conflict_target",
    { skip: withTarget },
    () =>
      replaceAllMany(
        { replaceAllExcept: ["id"] },
        ["uuid"],
        (a, b) => [a + 2, b + 2],
        (a, b) => [a, b],
      ),
  );

  test("upsert via insert_all: on conflict replace and conflict_target", {
    skip: withTarget,
  }, async () => {
    const { repo } = s;
    const onConflict = { replace: ["title", "visits"] } as const;
    const conflictTarget = ["uuid"] as const;
    const postFirst = await repo.insertOrThrow(
      Post.new({
        title: "first",
        visits: 10,
        public: true,
        uuid: randomUUID(),
      }),
      { onConflict, conflictTarget },
    );
    const postSecond = await repo.insertOrThrow(
      Post.new({
        title: "second",
        visits: 20,
        public: false,
        uuid: randomUUID(),
      }),
      { onConflict, conflictTarget },
    );

    assert.ok(postFirst.id);
    assert.ok(postSecond.id);
    assert.equal(await repo.aggregate(Post, "count", "id"), 2);

    await repo.insertAll(
      Post,
      [
        {
          id: postFirst.id,
          title: "first_updated",
          visits: 11,
          public: false,
          uuid: postFirst.uuid,
        },
        {
          id: postSecond.id,
          title: "second_updated",
          visits: 21,
          public: true,
          uuid: postSecond.uuid,
        },
      ],
      { onConflict, conflictTarget },
    );
    assert.equal(await repo.aggregate(Post, "count", "id"), 2);

    const updatedFirst = await repo.get(Post, postFirst.id);
    assert.equal(updatedFirst?.title, "first_updated");
    assert.equal(updatedFirst?.visits, 11);
    assert.equal(updatedFirst?.public, true);

    const updatedSecond = await repo.get(Post, postSecond.id);
    assert.equal(updatedSecond?.title, "second_updated");
    assert.equal(updatedSecond?.visits, 21);
    assert.equal(updatedSecond?.public, false);
  });

  // transact/2 with function

  test("transact/2 with function: return ok", async () => {
    const { repo } = s;
    const result = await repo.transact(async (tx) => {
      const post1 = await tx.insertOrThrow(Post.new({ title: "1" }));
      const post2 = await tx.insertOrThrow(Post.new({ title: "2" }));
      return { ok: true, value: [post1, post2] } as const;
    });
    assert.ok(result.ok);
    assert.deepEqual(byId(await repo.all(Post)), result.value);
  });

  test("transact/2 with function: return error", async () => {
    const { repo } = s;
    assert.deepEqual(
      await repo.transact(async (tx) => {
        await tx.insertOrThrow(Post.new({ title: "1" }));
        await tx.insertOrThrow(Post.new({ title: "2" }));
        return { ok: false, error: "oops" } as const;
      }),
      { ok: false, error: "oops" },
    );
    assert.deepEqual(await repo.all(Post), []);
  });

  test("transact/2 with function: raise error", async () => {
    const { repo } = s;
    await assert.rejects(
      repo.transact(async (tx) => {
        await tx.insertOrThrow(Post.new({ title: "1" }));
        await tx.insertOrThrow(Post.new({ title: "2" }));
        throw new Error("oops");
      }),
      { message: "oops" },
    );
    assert.deepEqual(await repo.all(Post), []);
  });

  // transact/2 with multi

  test("transact/2 with multi: ok", async () => {
    const { repo } = s;
    const multi = Multi.new()
      .insert("post1", Post.new({ title: "1" }))
      .insert("post2", Post.new({ title: "2" }));
    const result = await repo.transact(multi);
    assert.ok(result.ok);
    assert.deepEqual(byId(await repo.all(Post)), [
      result.value.post1,
      result.value.post2,
    ]);
  });

  test("transact/2 with multi: error", async () => {
    const { repo } = s;
    const changeset = change(Post.new({})).addError("title", "invalid");
    const multi = Multi.new()
      .insert("post1", Post.new({ title: "1" }))
      .insert("post2", () => changeset);

    const result = await repo.transact(multi);
    assert.ok(!result.ok);
    assert.equal(result.step, "post2");
    assert.equal(result.changesSoFar.post1?.title, "1");
    assert.equal((result.error as typeof changeset).valid, false);
  });
});

async function rejection<E extends Error>(
  promise: Promise<unknown>,
  type: new (...args: never[]) => E,
): Promise<E> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof type, `expected a ${type.name}, got ${error}`);
    return error;
  }
  assert.fail(`expected a ${type.name}`);
}
