---

title: Transactions and Multi
group: Reference
---

# Transactions and Multi

`repo.transact(fn)` runs `fn` with `tx`, a Repo bound to the transaction. Return
`{ ok: true, ... }` to commit and `{ ok: false, ... }` to roll back; either is returned. A thrown
error rolls back and is rethrown. Nested calls use savepoints.

```ts
const result = await repo.transact(async (tx) => {
  const user = await tx.insert(changeset(User.new(), params));
  if (!user.ok) return user;
  const post = await tx.insert(
    buildAssoc(user.value, "posts", { title: "Hello" }),
  );
  return post.ok
    ? { ok: true, value: { user: user.value, post: post.value } }
    : post;
});
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/multi-dark.svg">
  <img alt="A Multi is a list of named steps; repo.transact runs them in one transaction, passing each step the results so far, and either commits them all or rolls back at the first failure" src="../../.github/assets/multi-light.svg">
</picture>

A `Multi` describes named operations as data; nothing runs until `repo.transact(multi)`. Later
steps receive the results of earlier ones, and the first failure rolls everything back:

```ts
import { Multi } from "ekto";

const multi = Multi.new<DB>()
  .insert("user", changeset(User.new(), params))
  .insert("post", ({ user }) =>
    buildAssoc(user, "posts", { title: "Hello" }),
  )
  .run("welcome", async (tx, { user }) => {
    await sendWelcome(user);
    return { ok: true, value: null };
  });

const result = await repo.transact(multi);
if (result.ok) {
  result.value.user;
} else {
  result.step; // "user", "post" or "welcome"
  result.error; // the invalid changeset, or what run returned
  result.changesSoFar; // results of the earlier steps, rolled back
}
```

A Multi also has `update`, `delete`, `insertOrUpdate`, `insertAll`, `updateAll`, `deleteAll`,
`all`, `one`, `exists`, `put`, `error`, `merge`, `append` and `prepend`.
