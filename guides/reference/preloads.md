---

title: Preloads
group: Reference
---

# Preloads

This page is the reference. [Preloading associations](../howtos/preloading-associations.md)
walks through the same on an example.

Associations are loaded explicitly, one query per association: in a query, with
`from(Schema, { preload })` or `preload(spec)`, or into records already loaded, with
`repo.preload`:

```ts
const published = await repo.all(
  from(Post, { preload: "author" }).where("status", "=", "published"),
);
published[0]?.author; // User | null

// added to a query built elsewhere (import { preload } from "ekto")
const drafts = from(Post).where("status", "=", "draft");
const withComments = await repo.all(
  drafts.$call(preload({ comments: "author" })),
);
withComments[0]?.comments[0]?.author; // User | null

const user = await repo.getOrThrow(User, 1);
const withPosts = await repo.preload(user, "posts");
withPosts.posts; // Post[]

const posts = await repo.preload(await repo.all(Post), "author");
posts[0]?.author; // User | null

// posts ordered by a query, then each post's author
const users = await repo.preload(await repo.all(User), {
  posts: [(q) => q.orderBy("id", "desc"), "author"],
});
```

A preload spec is an association name, an array of specs, or an object whose values are `true`,
a nested spec, a function refining the query, or `[refine, nested]`. A query's preloads run when
`repo.all`, `one` or `oneOrThrow` loads its records, after the query and in its transaction, and
are kept as the query is refined. `preload(spec)` adds to the preloads of a `from(Schema)` or
`repo.assoc` query, in `query.$call(preload(spec))` or as `preload(query, spec)`: it returns a
new query, and its spec is merged with those the query already has. `repo.preload` keeps associations already loaded unless
`{ force: true }` is passed. The queries of sibling associations run concurrently outside a
transaction; `{ inParallel: false }` runs them one after another, on one connection at a time.
`repo.assoc(user, "posts")` returns the query of
the associated records, a `from(Post)` query to refine and run:
`repo.all(repo.assoc(user, "posts").orderBy("id"))` loads posts.

An association can filter and order its records itself (Ecto's `:where` and `:preload_order`):

```ts
class Post extends schema("posts", { id: t.id(), title: t.string() }) {
  static associations = {
    comments: hasMany(() => Comment, {
      foreignKey: "post_id",
      where: { status: { in: ["public", "pinned"] }, deleted_at: null },
      preloadOrder: { pinned_at: "desc", id: "asc" },
    }),
  };
}
```

`where` takes fields of the related schema: a value is compared with `=`, `null` with `IS NULL`,
`{ in: [...] }` with a list and `{ not: null }` with `IS NOT NULL`. All four kinds of association
take it, and both preloads and `repo.assoc` apply it; `buildAssoc` does not set its values.
`preloadOrder`, of `hasMany` and `manyToMany`, orders the records of a preload, unless the
preload's own query has an order.

The query a refinement receives selects the columns of the related schema's fields, as
`from(Schema)` does. A column it selects under the name of a virtual field sets that field,
loaded with the field's type.

## Join preloads

An association can also be loaded by the query itself, from a join, instead of with a
query of its own (Ecto's `preload: [author: a]` of a joined binding). `autoJoin()` has the Repo
add the join, a left join on the association's keys and `where`:

```ts
// import { autoJoin, joinAssoc, joined, preload } from "ekto"
const posts = await repo.all(
  from(Post, { preload: { author: autoJoin() } }),
);
posts[0]?.author; // User | null, from the same query
```

`joined(alias)` loads the association from a join the query already has, so the query can filter
and order by it, and the join decides what is loaded: an inner join leaves out the posts without
an author.

```ts
const byJosé = await repo.all(
  from(Post)
    .$call(joinAssoc("author", { as: "a" }))
    .where("a.name", "like", "José%")
    .orderBy("a.name")
    .$call(preload({ author: joined("a") })),
);
```

Both take nested preloads as a second argument, `autoJoin({ profile: autoJoin() })` or
`joined("a", "posts")`: `joined` and `autoJoin` values there are further joins of the query, and
anything else is preloaded with a query of its own. A join preload goes at the root of a query's
preloads or under another join preload, and only in a query: `repo.preload` rejects it.

The join of `autoJoin()` exists only where the records are loaded (`repo.all`, `one`,
`oneOrThrow`) and in `repo.toSql`; `repo.aggregate`, `repo.exists` and subqueries run the query
as written. That is why it is always a left join, which leaves the rows of the query as they
are, and why the query cannot refer to it: to filter by an association, join it yourself. A
query with a join preload cannot use `groupBy`, `distinct` or a set operation.

A join of a `hasMany` or `manyToMany` association gives a row for each related record. The Repo
merges the rows of a record by its primary key, as Ecto does: `repo.all` returns each record
once, in the order of its first row, with its related records in the order of their rows, and
`repo.one` counts the records, not the rows. A `hasOne` association takes the record of the last
row. So the schema of the query needs a primary key, and so does the related schema of a
`hasMany` or `manyToMany` association; a `belongsTo` association needs neither.

```ts
const users = await repo.all(
  from(User, {
    preload: { posts: autoJoin({ comments: autoJoin() }) },
  }),
);
users[0]?.posts[0]?.comments; // Comment[], all from one query
```

> [!WARNING]
> `limit` and `offset` count **rows**, not records. With a join preload of a `hasMany` or
> `manyToMany` association, `.limit(10)` gives the first ten rows of the join: fewer than ten
> records, the last of them with only some of its related records. ekto runs the query as it
> is written, as Ecto does. To page through records, preload the association with a query of
> its own (`preload: ["posts"]`), or limit in a subquery and join that.

Each to-many join also multiplies the rows: a user with 10 posts and 10 likes joined side by
side is 100 rows. One to-many join per query is the rule of thumb; preload the others with
queries of their own, which is the default for a reason.

## Through associations

A [`through` association](schemas.md#associations) is preloaded by the associations it goes through:
`comments` through `posts` and `comments` runs the queries of `{ posts: "comments" }`, with
their `where` and `preloadOrder`, and what is nested in it is preloaded into the records at the
end. The records are told apart by primary key, which every schema on the way needs, and come
in the order they are reached; a `hasOne` through is the first of them. To refine one of the
queries, preload that association too: `{ comments: true, posts: (q) => q.where(...) }`. A
through association itself takes no query, join or loader, and `repo.assoc` and `joinAssoc` do
not take it: use the associations it goes through.

## Custom loaders

`customPreload(loader)` preloads an association with a function of your own instead of a query
of the Repo (Ecto's `preload: [posts: &load_posts/1]`): to load from a cache or another Repo,
or with SQL a preload query cannot express. The loader is called once with the keys of all the
records, and returns the related records, which are matched to their owners by their key:

```ts
// import { customPreload } from "ekto"
const users = await repo.preload(records, {
  posts: customPreload(async (ids: readonly number[]) =>
    archive.all(from(Post).where("author_id", "in", ids).orderBy("id")),
  ),
});
```

The related records of a `manyToMany` association do not have the key of their owner, so its
loader returns `[ownerKey, record]` pairs. The association's `where` and `preloadOrder` do not
apply to what a loader returns. Nested preloads are the second argument,
`customPreload(loader, "comments")`, and load into the returned records.

## Keys

The query of an association filters by the keys of all the records. On PostgreSQL several keys
are one array parameter, `"author_id" = ANY($1)`, as in Ecto: the SQL is the same for any number
of keys. On SQLite they are an `IN` list, and a preload of more keys than a statement takes
(32,766) runs one query per batch of keys.
