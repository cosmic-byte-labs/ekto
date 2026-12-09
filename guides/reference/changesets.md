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
