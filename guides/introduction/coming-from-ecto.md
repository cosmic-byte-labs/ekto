---

title: Coming from Ecto
group: Introduction
---

# Coming from Ecto

ekto is inspired by Elixir's [Ecto](https://hexdocs.pm/ecto) and not affiliated with it. Most names
map directly (`Repo.insert` is `repo.insert`, `{:ok, user}` is `{ ok: true, value }`, `insert!` is
`insertOrThrow`). Where ekto differs:

- Queries are Kysely builders, not `Ecto.Query`. `from p in Post` is `from(Post)`,
  `select_merge` is a `select` on it of the schema's fields, `Repo.to_sql` is `repo.toSql`, and
  `Ecto.assoc` is `repo.assoc`, on the Repo because it converts the keys for its database, and
  `join: c in assoc(p, :comments)` is `joinAssoc("comments", { as: "c" })`.
- `preload: [...]` in a query is `from(Post, { preload: [...] })` or
  `query.$call(preload([...]))`, and `Repo.preload` is `repo.preload`. Preloads run one query per
  association; a function as a preload, `preload: [posts: &load_posts/1]`, is
  `customPreload(loadPosts)`. A join preload, `preload: [author: a]` of a joined binding, is
  `preload({ author: joined("a") })`; `autoJoin()` adds the join itself.
- `has_many :comments, through: [:posts, :comments]` is
  `hasMany(() => Comment, { through: ["posts", "comments"] })`: the related schema is given, and
  it is preloaded and queried with `repo.assoc` but not joined.
- Field options are an object: `field :name, :string, default: "x"` is
  `name: t.string({ default: "x" })`.
- Migrations declare the primary key explicitly; `create(table(...))` adds no `id`.
- `belongsTo` does not define the foreign key field.
- There is no `cast_assoc` or `put_assoc`: a changeset writes its own record, and associated
  records are inserted on their own, usually as steps of a `Multi`.
- Field names are column names; there is no `:source` renaming and no schema prefixes yet.
- Embeds are fields: `embeds_one :address, Address` is `address: t.embedsOne(Address)` among the
  fields, and `embeds_many` is `t.embedsMany`. There is no inline `embeds_one :x, X do ... end`:
  define the schema with `embeddedSchema` first. `cast_embed` without `with:` calls the embedded
  schema's `static changeset`.
- An embedded record keeps its schema in a hidden `[meta]` key, as other records do, where an
  Ecto embed has only its struct. Its `state` is not used: as in Ecto, whether an embed is
  inserted or updated depends on the parent's data and changes.
- A `t.embedsMany` is stored as one JSON list in a `map` column, also on PostgreSQL
  (`add("items", "map", { default: [] })`, as Ecto's docs recommend), not as
  `{:array, :map}` (`jsonb[]`).
- An embed takes an embedded schema only: a schema with a table cannot be embedded, where Ecto
  takes any schema.
- Embeds have no `defaults_to_struct`, and the fields of an embedded schema have no `:source`
  either.
- The sandbox is tied to a test or an async context instead of a process.
- Field names in a changeset are typed, so `getField` and `fetchField` throw on an unknown one
  instead of returning `nil` or `:error`.
- Preloads hold records: a preload query selects the related schema's columns, not a custom
  `select`.
- A query that selects something other than a schema's records returns plain rows, as the driver
  gives them: no type is loaded. Where Ecto gives `count(p.id)` or `type(x, :integer)` as an
  integer, PostgreSQL's `bigint` and `numeric` come back as strings, and SQLite's datetimes as
  text.
