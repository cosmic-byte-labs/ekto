---

title: Changesets
group: Reference
---

# Changesets

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/changeset-dark.svg">
  <img alt="The quickstart's changeset: params are cast and validated, the Repo inserts, and the result is either the record or the changeset with its errors" src="../../.github/assets/changeset-light.svg">
</picture>

A changeset holds the changes to a record, the errors found so far and the constraints to check
when it is written. `cast` or `change` starts one, and everything after that is a method on it. A
changeset is never changed in place: each step returns a new one, so the steps chain:

```ts
import { cast } from "ekto";

const cs = cast(Post.new(), params, [
  "title",
  "body",
  "status",
  "author_id",
])
  .validateRequired(["title", "author_id"])
  .validateLength("title", { min: 3, max: 120 })
  .validateInclusion("status", ["draft", "published"]);

cs.valid; // false when there are errors
cs.changes; // { title: "Hello", ... }
cs.errors; // [{ field, message, meta }], newest first
cs.getField("title"); // the change, or else the record's value
```

`cast` keeps only the permitted fields and casts each value to the field's type; a value that
cannot be cast gets an `"is invalid"` error, whose metadata names the allowed values for an
enum. `change(record, changes)` builds a changeset from
trusted data without casting.

Each error is a message template and its metadata, so it can be translated or reworded.
`traverseErrors` turns them into messages per field:

```ts
cs.traverseErrors();
// {
//   title: ["should be at least 3 character(s)"],
//   author_id: ["can't be blank"],
// }
```

Other validations: `validateFormat`, `validateNumber`, `validateExclusion`, `validateSubset`,
`validateConfirmation`, `validateAcceptance` and `validateWith` (any synchronous Standard Schema
validator). `schemaless(types, data)` makes a changeset over plain data, such as a search form.

## Your own validations

`validateChange` checks one field with a function of yours, which returns the errors to add. It
runs only when the field has a change that is not `null`:

```ts
const cs = cast(Post.new(), params, ["title"]).validateChange(
  "title",
  (field, title) =>
    title.endsWith("!") ? [[field, "must not shout"]] : [],
);
```

A rule over several fields, or a group of steps to reuse, is a function from a changeset to a
changeset. `pipe` calls it in the chain, so it reads in order with the built-in steps:

```ts
import { type Changeset, cast, type New } from "ekto";

// A published post needs a body
function validatePublished<D extends Post | New<typeof Post>>(
  cs: Changeset<D>,
): Changeset<D> {
  if (cs.getField("status") !== "published") return cs;
  return cs.validateRequired("body", {
    message: "is needed to publish",
  });
}

const cs = cast(Post.new(), params, ["title", "body", "status"])
  .validateRequired("title")
  .pipe(validatePublished)
  .uniqueConstraint("title");
```

As in Ecto, a message can carry metadata for the error: `{ message: ["%{name} is blank", { name: "title" }] }`.

`pipe(fn)` is `fn(changeset)`, and nothing more: a step is a plain function, to be tested and
shared like any other. A step that takes options is a function that returns the step, such as
a `maxWords(field, max)` of yours: `.pipe(maxWords("title", 12))`.

## Embeds

`castEmbed` casts the params of an embed field (Ecto's `cast_embed`). The params of each record go
to the embedded schema's `static changeset(record, params)`, or to the `with` function given:

```ts
import { cast, embeddedSchema, type New, schema, t } from "ekto";

type Params = Record<string, unknown>;

class Address extends embeddedSchema({
  street: t.string(),
  city: t.string(),
}) {
  static changeset(address: New<typeof Address>, params: Params) {
    return cast(address, params, ["street", "city"]).validateRequired([
      "street",
      "city",
    ]);
  }
}

const Order = schema("orders", {
  id: t.id(),
  shipping: t.embedsOne(Address, { onReplace: "update" }),
  billing: t.embedsMany(Address, { onReplace: "delete" }),
});

const cs = cast(Order.new(), params, [])
  .castEmbed("shipping", { required: true })
  .castEmbed("billing", {
    with: (address, params) => cast(address, params, ["street"]),
  });
```

The changes of an embed field are changesets, one for each record, with the action the Repo
takes: `"insert"` for a new record, `"update"` for a record of the data whose params match its
primary key, and `"replace"` for a record of the data that the params leave out. What a replaced
record becomes is the field's `onReplace`: `"raise"` (the default) throws, `"markAsInvalid"`
adds an `"is invalid"` error, `"delete"` drops it, and, for `t.embedsOne`, `"update"` casts the
params onto it. A `t.embedsMany` also takes its params as an object of indexed params, as forms
send them, ordered by their keys; `sortParam` and `dropParam` name the params that reorder and
drop records.

An embed whose changeset is invalid makes the parent invalid, and `traverseErrors` gives its
messages under the field:

```ts
cs.traverseErrors();
// {
//   shipping: { city: ["can't be blank"] },
//   billing: [{}, { street: ["can't be blank"] }],
// }
```

`putEmbed(field, value)` sets an embed from records, changesets or plain objects of its fields,
and `getEmbed(field)` gives its changesets (`getEmbed(field, "record")`, its records with the
changes applied). `applyChanges` and `applyAction` apply the changes of embeds too.

## Constraints

Validations run in memory. Constraints are checked by the database, and the changeset says how
to report them:

```ts
const cs = cast(Post.new(), params, ["title", "author_id"])
  .uniqueConstraint("title") // index posts_title_index
  .foreignKeyConstraint("author_id") // constraint posts_author_id_fkey
  .checkConstraint("views", { name: "views_must_be_positive" });

const result = await repo.insert(cs);
if (!result.ok) result.changeset.traverseErrors();
// { author_id: ["does not exist"] }
```

Unique and foreign key constraint names default to `<table>_<column>_index` and
`<table>_<column>_fkey`; pass `name` when yours differ. Check constraints always need a `name`.
SQLite reports unique violations by column, which ekto maps to the conventional index name, and
foreign key violations without a name, so on SQLite those are always thrown. A violation the
changeset does not declare is thrown as `ConstraintError`.

`change(user).optimisticLock("lock_version")` makes updates and deletes match only while the
version is unchanged, and throws `StaleEntryError` otherwise. `cs.prepareChanges(fn)` runs `fn`
inside the write's transaction, with `changeset.repo` set.
