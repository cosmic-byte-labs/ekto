---

title: Preloading associations
group: How-To's
---

# Preloading associations

ekto never loads an association behind your back: a record has its own fields, and the records
it is associated with are loaded when you ask for them. Asking is called preloading, as in Ecto.
This guide goes through the ways to preload: with a query per association, which is the default,
from a join of the query itself, through other associations, and with a function of your own. It
ends with the choice between them.

## The schemas

We will use a small blog: users write posts, and posts have comments, which users write too.

```ts
// src/blog.ts
import { belongsTo, hasMany, schema, t } from "ekto";

export class User extends schema("users", {
  id: t.id(),
  name: t.string(),
}) {
  static associations = {
    posts: hasMany(() => Post, { foreignKey: "author_id" }),
  };
}

export class Post extends schema("posts", {
  id: t.id(),
  title: t.string(),
  status: t.string(),
  author_id: t.integer(),
}) {
  static associations = {
    author: belongsTo(() => User),
    comments: hasMany(() => Comment, { foreignKey: "post_id" }),
  };
}

export class Comment extends schema("comments", {
  id: t.id(),
  body: t.string(),
  status: t.string(),
  post_id: t.integer(),
  author_id: t.integer(),
}) {
  static associations = {
    post: belongsTo(() => Post),
    author: belongsTo(() => User),
  };
}
```

The examples run on this data: Ann wrote "Hello", which is published and has three comments, and
"Draft", which has none. Bob wrote "Kysely", with one comment. Cy wrote no posts.

## Preloading with a query

A query preloads what its `preload` option names. The Repo runs the query, then one more query
for the association, for all the records at once:

```ts
const posts = await repo.all(
  from(Post, { preload: "author" }).orderBy("id"),
);
posts.map((post) => [post.title, post.author?.name]);
// [["Hello", "Ann"], ["Draft", "Ann"], ["Kysely", "Bob"]]
```

That is two queries, however many posts there are: the posts, then the users whose `id` is one of
the posts' `author_id`. The type of the records follows: `post.author` is a `User | null` here,
and is not there at all on the records of `from(Post)`.

`repo.preload` does the same for records you already have, one or a list:

```ts
const users = await repo.preload(await repo.all(User), "posts");
users.map((user) => [user.name, user.posts.map((post) => post.title)]);
// [["Ann", ["Hello", "Draft"]], ["Bob", ["Kysely"]], ["Cy", []]]
```

It returns new records and leaves the ones it is given as they are. An association that is
already loaded on a record is kept, and not queried again, unless you pass `{ force: true }`.

### What to preload

What we passed is a preload spec. A name preloads one association. An object preloads what is
nested in each, and a list preloads several:

```ts
// each user's posts, each post's comments, each comment's author: four queries
const users = await repo.all(
  from(User, { preload: { posts: { comments: "author" } } }),
);
users[0]?.posts[0]?.comments.map((c) => [c.body, c.author?.name]);
// [["Nice", "Bob"], ["Spam", "Cy"], ["Thanks", "Ann"]]

// the author of each post, and its comments with their authors
const posts = await repo.all(
  from(Post, { preload: ["author", { comments: "author" }] }),
);
```

Each association is one query at each level, so the number of queries depends on the spec, never
on the number of records. Sibling associations, `author` and `comments` above, are queried
concurrently, unless the Repo is in a transaction, which has one connection. Pass
`{ inParallel: false }` to `repo.preload` to run them one after another.

### Refining the query of an association

A function in place of the nested spec receives the query of the association, to filter or order
it. With `[refine, nested]` it does both:

```ts
const users = await repo.all(
  from(User, {
    preload: {
      posts: [
        (q) =>
          q.where("status", "=", "published").orderBy("id", "desc"),
        "comments",
      ],
    },
  }).orderBy("id"),
);
users.map((user) =>
  user.posts.map((post) => [post.title, post.comments.length]),
);
// [[["Hello", 3]], [["Kysely", 1]], []]
```

The query is the one for all the records, so a `limit` in it limits the posts of all the users
together, not of each.

### Adding preloads to a query

{@link ekto!preload | preload} adds to the preloads of a query built elsewhere, in the pipeline of
the query or given the query:

```ts
const published = from(Post).where("status", "=", "published");

const posts = await repo.all(
  published
    .$call(preload("author"))
    .$call(preload({ comments: "author" })),
);
// the same: preload(preload(published, "author"), { comments: "author" })
```

Specs are merged, so naming an association twice loads it once, with all that was nested in it:

```ts
const users = await repo.all(
  from(User)
    .$call(preload("posts"))
    .$call(preload({ posts: "comments" })),
);
users.map((user) => user.posts.map((post) => post.comments.length));
// [[3, 0], [1], []]
```

Two different refinements of one association cannot be merged, and throw.

A `preload(spec)` can also be kept and given to several queries. The spec is checked against
each query it is given, and the records are typed as before:

```ts
const withAuthor = preload("author");

const posts = await repo.all(from(Post).$call(withAuthor));
const comments = await repo.all(from(Comment).$call(withAuthor));
posts[0]?.author?.name; // string | undefined
// from(User).$call(withAuthor) is a type error: a user has no author
```

## Conditions and order in the association

When an association should always be filtered or ordered, say so where it is declared (Ecto's
`:where` and `:preload_order`):

```ts
export class Post extends schema("posts", {
  id: t.id(),
  title: t.string(),
}) {
  static associations = {
    comments: hasMany(() => Comment, { foreignKey: "post_id" }),
    public_comments: hasMany(() => Comment, {
      foreignKey: "post_id",
      where: { status: "public" },
      preloadOrder: { id: "desc" },
    }),
  };
}
```

```ts
const posts = await repo.all(
  from(Post, { preload: "public_comments" }),
);
posts.map((post) => post.public_comments.map((c) => c.body));
// [["Thanks", "Nice"], [], ["+1"]]
```

`where` applies wherever the association is used: preloads, `repo.assoc` and joins.
`preloadOrder` is the order of a preload whose own query sets none.

## Preloading from a join

A preload with a query of its own cannot filter or order the records of the query by the
association: the posts are loaded before their authors. For that the association is joined, and a
joined association can be preloaded from the rows of the join, with no further query (Ecto's
`preload: [author: a]`).

{@link ekto!joinAssoc | joinAssoc} joins an association on its keys and `where`, and
{@link ekto!joined | joined} preloads it from that join:

```ts
const posts = await repo.all(
  from(Post)
    .$call(joinAssoc("author", { as: "a" }))
    .where("a.name", "like", "A%")
    .orderBy("a.name")
    .$call(preload({ author: joined("a") })),
);
posts.map((post) => [post.title, post.author?.name]);
// [["Hello", "Ann"], ["Draft", "Ann"]]
```

The join decides what is loaded: this is an inner join, so a post without an author would be left
out. When you only want one query instead of two, {@link ekto!autoJoin | autoJoin} has the Repo
add a left join, which leaves the rows of the query as they are:

```ts
const posts = await repo.all(
  from(Post, { preload: { author: autoJoin() } }),
);
posts.map((post) => post.author?.name);
// ["Ann", "Ann", "Bob"]
```

The query cannot refer to the join of `autoJoin()`, which exists only where the records are
loaded: to filter or order by an association, join it yourself. Both take nested preloads as
their last argument, `joined("a", "posts")` or `autoJoin({ comments: autoJoin() })`. Join
preloads nested there are further joins, and anything else is preloaded with a query of its own.
A join preload is part of a query, so `repo.preload` does not take one, and its query cannot use
`groupBy`, `distinct` or a set operation.

### Joins of many records

A join of a `hasMany` or `manyToMany` association gives a row for each related record. The Repo
merges the rows of a record by its primary key, so `repo.all` still returns each user once:

```ts
const users = await repo.all(
  from(User, {
    preload: { posts: autoJoin({ comments: autoJoin() }) },
  }).orderBy("users.id"),
);
users.map((user) => [user.name, user.posts.length]);
// [["Ann", 2], ["Bob", 1], ["Cy", 0]], from one query of six rows
```

Two things follow from the rows, and both are as in Ecto.

`limit` and `offset` count rows, not records. ekto runs the query as it is written:

```ts
const joinedUsers = await repo.all(
  from(User, { preload: { posts: autoJoin() } })
    .orderBy("users.id")
    .limit(2),
);
joinedUsers.map((user) => user.name);
// ["Ann"]: the two rows are Ann's two posts

const queried = await repo.all(
  from(User, { preload: "posts" }).orderBy("id").limit(2),
);
queried.map((user) => user.name);
// ["Ann", "Bob"]
```

Had Ann three posts, the first query would return her with two of them. To page through records
that have a to-many association, preload it with a query of its own, or limit in a subquery and
join that.

And each to-many join multiplies the rows: a user with ten posts and ten likes, joined side by
side, is a hundred rows for the database to send and the Repo to merge. Join one to-many
association in a query, and preload the others with queries.

## Through associations

`hasMany` and `hasOne` take `through` in place of keys, for the records reached through other
associations (Ecto's `has_many :through`). The comments on a user's posts:

```ts
export class User extends schema("users", {
  id: t.id(),
  name: t.string(),
}) {
  static associations = {
    posts: hasMany(() => Post, { foreignKey: "author_id" }),
    comments: hasMany(() => Comment, {
      through: ["posts", "comments"],
    }),
  };
}
```

```ts
const users = await repo.preload(await repo.all(User), "comments");
users.map((user) => [user.name, user.comments.map((c) => c.body)]);
// [["Ann", ["Nice", "Spam", "Thanks"]], ["Bob", ["+1"]], ["Cy", []]]
```

A through association is preloaded by the associations it goes through: this ran the queries of
`{ posts: "comments" }`, and each user has `posts` loaded as well. Each comment is there once,
told apart by primary key, in the order it was reached. What is nested in the spec is preloaded
into the records at the end, and to refine a query on the way you preload that association too:

```ts
const users = await repo.preload(await repo.all(User), {
  comments: "author",
  posts: (q) => q.where("status", "=", "published"),
});
```

A through association is read only. A query given to its preload refines the last association it
goes through. It takes no join or loader of its own, and `joinAssoc` does not take it: use the
associations it goes through.

## A loader of your own

{@link ekto!customPreload | customPreload} preloads an association with a function instead of a
query of the Repo (Ecto's `preload: [posts: &load_posts/1]`): to load from a cache, from another
Repo, or with SQL a preload query cannot express. The function is called once, with the keys of
all the records, and returns the related records, which are matched to their owners by their
foreign key:

```ts
const users = await repo.preload(await repo.all(User), {
  posts: customPreload(async (ids: readonly number[]) =>
    archive.all(from(Post).where("author_id", "in", ids).orderBy("id")),
  ),
});
```

The records of a `manyToMany` association do not have the key of their owner, so its loader
returns `[ownerKey, record]` pairs. The association's `where` and `preloadOrder` are not applied
to what a loader returns. Nested preloads are the second argument,
`customPreload(loader, "comments")`.

## Which one

| You want                                                      | Use                                         |
| ------------------------------------------------------------- | ------------------------------------------- |
| The associated records, nothing more                          | A preload with a query, the default         |
| To filter or order the association's own records              | A refinement, or `where` and `preloadOrder` |
| To filter or order the query by the association               | `joinAssoc` and `joined`                    |
| One query for a `belongsTo` or `hasOne`                       | `autoJoin`                                  |
| To page through records with a to-many association            | A preload with a query, not a join          |
| Records two or more associations away, as a list of their own | A `through` association                     |
| Records from somewhere a preload query cannot reach           | `customPreload`                             |

A preload with a query costs one round trip for each association, and its SQL does not grow with
the result. A join saves the round trip and pays in rows. When in doubt, preload with a query.
