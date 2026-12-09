// Ported from Ecto's integration_test/cases/preload.exs (Ecto.Integration.PreloadTest).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertNotLoaded,
  assertRecord,
  assertRecords,
  Comment,
  Custom,
  describeIntegration,
  exactly,
  from,
  Permalink,
  Post,
  PostsUsers,
  sortById,
  User,
} from "./assoc-integration.test-helper.ts";
import { customPreload, type Preloaded } from "./association.ts";
import { SchemaMismatchError } from "./errors.ts";
import { preload } from "./query.ts";
import { getMeta, putMeta } from "./schema.ts";

describeIntegration("PreloadTest", "ekto_port_preload", (ctx) => {
  test("preload with parameter from select_merge", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "p1" }));
    await repo.insertOrThrow(Comment.new({ text: "c1", post_id: p1.id }));

    const comments = await repo.all(
      from(Comment, { preload: "post" }).select("comments.post_id as post_id"),
    );

    const [c] = exactly(comments, 1);
    assert.equal(c.text, "c1");
    assert.equal(c.post?.title, "p1");
  });

  test("preload has_many", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: p1.id }),
    );
    const { id: cid3 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p2.id }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p1.id }),
    );
    const { id: cid4 } = await repo.insertOrThrow(
      Comment.new({ text: "3", post_id: p2.id }),
    );

    assertNotLoaded(p1, "comments");

    const [q3, q1, q2] = exactly(
      await repo.preload([p3, p1, p2], "comments"),
      3,
    );
    assertRecords(sortById(q1.comments), Comment, [cid1, cid2]);
    assertRecords(sortById(q2.comments), Comment, [cid3, cid4]);
    assert.deepEqual(q3.comments, []);
  });

  test("preload has_many multiple times", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: p1.id }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p1.id }),
    );

    let [a, b] = exactly(await repo.preload([p1, p1], "comments"), 2);
    assert.deepEqual(a, b);
    assertRecords(sortById(a.comments), Comment, [cid1, cid2]);

    [a, b] = exactly(await repo.preload([a, a], "comments"), 2);
    assert.deepEqual(a, b);
    assertRecords(sortById(a.comments), Comment, [cid1, cid2]);
  });

  test("preload has_one", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: pid1 } = await repo.insertOrThrow(
      Permalink.new({ url: "1", post_id: p1.id }),
    );
    await repo.insertOrThrow(Permalink.new({ url: "2", post_id: null }));
    const { id: pid3 } = await repo.insertOrThrow(
      Permalink.new({ url: "3", post_id: p3.id }),
    );

    assertNotLoaded(p1, "permalink");
    assertNotLoaded(p2, "permalink");

    const [q3, q1, q2] = exactly(
      await repo.preload([p3, p1, p2], "permalink"),
      3,
    );
    assertRecord(q1.permalink, Permalink, pid1);
    assert.ok(!q2.permalink);
    assertRecord(q3.permalink, Permalink, pid3);
  });

  test("preload belongs_to", async () => {
    const repo = ctx.repo;
    const { id: pid1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    await repo.insertOrThrow(Post.new({ title: "2" }));
    const { id: pid3 } = await repo.insertOrThrow(Post.new({ title: "3" }));

    const pl1 = await repo.insertOrThrow(
      Permalink.new({ url: "1", post_id: pid1 }),
    );
    const pl2 = await repo.insertOrThrow(
      Permalink.new({ url: "2", post_id: null }),
    );
    const pl3 = await repo.insertOrThrow(
      Permalink.new({ url: "3", post_id: pid3 }),
    );
    assertNotLoaded(pl1, "post");

    const [l3, l1, l2] = exactly(
      await repo.preload([pl3, pl1, pl2], "post"),
      3,
    );
    assertRecord(l1.post, Post, pid1);
    assert.ok(!l2.post);
    assertRecord(l3.post, Post, pid3);
  });

  test("preload multiple belongs_to", async () => {
    const repo = ctx.repo;
    const { id: uid } = await repo.insertOrThrow(User.new({ name: "foo" }));
    const { id: pid } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: cid } = await repo.insertOrThrow(
      Comment.new({ post_id: pid, author_id: uid }),
    );

    const comment = await repo.getOrThrow(Comment, cid);
    const loaded = await repo.preload(comment, ["author", "post"]);
    assert.equal(loaded.author?.id, uid);
    assert.equal(loaded.post?.id, pid);
  });

  test("preload belongs_to with shared parent", async () => {
    const repo = ctx.repo;
    const { id: pid1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: pid2 } = await repo.insertOrThrow(Post.new({ title: "2" }));

    const c1 = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: pid1 }),
    );
    const c2 = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: pid1 }),
    );
    const c3 = await repo.insertOrThrow(
      Comment.new({ text: "3", post_id: pid2 }),
    );

    const [d3, d1, d2] = exactly(await repo.preload([c3, c1, c2], "post"), 3);
    assertRecord(d1.post, Post, pid1);
    assertRecord(d2.post, Post, pid1);
    assertRecord(d3.post, Post, pid2);
  });

  test("preload many_to_many", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: uid1 } = await repo.insertOrThrow(User.new({ name: "1" }));
    const { id: uid3 } = await repo.insertOrThrow(User.new({ name: "2" }));
    const { id: uid2 } = await repo.insertOrThrow(User.new({ name: "2" }));
    const { id: uid4 } = await repo.insertOrThrow(User.new({ name: "3" }));

    await repo.insertAll(PostsUsers, [
      { post_id: p1.id, user_id: uid1 },
      { post_id: p1.id, user_id: uid2 },
      { post_id: p2.id, user_id: uid3 },
      { post_id: p2.id, user_id: uid4 },
      { post_id: p3.id, user_id: uid1 },
      { post_id: p3.id, user_id: uid4 },
    ]);

    assertNotLoaded(p1, "users");

    const [q1, q2, q3] = exactly(await repo.preload([p1, p2, p3], "users"), 3);
    assertRecords(sortById(q1.users), User, [uid1, uid2]);
    assertRecords(sortById(q2.users), User, [uid3, uid4]);
    assertRecords(sortById(q3.users), User, [uid1, uid4]);
  });

  test("preload has_many through", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({}));
    const p2 = await repo.insertOrThrow(Post.new({}));
    const pid1 = p1.id;
    const pid2 = p2.id;

    const { id: uid1 } = await repo.insertOrThrow(User.new({ name: "foo" }));
    const { id: uid2 } = await repo.insertOrThrow(User.new({ name: "bar" }));

    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: uid1 }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: uid1 }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: uid2 }));
    await repo.insertOrThrow(Comment.new({ post_id: pid2, author_id: uid2 }));

    const [q1, q2] = exactly(
      await repo.preload([p1, p2], "comments_authors"),
      2,
    );

    // Through was preloaded
    const [u1, u2] = exactly(sortById(q1.comments_authors), 2);
    assert.equal(u1.id, uid1);
    assert.equal(u2.id, uid2);

    const [u2b] = exactly(q2.comments_authors, 1);
    assert.equal(u2b.id, uid2);

    // But we also preloaded everything along the way
    type Along = Preloaded<typeof Post, { comments: "author" }>;
    const [c1, c2, c3] = exactly(
      sortById((q1 as unknown as Along).comments),
      3,
    );
    assert.equal(c1.author?.id, uid1);
    assert.equal(c2.author?.id, uid1);
    assert.equal(c3.author?.id, uid2);

    const [c4] = exactly((q2 as unknown as Along).comments, 1);
    assert.equal(c4.author?.id, uid2);
  });

  test("preload has_one through", async () => {
    const repo = ctx.repo;
    const { id: pid1 } = await repo.insertOrThrow(Post.new({}));
    const { id: pid2 } = await repo.insertOrThrow(Post.new({}));

    const { id: lid1 } = await repo.insertOrThrow(
      Permalink.new({ post_id: pid1, url: "1" }),
    );
    const { id: lid2 } = await repo.insertOrThrow(
      Permalink.new({ post_id: pid2, url: "2" }),
    );

    const c1 = await repo.insertOrThrow(Comment.new({ post_id: pid1 }));
    const c2 = await repo.insertOrThrow(Comment.new({ post_id: pid1 }));
    const c3 = await repo.insertOrThrow(Comment.new({ post_id: pid2 }));

    const [d1, d2, d3] = exactly(
      await repo.preload([c1, c2, c3], "post_permalink"),
      3,
    );

    type Along = Preloaded<typeof Comment, { post: "permalink" }>;
    const [e1, e2, e3] = [d1, d2, d3] as unknown as [Along, Along, Along];

    // Through was preloaded
    assert.equal(e1.post?.id, pid1);
    assert.equal(e1.post?.permalink?.id, lid1);
    assert.equal(d1.post_permalink?.id, lid1);

    assert.equal(e2.post?.id, pid1);
    assert.equal(e2.post?.permalink?.id, lid1);
    assert.equal(d2.post_permalink?.id, lid1);

    assert.equal(e3.post?.id, pid2);
    assert.equal(e3.post?.permalink?.id, lid2);
    assert.equal(d3.post_permalink?.id, lid2);
  });

  test("preload through with nil association", async () => {
    const repo = ctx.repo;
    const c = await repo.insertOrThrow(Comment.new({ post_id: null }));

    const d = await repo.preload(c, ["post", "post_permalink"]);
    assert.equal(d.post, null);
    assert.equal(d.post_permalink, null);

    const e = await repo.preload(d, ["post", "post_permalink"]);
    assert.equal(e.post, null);
    assert.equal(e.post_permalink, null);
  });

  test("preload through with nil struct", async () => {
    const repo = ctx.repo;
    const c = await repo.insertOrThrow(Comment.new({}));
    const [d, nil] = exactly(
      await repo.preload([c, null], ["post", "post_permalink"]),
      2,
    );
    assert.equal(getMeta(d as object)?.schema, Comment);
    assert.equal(nil, null);
  });

  test("preload has_many through-through", async () => {
    const repo = ctx.repo;
    const { id: pid1 } = await repo.insertOrThrow(Post.new({}));
    const { id: pid2 } = await repo.insertOrThrow(Post.new({}));

    const l1 = await repo.insertOrThrow(
      Permalink.new({ post_id: pid1, url: "1" }),
    );
    const l2 = await repo.insertOrThrow(
      Permalink.new({ post_id: pid2, url: "2" }),
    );

    const { id: uid1 } = await repo.insertOrThrow(User.new({ name: "foo" }));
    const { id: uid2 } = await repo.insertOrThrow(User.new({ name: "bar" }));

    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: uid1 }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: uid1 }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: uid2 }));
    await repo.insertOrThrow(Comment.new({ post_id: pid2, author_id: uid2 }));

    // With assoc query
    const [m1, m2] = exactly(
      await repo.preload([l1, l2], "post_comments_authors"),
      2,
    );

    // Through was preloaded
    const [u1, u2] = exactly(sortById(m1.post_comments_authors), 2);
    assert.equal(u1.id, uid1);
    assert.equal(u2.id, uid2);

    const [u2b] = exactly(m2.post_comments_authors, 1);
    assert.equal(u2b.id, uid2);

    // But we also preloaded everything along the way
    type Along = Preloaded<typeof Permalink, { post: "comments" }>;
    assert.equal((m1 as unknown as Along).post?.id, pid1);
    assert.notDeepEqual((m1 as unknown as Along).post?.comments, []);

    assert.equal((m2 as unknown as Along).post?.id, pid2);
    assert.notDeepEqual((m2 as unknown as Along).post?.comments, []);
  });

  test("preload has_many through many_to_many", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({}));
    const p2 = await repo.insertOrThrow(Post.new({}));

    const { id: uid1 } = await repo.insertOrThrow(User.new({ name: "foo" }));
    const { id: uid2 } = await repo.insertOrThrow(User.new({ name: "bar" }));

    await repo.insertAll(PostsUsers, [
      { post_id: p1.id, user_id: uid1 },
      { post_id: p1.id, user_id: uid2 },
      { post_id: p2.id, user_id: uid2 },
    ]);

    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ author_id: uid1 }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ author_id: uid1 }),
    );
    const { id: cid3 } = await repo.insertOrThrow(
      Comment.new({ author_id: uid2 }),
    );
    const { id: cid4 } = await repo.insertOrThrow(
      Comment.new({ author_id: uid2 }),
    );

    const [q1, q2] = exactly(await repo.preload([p1, p2], "users_comments"), 2);

    // Through was preloaded
    const [c1, c2, c3, c4] = exactly(sortById(q1.users_comments), 4);
    assert.equal(c1.id, cid1);
    assert.equal(c2.id, cid2);
    assert.equal(c3.id, cid3);
    assert.equal(c4.id, cid4);

    const [c3b, c4b] = exactly(sortById(q2.users_comments), 2);
    assert.equal(c3b.id, cid3);
    assert.equal(c4b.id, cid4);

    // But we also preloaded everything along the way
    type Along = Preloaded<typeof Post, "users">;
    const [u1, u2] = exactly(sortById((q1 as unknown as Along).users), 2);
    assert.equal(u1.id, uid1);
    assert.equal(u2.id, uid2);

    const [u2b] = exactly((q2 as unknown as Along).users, 1);
    assert.equal(u2b.id, uid2);
  });

  // Empties

  test("preload empty", async () => {
    const repo = ctx.repo;
    assert.deepEqual(
      await repo.preload([] as InstanceType<typeof Post>[], "comments"),
      [],
    );
  });

  test("preload has_many with no associated entries", async () => {
    const repo = ctx.repo;
    const p = await repo.preload(
      await repo.insertOrThrow(Post.new({ title: "1" })),
      "comments",
    );

    assert.equal(p.title, "1");
    assert.deepEqual(p.comments, []);
  });

  test("preload has_one with no associated entries", async () => {
    const repo = ctx.repo;
    const p = await repo.preload(
      await repo.insertOrThrow(Post.new({ title: "1" })),
      "permalink",
    );

    assert.equal(p.title, "1");
    assert.equal(p.permalink, null);
  });

  test("preload belongs_to with no associated entry", async () => {
    const repo = ctx.repo;
    const c = await repo.preload(
      await repo.insertOrThrow(Comment.new({ text: "1" })),
      "post",
    );

    assert.equal(c.text, "1");
    assert.equal(c.post, null);
  });

  test("preload many_to_many with no associated entries", async () => {
    const repo = ctx.repo;
    const p = await repo.preload(
      await repo.insertOrThrow(Post.new({ title: "1" })),
      "users",
    );

    assert.equal(p.title, "1");
    assert.deepEqual(p.users, []);
  });

  // With queries

  test("preload with 1-arity function", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: p1.id }),
    );
    const { id: cid3 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p2.id }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p1.id }),
    );
    const { id: cid4 } = await repo.insertOrThrow(
      Comment.new({ text: "3", post_id: p2.id }),
    );

    const [pe3, pe1, pe2] = exactly(
      await repo.preload([p3, p1, p2], {
        comments: customPreload(() => repo.all(Comment)),
      }),
      3,
    );

    assertRecords(pe1.comments, Comment, [cid1, cid2]);
    assertRecords(pe2.comments, Comment, [cid3, cid4]);
    assert.deepEqual(pe3.comments, []);
  });

  test("preload with 2-arity function", async () => {
    const repo = ctx.repo;
    const p = await repo.insertOrThrow(Post.new({ title: "1" }));
    const c1 = await repo.insertOrThrow(Comment.new({ post_id: p.id }));
    const c2 = await repo.insertOrThrow(Comment.new({ post_id: p.id }));

    const preloader = (parentIds: readonly number[]) =>
      repo.all(from(Comment).where("post_id", "in", parentIds).orderBy("id"));

    const loaded = await repo.preload(p, {
      comments: customPreload(preloader),
    });
    assert.ok(loaded);
    assert.deepEqual(loaded.comments, [c1, c2]);
  });

  test("preload many_to_many with function", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: uid1 } = await repo.insertOrThrow(User.new({ name: "1" }));
    const { id: uid3 } = await repo.insertOrThrow(User.new({ name: "2" }));
    const { id: uid2 } = await repo.insertOrThrow(User.new({ name: "2" }));
    const { id: uid4 } = await repo.insertOrThrow(User.new({ name: "3" }));

    await repo.insertAll(PostsUsers, [
      { post_id: p1.id, user_id: uid1 },
      { post_id: p1.id, user_id: uid2 },
      { post_id: p2.id, user_id: uid3 },
      { post_id: p2.id, user_id: uid4 },
      { post_id: p3.id, user_id: uid1 },
      { post_id: p3.id, user_id: uid4 },
    ]);

    const wrongPreloader = (postIds: readonly number[]) =>
      repo.all(
        from("users as u")
          .innerJoin("posts_users as pu", (join) => join.onTrue())
          .where("pu.post_id", "in", postIds)
          .whereRef("pu.user_id", "=", "u.id")
          .orderBy("u.id")
          .select("u.id"),
      );

    await assert.rejects(
      // @ts-expect-error: the loader of a many-to-many association returns pairs
      repo.preload([p1, p2, p3], { users: customPreload(wrongPreloader) }),
      /the customPreload loader of users must return an array of \[ownerKey, record\] pairs/,
    );

    const rightPreloader = async (postIds: readonly number[]) => {
      const rows = await repo.all(
        from("users as u")
          .innerJoin("posts_users as pu", (join) => join.onTrue())
          .where("pu.post_id", "in", postIds)
          .whereRef("pu.user_id", "=", "u.id")
          .orderBy("u.id")
          .select(["pu.post_id", "u.id"]),
      );
      return rows.map((row) => [row.post_id, { id: Number(row.id) }] as const);
    };

    const [q1, q2, q3] = exactly(
      await repo.preload([p1, p2, p3], {
        users: customPreload(rightPreloader) as never,
      }),
      3,
    );
    assert.deepEqual(q1.users, [{ id: uid1 }, { id: uid2 }]);
    assert.deepEqual(q2.users, [{ id: uid3 }, { id: uid4 }]);
    assert.deepEqual(q3.users, [{ id: uid1 }, { id: uid4 }]);
  });

  test("preload with query", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: p1.id }),
    );
    const { id: cid3 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p2.id }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p1.id }),
    );
    const { id: cid4 } = await repo.insertOrThrow(
      Comment.new({ text: "3", post_id: p2.id }),
    );

    assertNotLoaded(p1, "comments");

    // With empty query
    {
      const [pe3, pe1, pe2] = exactly(
        await repo.preload([p3, p1, p2], {
          comments: (q) => q.where((eb) => eb.lit(false)),
        }),
        3,
      );
      assert.deepEqual(pe1.comments, []);
      assert.deepEqual(pe2.comments, []);
      assert.deepEqual(pe3.comments, []);
    }

    // With custom ordered query
    {
      const [pe3, pe1, pe2] = exactly(
        await repo.preload([p3, p1, p2], {
          comments: (q) => q.orderBy("text", "desc"),
        }),
        3,
      );
      assertRecords(pe1.comments, Comment, [cid2, cid1]);
      assertRecords(pe2.comments, Comment, [cid4, cid3]);
      assert.deepEqual(pe3.comments, []);
    }

    // With custom ordered query with preload
    {
      const [pe3, pe1, pe2] = exactly(
        await repo.preload([p3, p1, p2], {
          comments: [(q) => q.orderBy("text", "desc"), "post"],
        }),
        3,
      );
      const [c2, c1] = exactly(pe1.comments, 2);
      const [c4, c3] = exactly(pe2.comments, 2);
      assertRecords([c2, c1], Comment, [cid2, cid1]);
      assertRecords([c4, c3], Comment, [cid4, cid3]);
      assert.deepEqual(pe3.comments, []);

      assert.equal(c1.post?.title, "1");
      assert.equal(c2.post?.title, "1");
      assert.equal(c3.post?.title, "2");
      assert.equal(c4.post?.title, "2");
    }
  });

  // Deliberately unlike Ecto, which fills comments with the ids: preloads
  // hold records, so a preload query selects the related schema's columns.
  test("preload with query (with custom select) is rejected", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    await repo.insertOrThrow(Comment.new({ text: "1", post_id: p1.id }));
    await repo.insertOrThrow(Comment.new({ text: "2", post_id: p2.id }));

    await assert.rejects(
      repo.preload([p3, p1, p2], {
        comments: (q) => q.clearSelect().select("id").orderBy("id"),
      }),
      SchemaMismatchError,
    );
  });

  test("preload through with query", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({}));
    const pid1 = p1.id;

    const u1 = await repo.insertOrThrow(User.new({ name: "foo" }));
    const u2 = await repo.insertOrThrow(User.new({ name: "bar" }));
    const u3 = await repo.insertOrThrow(User.new({ name: "baz" }));
    const u4 = await repo.insertOrThrow(User.new({ name: "norf" }));

    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: u1.id }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: u1.id }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: u2.id }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: u3.id }));
    await repo.insertOrThrow(Comment.new({ post_id: pid1, author_id: u4.id }));

    const np1 = await repo.preload(p1, {
      comments_authors: (q) => q.where("name", "=", "foo"),
    });
    assert.deepEqual(np1.comments_authors, [u1]);
  });

  // Ecto's test goes on to select only the id, and maps of it: as in
  // "preload with query (with custom select)", ekto preloads records only.

  // Nested

  test("preload many assocs", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    const [q2, q1] = exactly(
      await repo.preload([p2, p1], ["comments", "users"]),
      2,
    );
    assert.deepEqual(q1.comments, []);
    assert.deepEqual(q2.comments, []);
    assert.deepEqual(q1.users, []);
    assert.deepEqual(q2.users, []);
  });

  test("preload nested", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    await repo.insertOrThrow(Comment.new({ text: "1", post_id: p1.id }));
    await repo.insertOrThrow(Comment.new({ text: "2", post_id: p1.id }));
    await repo.insertOrThrow(Comment.new({ text: "3", post_id: p2.id }));
    await repo.insertOrThrow(Comment.new({ text: "4", post_id: p2.id }));

    const [q2, q1] = exactly(
      await repo.preload([p2, p1], { comments: "post" }),
      2,
    );
    const [c1, c2] = exactly(q1.comments, 2);
    const [c3, c4] = exactly(q2.comments, 2);
    assert.equal(q1.id, c1.post?.id);
    assert.equal(q1.id, c2.post?.id);
    assert.equal(q2.id, c3.post?.id);
    assert.equal(q2.id, c4.post?.id);
  });

  test("preload nested via custom query", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    await repo.insertOrThrow(Comment.new({ text: "1", post_id: p1.id }));
    await repo.insertOrThrow(Comment.new({ text: "2", post_id: p1.id }));
    await repo.insertOrThrow(Comment.new({ text: "3", post_id: p2.id }));
    await repo.insertOrThrow(Comment.new({ text: "4", post_id: p2.id }));

    const [q2, q1] = exactly(
      await repo.preload([p2, p1], {
        comments: [(q) => q.orderBy("text", "desc"), "post"],
      }),
      2,
    );
    const [c2, c1] = exactly(q1.comments, 2);
    const [c4, c3] = exactly(q2.comments, 2);
    assert.equal(q1.id, c1.post?.id);
    assert.equal(q1.id, c2.post?.id);
    assert.equal(q2.id, c3.post?.id);
    assert.equal(q2.id, c4.post?.id);
  });

  test("custom preload_order", async () => {
    const repo = ctx.repo;
    const created = await repo.insertOrThrow(Post.new({ title: "1" }));
    const bar = await repo.insertOrThrow(User.new({ name: "bar" }));
    const foo = await repo.insertOrThrow(User.new({ name: "foo" }));
    await repo.insertAll(PostsUsers, [
      { post_id: created.id, user_id: bar.id },
      { post_id: created.id, user_id: foo.id },
    ]);

    await repo.insertOrThrow(Comment.new({ text: "2", post_id: created.id }));
    await repo.insertOrThrow(Comment.new({ text: "1", post_id: created.id }));

    const post = await repo.preload(created, [
      "ordered_comments",
      "ordered_users",
    ]);

    // asc
    assert.deepEqual(
      post.ordered_comments.map((c) => c.text),
      ["1", "2"],
    );

    // desc
    assert.deepEqual(
      post.ordered_users.map((u) => u.name),
      ["foo", "bar"],
    );
  });

  test("custom query order_by overrides preload_order", async () => {
    const repo = ctx.repo;
    const created = await repo.insertOrThrow(Post.new({ title: "1" }));

    await repo.insertOrThrow(Comment.new({ text: "2", post_id: created.id }));
    await repo.insertOrThrow(Comment.new({ text: "1", post_id: created.id }));
    await repo.insertOrThrow(Comment.new({ text: "3", post_id: created.id }));

    // Without custom query, preload_order (asc by text) should apply
    const post = await repo.preload(created, "ordered_comments");
    assert.deepEqual(
      post.ordered_comments.map((c) => c.text),
      ["1", "2", "3"],
    );

    // With custom query having order_by, it should override preload_order
    const again = await repo.preload(
      post,
      { ordered_comments: (q) => q.orderBy("text", "desc") },
      { force: true },
    );
    assert.deepEqual(
      again.ordered_comments.map((c) => c.text),
      ["3", "2", "1"],
    );
  });

  // Others

  test("preload with binary_id", async () => {
    const repo = ctx.repo;
    const c = await repo.insertOrThrow(Custom.new({}));
    const u = await repo.insertOrThrow(User.new({ custom_id: c.bid }));

    const loaded = await repo.preload(u, "custom");
    assert.equal(loaded.custom?.bid, c.bid);
  });

  // Ecto also logs that the association key is nil; ekto has no logger.
  test("preload keeps an association set without its key", async () => {
    const repo = ctx.repo;
    const c1 = await repo.insertOrThrow(Comment.new({ text: "1" }));
    const u1 = await repo.insertOrThrow(User.new({ name: "name" }));
    const updated = Object.assign(putMeta(c1, {}), {
      author: u1,
      author_id: null,
    });

    assert.deepEqual((await repo.preload(updated, ["author"])).author, u1);

    assert.equal(
      (await repo.preload(updated, ["author"], { force: true })).author,
      null,
    );
  });

  test("preload skips already loaded for cardinality one", async () => {
    const repo = ctx.repo;
    const { id: pid } = await repo.insertOrThrow(Post.new({ title: "1" }));

    const c1 = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: pid }),
    );
    const cid1 = c1.id;
    const c2 = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: null }),
    );

    const [d1, d2] = exactly(await repo.preload([c1, c2], "post"), 2);
    assertRecord(d1.post, Post, pid);
    assert.equal(d2.post, null);

    const [e1, e2] = exactly(
      await repo.preload([d1, d2], { post: "comments" }),
      2,
    );
    assertRecords(e1.post?.comments, Comment, [cid1]);

    await repo.updateAll(Post, { set: { title: "0" } });
    await repo.updateAll(Comment, { set: { post_id: pid } });

    // Preloading once again shouldn't change the result
    const [f1, f2] = exactly(await repo.preload([e1, e2], "post"), 2);
    assertRecord(f1.post, Post, pid);
    assert.equal(f1.post?.title, "1");
    assert.ok((f1.post?.comments.length ?? 0) > 0);
    assert.equal(f2.post, null);

    const [g1, g2] = exactly(
      await repo.preload(
        [f1, Object.assign(putMeta(f2, {}), { post_id: pid })],
        "post",
        { force: true },
      ),
      2,
    );
    assertRecord(g1.post, Post, pid);
    assert.equal(g1.post?.title, "0");
    assertNotLoaded(g1.post as object, "comments");
    assertRecord(g2.post, Post, pid);
    assert.equal(g2.post?.title, "0");
    assertNotLoaded(g2.post as object, "comments");
  });

  test("preload skips already loaded for cardinality many", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: p1.id }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p2.id }),
    );

    const [q1, q2] = exactly(await repo.preload([p1, p2], "comments"), 2);
    assertRecords(q1.comments, Comment, [cid1]);
    assertRecords(q2.comments, Comment, [cid2]);

    const [r1, r2] = exactly(
      await repo.preload([q1, q2], { comments: "post" }),
      2,
    );
    assert.equal(r1.comments[0]?.post?.id, r1.id);
    assert.equal(r2.comments[0]?.post?.id, r2.id);

    await repo.updateAll(Comment, { set: { text: "0" } });

    // Preloading once again shouldn't change the result
    const [s1, s2] = exactly(await repo.preload([r1, r2], "comments"), 2);
    const [sc1] = exactly(s1.comments, 1);
    assertRecord(sc1, Comment, cid1);
    assert.equal(sc1.text, "1");
    assert.equal(getMeta(sc1.post as object)?.schema, Post);
    const [sc2] = exactly(s2.comments, 1);
    assertRecord(sc2, Comment, cid2);
    assert.equal(sc2.text, "2");
    assert.equal(getMeta(sc2.post as object)?.schema, Post);

    const [t1, t2] = exactly(
      await repo.preload([s1, s2], "comments", { force: true }),
      2,
    );
    const [tc1] = exactly(t1.comments, 1);
    assertRecord(tc1, Comment, cid1);
    assert.equal(tc1.text, "0");
    assertNotLoaded(tc1, "post");
    const [tc2] = exactly(t2.comments, 1);
    assertRecord(tc2, Comment, cid2);
    assert.equal(tc2.text, "0");
    assertNotLoaded(tc2, "post");
  });

  test("preload keyword query", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: p1.id }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p1.id }),
    );
    const { id: cid3 } = await repo.insertOrThrow(
      Comment.new({ text: "3", post_id: p2.id }),
    );
    const { id: cid4 } = await repo.insertOrThrow(
      Comment.new({ text: "4", post_id: p2.id }),
    );

    // Regular query
    {
      const [q1, q2, q3] = exactly(
        sortById(await repo.all(from(Post, { preload: ["comments"] }))),
        3,
      );
      assertRecords(sortById(q1.comments), Comment, [cid1, cid2]);
      assertRecords(sortById(q2.comments), Comment, [cid3, cid4]);
      assert.deepEqual(q3.comments, []);
    }

    // Query with interpolated preload query
    {
      const [q1, q2, q3] = exactly(
        await repo.all(
          from(Post, {
            preload: { comments: (q) => q.where((eb) => eb.lit(false)) },
          }),
        ),
        3,
      );
      assert.deepEqual(q1.comments, []);
      assert.deepEqual(q2.comments, []);
      assert.deepEqual(q3.comments, []);
    }

    // Now let's use an interpolated preload too
    {
      const comments = preload(["comments"]);
      const posts = await repo.all(from(Post).$call(comments));
      const [q1, q2, q3] = exactly(sortById(posts), 3);

      assertRecords(sortById(q1.comments), Comment, [cid1, cid2]);
      assertRecords(sortById(q2.comments), Comment, [cid3, cid4]);
      assert.deepEqual(q3.comments, []);
    }
  });
});
