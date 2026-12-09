// Ported from Ecto's integration_test/cases/assoc.exs (Ecto.Integration.AssocTest).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Comment,
  describeIntegration,
  exactly,
  from,
  Permalink,
  Post,
  PostsUsers,
  PostUser,
  User,
} from "./assoc-integration.test-helper.ts";

describeIntegration("AssocTest", "ekto_port_assoc", (ctx) => {
  test("has_many assoc", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    const { id: cid1 } = await repo.insertOrThrow(
      Comment.new({ text: "1", post_id: p1.id }),
    );
    const { id: cid2 } = await repo.insertOrThrow(
      Comment.new({ text: "2", post_id: p1.id }),
    );
    const { id: cid3 } = await repo.insertOrThrow(
      Comment.new({ text: "3", post_id: p2.id }),
    );

    {
      const [c1, c2] = exactly(await repo.all(repo.assoc(p1, "comments")), 2);
      assert.equal(c1.id, cid1);
      assert.equal(c2.id, cid2);
    }

    {
      const [c1, c2, c3] = exactly(
        await repo.all(repo.assoc([p1, p2], "comments")),
        3,
      );
      assert.equal(c1.id, cid1);
      assert.equal(c2.id, cid2);
      assert.equal(c3.id, cid3);
    }
  });

  test("has_one assoc", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));

    const { id: lid1 } = await repo.insertOrThrow(
      Permalink.new({ url: "1", post_id: p1.id }),
    );
    await repo.insertOrThrow(Permalink.new({ url: "2" }));
    const { id: lid3 } = await repo.insertOrThrow(
      Permalink.new({ url: "3", post_id: p2.id }),
    );

    const [l1, l3] = exactly(
      await repo.all(repo.assoc([p1, p2], "permalink")),
      2,
    );
    assert.equal(l1.id, lid1);
    assert.equal(l3.id, lid3);
  });

  test("belongs_to assoc", async () => {
    const repo = ctx.repo;
    const { id: pid1 } = await repo.insertOrThrow(Post.new({ title: "1" }));
    const { id: pid2 } = await repo.insertOrThrow(Post.new({ title: "2" }));

    const l1 = await repo.insertOrThrow(
      Permalink.new({ url: "1", post_id: pid1 }),
    );
    const l2 = await repo.insertOrThrow(Permalink.new({ url: "2" }));
    const l3 = await repo.insertOrThrow(
      Permalink.new({ url: "3", post_id: pid2 }),
    );

    const [p1, p2] = exactly(
      await repo.all(repo.assoc([l1, l2, l3], "post")),
      2,
    );
    assert.equal(p1.id, pid1);
    assert.equal(p2.id, pid2);
  });

  test("has_many through assoc", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({}));
    const p2 = await repo.insertOrThrow(Post.new({}));

    const u1 = await repo.insertOrThrow(User.new({ name: "zzz" }));
    const u2 = await repo.insertOrThrow(User.new({ name: "aaa" }));

    await repo.insertOrThrow(Comment.new({ post_id: p1.id, author_id: u1.id }));
    await repo.insertOrThrow(Comment.new({ post_id: p1.id, author_id: u1.id }));
    await repo.insertOrThrow(Comment.new({ post_id: p1.id, author_id: u2.id }));
    await repo.insertOrThrow(Comment.new({ post_id: p2.id, author_id: u2.id }));

    const query = repo.assoc([p1, p2], "comments_authors").orderBy("name");
    assert.deepEqual(await repo.all(query), [u2, u1]);

    // Dynamic through
    const dynamic = repo
      .assoc([p1, p2], ["comments", "author"])
      .orderBy("name");
    assert.deepEqual(await repo.all(dynamic), [u2, u1]);
  });

  test("has_many through-through assoc leading", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({}));
    const p2 = await repo.insertOrThrow(Post.new({}));

    const u1 = await repo.insertOrThrow(User.new({}));
    const u2 = await repo.insertOrThrow(User.new({}));

    const pl1 = await repo.insertOrThrow(
      Permalink.new({ user_id: u1.id, url: "zzz" }),
    );
    const pl2 = await repo.insertOrThrow(
      Permalink.new({ user_id: u2.id, url: "aaa" }),
    );

    await repo.insertOrThrow(Comment.new({ post_id: p1.id, author_id: u1.id }));
    await repo.insertOrThrow(Comment.new({ post_id: p1.id, author_id: u1.id }));
    await repo.insertOrThrow(Comment.new({ post_id: p1.id, author_id: u2.id }));
    await repo.insertOrThrow(Comment.new({ post_id: p2.id, author_id: u2.id }));

    const query = repo
      .assoc([p1, p2], "comments_authors_permalinks")
      .orderBy("url");
    assert.deepEqual(await repo.all(query), [pl2, pl1]);

    // Dynamic through
    const dynamic = repo
      .assoc([p1, p2], ["comments", "author", "permalink"])
      .orderBy("url");
    assert.deepEqual(await repo.all(dynamic), [pl2, pl1]);
  });

  test("has_many through-through assoc trailing", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({}));
    const u1 = await repo.insertOrThrow(User.new({}));
    const pl1 = await repo.insertOrThrow(
      Permalink.new({ user_id: u1.id, post_id: p1.id }),
    );

    await repo.insertOrThrow(Comment.new({ post_id: p1.id, author_id: u1.id }));

    const query = repo.assoc([pl1], "post_comments_authors");
    assert.deepEqual(await repo.all(query), [u1]);

    // Dynamic through
    const dynamic = repo.assoc([pl1], ["post", "comments", "author"]);
    assert.deepEqual(await repo.all(dynamic), [u1]);
  });

  test("has_many through has_many, many_to_many and has_many", async () => {
    const repo = ctx.repo;
    const user1 = await repo.insertOrThrow(User.new({ name: "Gabriel" }));
    const uid1 = user1.id;
    const { id: uid2 } = await repo.insertOrThrow(
      User.new({ name: "Isadora" }),
    );
    const { id: uid3 } = await repo.insertOrThrow(
      User.new({ name: "Joey Mush" }),
    );

    const p1 = await repo.insertOrThrow(
      Post.new({ title: "p1", author_id: uid1 }),
    );
    const p2 = await repo.insertOrThrow(
      Post.new({ title: "p2", author_id: uid2 }),
    );
    const p3 = await repo.insertOrThrow(
      Post.new({ title: "p3", author_id: uid2 }),
    );
    await repo.insertOrThrow(Post.new({ title: "p4", author_id: uid3 }));

    await repo.insertAll(PostsUsers, [
      { post_id: p1.id, user_id: uid1 },
      { post_id: p1.id, user_id: uid2 },
      { post_id: p2.id, user_id: uid3 },
    ]);

    const [pid1, pid2, pid3] = exactly(
      (await repo.all(repo.assoc(user1, "related_2nd_order_posts")))
        .map((post) => post.id)
        .sort((a, b) => a - b),
      3,
    );

    assert.equal(p1.id, pid1);
    assert.equal(p2.id, pid2);
    assert.equal(p3.id, pid3);
  });

  test("has_many through has_many, belongs_to and a nested has through", async () => {
    const repo = ctx.repo;
    const user1 = await repo.insertOrThrow(User.new({ name: "Gabriel" }));
    const user2 = await repo.insertOrThrow(User.new({ name: "Isadora" }));
    const user3 = await repo.insertOrThrow(User.new({ name: "Joey" }));

    const post1 = await repo.insertOrThrow(Post.new({ title: "p1" }));
    const post2 = await repo.insertOrThrow(Post.new({ title: "p2" }));

    await repo.insertOrThrow(
      Comment.new({ author_id: user1.id, text: "c1", post_id: post1.id }),
    );
    await repo.insertOrThrow(
      Comment.new({ author_id: user2.id, text: "c2", post_id: post1.id }),
    );
    await repo.insertOrThrow(
      Comment.new({ author_id: user3.id, text: "c3", post_id: post2.id }),
    );

    const [u1Id, u2Id] = exactly(
      (await repo.all(repo.assoc(user1, "co_commenters")))
        .map((user) => user.id)
        .sort((a, b) => a - b),
      2,
    );

    assert.equal(u1Id, user1.id);
    assert.equal(u2Id, user2.id);
  });

  test("has_many through two many_to_many associations", async () => {
    const repo = ctx.repo;
    const user1 = await repo.insertOrThrow(User.new({ name: "Gabriel" }));
    const uid1 = user1.id;
    const { id: uid2 } = await repo.insertOrThrow(
      User.new({ name: "Isadora" }),
    );
    const { id: uid3 } = await repo.insertOrThrow(
      User.new({ name: "Joey Mush" }),
    );

    const p1 = await repo.insertOrThrow(
      Post.new({ title: "p1", author_id: uid1 }),
    );
    await repo.insertOrThrow(Post.new({ title: "p2", author_id: uid2 }));
    const p3 = await repo.insertOrThrow(
      Post.new({ title: "p3", author_id: uid2 }),
    );
    const p4 = await repo.insertOrThrow(
      Post.new({ title: "p4", author_id: uid3 }),
    );

    await repo.insertAll(PostsUsers, [
      { post_id: p3.id, user_id: uid1 },
      { post_id: p3.id, user_id: uid2 },
      { post_id: p1.id, user_id: uid3 },
    ]);

    await repo.insertOrThrow(PostUser.new({ post_id: p1.id, user_id: uid2 }));
    await repo.insertOrThrow(PostUser.new({ post_id: p3.id, user_id: uid1 }));
    await repo.insertOrThrow(PostUser.new({ post_id: p3.id, user_id: uid2 }));
    await repo.insertOrThrow(PostUser.new({ post_id: p4.id, user_id: uid3 }));

    const [u1, u2] = exactly(
      (await repo.all(repo.assoc(user1, "users_through_schema_posts")))
        .map((user) => user.id)
        .sort((a, b) => a - b),
      2,
    );

    assert.equal(uid1, u1);
    assert.equal(uid2, u2);
  });

  test("has_many through with where", async () => {
    const repo = ctx.repo;
    const post1 = await repo.insertOrThrow(Post.new({ title: "p1" }));
    const post2 = await repo.insertOrThrow(Post.new({ title: "p2" }));
    const post3 = await repo.insertOrThrow(Post.new({ title: "p3" }));

    const author = await repo.insertOrThrow(User.new({ name: "john" }));

    await repo.insertOrThrow(
      Comment.new({
        text: "1",
        lock_version: 1,
        post_id: post1.id,
        author_id: author.id,
      }),
    );
    await repo.insertOrThrow(
      Comment.new({
        text: "2",
        lock_version: 2,
        post_id: post2.id,
        author_id: author.id,
      }),
    );
    await repo.insertOrThrow(
      Comment.new({
        text: "3",
        lock_version: 2,
        post_id: post3.id,
        author_id: author.id,
      }),
    );

    const [p2, p3] = exactly(
      (await repo.all(repo.assoc(author, "v2_comments_posts"))).sort(
        (a, b) => a.id - b.id,
      ),
      2,
    );
    assert.equal(p2.id, post2.id);
    assert.equal(p3.id, post3.id);
  });

  test("many_to_many assoc", async () => {
    const repo = ctx.repo;
    const p1 = await repo.insertOrThrow(Post.new({ title: "1" }));
    const p2 = await repo.insertOrThrow(Post.new({ title: "2" }));
    const p3 = await repo.insertOrThrow(Post.new({ title: "3" }));

    const { id: uid1 } = await repo.insertOrThrow(User.new({ name: "john" }));
    const { id: uid2 } = await repo.insertOrThrow(User.new({ name: "mary" }));

    await repo.insertAll(PostsUsers, [
      { post_id: p1.id, user_id: uid1 },
      { post_id: p1.id, user_id: uid2 },
      { post_id: p2.id, user_id: uid2 },
    ]);

    {
      const [u1, u2] = exactly(await repo.all(repo.assoc([p1], "users")), 2);
      assert.equal(u1.id, uid1);
      assert.equal(u2.id, uid2);
    }

    {
      const [u2] = exactly(await repo.all(repo.assoc([p2], "users")), 1);
      assert.equal(u2.id, uid2);
      exactly(await repo.all(repo.assoc([p3], "users")), 0);
    }

    {
      const [u1, u2, u2b] = exactly(
        await repo.all(repo.assoc([p1, p2, p3], "users")),
        3,
      );
      assert.equal(u1.id, uid1);
      assert.equal(u2.id, uid2);
      assert.deepEqual(u2b, u2);
    }
  });

  // Dependent

  test("has_many assoc on delete does nothing", async () => {
    const repo = ctx.repo;
    const user = await repo.insertOrThrow(User.new({}));
    await repo.insertOrThrow(Post.new({ author_id: user.id }));

    await repo.deleteOrThrow(user);
    assert.equal((await repo.all(from(Post))).length, 1);
  });
});
