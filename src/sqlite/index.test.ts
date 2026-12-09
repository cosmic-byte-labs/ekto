import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Kysely } from "kysely";
import sqlite3 from "sqlite3";
import { hasMany } from "../association.ts";
import { cast, change } from "../changeset.ts";
import { ConstraintError } from "../errors.ts";
import { Multi } from "../multi.ts";
import { queries } from "../query.ts";
import {
  createRepo,
  type Repo,
  type RepoConfig,
  type TransactOptions,
} from "../repo.ts";
import { type Infer, type New, schema, t } from "../schema.ts";
import { checkout } from "../testing/index.ts";
import { type KyselyDB, sqlite } from "./index.ts";

const adapter = sqlite();

describe("sqlite adapter", () => {
  test("loads integers, booleans and JSON as ecto_sqlite3 does", () => {
    assert.equal(adapter.load("id", 42), 42);
    for (const v of [1, "1", "TRUE"])
      assert.equal(adapter.load("boolean", v), true);
    for (const v of [0, "0", "FALSE"])
      assert.equal(adapter.load("boolean", v), false);
    assert.equal(adapter.load("boolean", 2), 2, "left for the type to reject");
    assert.deepEqual(adapter.load("map", '{"a":[1]}'), { a: [1] });
    assert.deepEqual(adapter.load("map", { a: 1 }), { a: 1 });
    assert.equal(adapter.load("map", "{nope"), "{nope");
    assert.deepEqual(
      adapter.load(["array", "utcDatetime"], '["2026-01-02T10:30:00Z",null]'),
      [new Date("2026-01-02T10:30:00Z"), null],
    );
  });

  test("loads date-times as UTC and drops fractional seconds of times", () => {
    assert.deepEqual(
      adapter.load("utcDatetime", "2026-01-02 10:30:00"),
      new Date("2026-01-02T10:30:00Z"),
      "CURRENT_TIMESTAMP text",
    );
    assert.deepEqual(
      adapter.load("utcDatetimeMsec", "2026-01-02T10:30:00.123456+0200"),
      new Date("2026-01-02T08:30:00.123Z"),
    );
    assert.equal(adapter.load("time", "07:30:00.5"), "07:30:00");
  });

  test("dumps what node-sqlite3 can bind", () => {
    assert.equal(adapter.dump("boolean", true), 1);
    assert.equal(adapter.dump("boolean", false), 0);
    assert.equal(adapter.dump("map", { a: [1] }), '{"a":[1]}');
    assert.equal(adapter.dump(["array", "string"], ["a", null]), '["a",null]');
    const date = new Date("2026-01-02T10:30:00Z");
    assert.equal(adapter.dump("utcDatetime", date), "2026-01-02T10:30:00Z");
    assert.equal(
      adapter.dump("utcDatetimeMsec", date),
      "2026-01-02T10:30:00.000Z",
    );
  });

  test("maps constraint violations like ecto_sqlite3", () => {
    const error = (message: string) =>
      Object.assign(new Error(message), { code: "SQLITE_CONSTRAINT" });
    assert.deepEqual(
      adapter.toConstraints(error("UNIQUE constraint failed: users.email")),
      [{ type: "unique", constraint: "users_email_index" }],
    );
    assert.deepEqual(
      adapter.toConstraints(
        error("SQLITE_CONSTRAINT: UNIQUE constraint failed: users.email"),
      ),
      [{ type: "unique", constraint: "users_email_index" }],
      "as node-sqlite3 reports it",
    );
    assert.deepEqual(
      adapter.toConstraints(
        error("UNIQUE constraint failed: users.org_id, users.email"),
      ),
      [{ type: "unique", constraint: "users_org_id_email_index" }],
    );
    assert.deepEqual(
      adapter.toConstraints(
        error("UNIQUE constraint failed: index 'users_lower_email'"),
      ),
      [{ type: "unique", constraint: "users_lower_email" }],
    );
    assert.deepEqual(
      adapter.toConstraints(error("CHECK constraint failed: age_positive")),
      [{ type: "check", constraint: "age_positive" }],
    );
    assert.deepEqual(
      adapter.toConstraints(error("FOREIGN KEY constraint failed")),
      [{ type: "foreignKey", constraint: null }],
    );
    assert.deepEqual(
      adapter.toConstraints(error("NOT NULL constraint failed: users.email")),
      [],
    );
    assert.deepEqual(adapter.toConstraints("boom"), []);
  });

  test("maps node:sqlite's errors, which carry the extended result code", () => {
    const error = Object.assign(
      new Error("UNIQUE constraint failed: users.email"),
      { code: "ERR_SQLITE_ERROR", errcode: 2067 },
    );
    assert.deepEqual(adapter.toConstraints(error), [
      { type: "unique", constraint: "users_email_index" },
    ]);
    const other = Object.assign(new Error("no such table: users"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 1,
    });
    assert.deepEqual(adapter.toConstraints(other), []);
  });

  test("connects with node-sqlite3 or node:sqlite", () => {
    assert.equal(sqlite().defaultPoolSize, 1);
    assert.equal(sqlite({ driver: "node:sqlite" }).defaultPoolSize, 1);
    assert.throws(
      () => sqlite({ driver: "better-sqlite3" as "sqlite3" }),
      /unknown SQLite driver/,
    );
  });
});

class User extends schema("users", {
  id: t.id(),
  email: t.string(),
  admin: t.boolean({ default: false }),
  score: t.decimal({ nullable: true }),
  tags: t.array(t.string, { default: [] }),
  settings: t.map({ nullable: true }),
  birthday: t.date({ nullable: true }),
  avatar: t.binary({ nullable: true }),
  token: t.uuid({ autogenerate: true }),
  age: t.integer({ nullable: true }),
  ...t.timestamps(),
}) {
  static associations = {
    posts: hasMany(() => Post, { foreignKey: "user_id" }),
  };
}

const Post = schema("posts", {
  id: t.id(),
  title: t.string(),
  user_id: t.integer(),
});

const Note = schema("notes", {
  id: t.uuid({ primaryKey: true, autogenerate: true }),
  body: t.string(),
});

// As ecto_sqlite3 migrations would create them.
const DDL = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    admin INTEGER NOT NULL DEFAULT 0,
    score DECIMAL,
    tags TEXT NOT NULL DEFAULT '[]',
    settings TEXT,
    birthday TEXT,
    avatar BLOB,
    token TEXT NOT NULL,
    age INTEGER CONSTRAINT age_must_be_positive CHECK (age >= 0),
    inserted_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX users_email_index ON users (email);
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users (id)
  );
  CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL);
`;

type DB = KyselyDB<[typeof User, typeof Post, typeof Note]>;

const userChangeset = (
  data: Infer<typeof User> | New<typeof User>,
  params: Record<string, unknown>,
) =>
  cast(data, params, [
    "email",
    "admin",
    "score",
    "tags",
    "settings",
    "birthday",
    "avatar",
    "age",
  ])
    .validateRequired(["email"])
    .uniqueConstraint("email");

/** A second connection to the file, beside the Repo's. */
function side(file: string) {
  const db = new sqlite3.Database(file);
  const call = <T>(
    fn: (done: (error: Error | null, result?: T) => void) => void,
  ) =>
    new Promise<T>((resolve, reject) =>
      fn((error, result) => (error ? reject(error) : resolve(result as T))),
    );
  return {
    exec: (sql: string) => call<void>((done) => db.exec(sql, done)),
    get: (sql: string) =>
      call<Record<string, unknown>>((done) => db.get(sql, done)),
    close: () => call<void>((done) => db.close(done)),
  };
}

for (const driver of ["sqlite3", "node:sqlite"] as const)
  describe(`Repo on SQLite (${driver})`, () => {
    let sqliteDb: ReturnType<typeof side>;
    let db: Kysely<DB>;
    let Repo: Repo<DB>;

    const dir = mkdtempSync(join(tmpdir(), "ekto-sqlite-"));

    before(async () => {
      // The Repo's connections and this one share the file.
      sqliteDb = side(join(dir, "test.db"));
      await sqliteDb.exec(DDL);
      Repo = createRepo<DB>({
        adapter: sqlite({ driver }),
        database: join(dir, "test.db"),
      });
      db = Repo.kysely;
    });

    after(async () => {
      await Repo.stop();
      await sqliteDb.close();
      rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(async () => {
      await sqliteDb.exec("DELETE FROM posts; DELETE FROM users;");
    });

    const insertUser = (params: Record<string, unknown> = {}) =>
      Repo.insertOrThrow(
        userChangeset(User.new(), { email: "ann@example.com", ...params }),
      );

    test("round-trips every type through the storage classes", async () => {
      const user = await insertUser({
        admin: true,
        score: "12.5",
        tags: ["a", "b"],
        settings: { theme: "dark" },
        birthday: "1990-05-01",
        avatar: new Uint8Array([1, 2, 3]),
        age: 42,
      });
      assert.equal(typeof user.id, "number");
      const row = await sqliteDb.get("SELECT * FROM users");
      assert.equal(row.admin, 1);
      assert.equal(row.tags, '["a","b"]');
      assert.equal(row.settings, '{"theme":"dark"}');
      assert.match(
        String(row.inserted_at),
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
      );

      const loaded = await Repo.getOrThrow(User, user.id);
      assert.equal(loaded.admin, true);
      assert.equal(loaded.score, "12.5");
      assert.deepEqual(loaded.tags, ["a", "b"]);
      assert.deepEqual(loaded.settings, { theme: "dark" });
      assert.equal(loaded.birthday, "1990-05-01");
      assert.deepEqual([...(loaded.avatar ?? [])], [1, 2, 3]);
      assert.deepEqual(loaded.inserted_at, user.inserted_at);
      assert.equal(loaded.token, user.token);
    });

    test("binds a Date as ISO 8601 text, as Exqlite", async () => {
      const user = await insertUser();
      const at = new Date("2014-01-16T20:26:51Z");
      await Repo.exec(
        db.updateTable("users").set({ inserted_at: at as never }),
      );
      const row = await sqliteDb.get("SELECT inserted_at FROM users");
      assert.equal(row.inserted_at, "2014-01-16T20:26:51Z");
      assert.deepEqual((await Repo.getOrThrow(User, user.id)).inserted_at, at);
    });

    test("updates and deletes", async () => {
      const user = await insertUser();
      const updated = await Repo.updateOrThrow(change(user, { admin: true }));
      assert.equal(updated.admin, true);
      assert.equal((await Repo.getOrThrow(User, user.id)).admin, true);
      await Repo.deleteOrThrow(updated);
      assert.equal(await Repo.get(User, user.id), null);
    });

    test("unique violations become changeset errors", async () => {
      await insertUser();
      const result = await Repo.insert(
        userChangeset(User.new(), { email: "ann@example.com" }),
      );
      assert.ok(!result.ok);
      assert.deepEqual(result.changeset.errors, [
        {
          field: "email",
          message: "has already been taken",
          meta: { constraint: "unique", constraintName: "users_email_index" },
        },
      ]);
    });

    test("check violations become changeset errors", async () => {
      const user = await insertUser();
      const result = await Repo.update(
        change(user, { age: -1 }).checkConstraint("age", {
          name: "age_must_be_positive",
        }),
      );
      assert.ok(!result.ok);
      assert.equal(result.changeset.errors[0]?.field, "age");
    });

    test("get and getBy on a query dump their values", async () => {
      const { from } = queries<DB>();
      const admin = await insertUser({ admin: true, birthday: "1990-05-01" });
      const found = await Repo.getBy(from(User), {
        admin: true,
        birthday: "1990-05-01",
        inserted_at: admin.inserted_at,
      });
      assert.equal(found?.id, admin.id);
      assert.equal((await Repo.get(from(User), admin.id))?.admin, true);
    });

    test("takes the savepoint option, which it does not need", async () => {
      const user = await insertUser();
      const result = await Repo.transact(async (tx) => {
        const refused = await tx.update(
          change(user, { age: -1 }).checkConstraint("age", {
            name: "age_must_be_positive",
          }),
          { savepoint: true },
        );
        assert.ok(!refused.ok);
        return tx.update(change(user, { age: 3 }), { savepoint: true });
      });
      assert.ok(result.ok);
    });

    test("foreign key violations are always thrown, without a name", async () => {
      await assert.rejects(
        Repo.insert(
          change(Post.new({ title: "Hi", user_id: 42 })).foreignKeyConstraint(
            "user_id",
          ),
        ),
        (e: unknown) =>
          e instanceof ConstraintError &&
          e.type === "foreignKey" &&
          e.constraint === null,
      );
    });

    test("a failed nested transaction rolls back the outer one", async () => {
      const result = await Repo.transact(async (tx) => {
        await tx.insertOrThrow(
          userChangeset(User.new(), { email: "kept@example.com" }),
        );
        await assert.rejects(
          tx.transact(async (inner) => {
            await inner.insertOrThrow(
              userChangeset(User.new(), { email: "gone@example.com" }),
            );
            throw new Error("rollback");
          }),
          /rollback/,
        );
        return { ok: true } as const;
      });
      assert.deepEqual(result, { ok: false, error: "rollback" });
      assert.deepEqual(await Repo.all(User), []);
    });

    test("insertAll with upserts, and preloads", async () => {
      const user = await insertUser();
      const userId = user.id;
      assert.ok(userId !== null);
      await Repo.insertAll(Post, [
        { title: "One", user_id: userId },
        { title: "Two", user_id: userId },
      ]);
      const loaded = await Repo.preload(user, "posts");
      assert.deepEqual(loaded.posts.map((p) => p.title).sort(), ["One", "Two"]);

      const { count } = await Repo.insertAll(
        User,
        [
          {
            email: "ann@example.com",
            token: crypto.randomUUID(),
            inserted_at: new Date(0),
            updated_at: new Date(0),
          },
        ],
        { onConflict: "nothing", conflictTarget: ["email"] },
      );
      assert.equal(count, 0);
    });

    test("insertAll generates the primary keys ekto generates, as Ecto", async () => {
      const given = "6b1f0f8c-0b8f-4c4e-9d50-6f1a3cbe7a2e";
      const { rows } = await Repo.insertAll(
        Note,
        [{ body: "a" }, { body: "b" }, { id: given, body: "c" }],
        { returning: true },
      );
      const [a, b, c] = rows;
      assert.match(a?.id ?? "", /^[0-9a-f-]{36}$/);
      assert.notEqual(a?.id, b?.id);
      assert.equal(c?.id, given);
      await sqliteDb.exec("DELETE FROM notes;");
    });

    test("onConflict set and inc update the existing row", async () => {
      const ann = await insertUser({ age: 30 });
      await Repo.insertOrThrow(
        userChangeset(User.new(), { email: ann.email }),
        {
          onConflict: { set: { admin: true, tags: ["x"] }, inc: { age: 2 } },
          conflictTarget: ["email"],
        },
      );
      const loaded = await Repo.getOrThrow(User, ann.id);
      assert.deepEqual(
        [loaded.admin, loaded.tags, loaded.age],
        [true, ["x"], 32],
      );
    });

    test("dumps the values a from(Schema) query compares with its fields", async () => {
      const { from } = queries<DB>();
      const ann = await insertUser({ admin: true });
      await insertUser({ email: "bob@example.com" });
      const before = new Date(ann.inserted_at.getTime() - 1000);
      const after = new Date(ann.inserted_at.getTime() + 1000);

      // Kysely's types ask for ISO text here; a Date works as on PostgreSQL.
      const since = (date: Date) =>
        from(User)
          .where("inserted_at", ">", date as never)
          .orderBy("email");
      assert.equal((await Repo.all(since(before))).length, 2);
      assert.equal((await Repo.all(since(after))).length, 0);
      // toISOString() has milliseconds, which the stored text has not:
      // it is dumped as the field's type, so the text compares as written.
      const at = ann.inserted_at.toISOString();
      const atOrBefore = from(User)
        .where("email", "=", "ann@example.com")
        .where("inserted_at", "<=", at);
      assert.equal((await Repo.all(atOrBefore)).length, 1);
      assert.equal(
        (await Repo.all(from(User).where("users.admin", "=", true as never)))[0]
          ?.email,
        "ann@example.com",
      );
      assert.equal(
        (await Repo.all(from(User).where("admin", "in", [true as never])))
          .length,
        1,
      );
      assert.equal(
        await Repo.aggregate(
          from(User).where("inserted_at", "<", after as never),
          "count",
        ),
        2,
      );
      // What the driver returns, as Kysely's types ask for here, works too.
      assert.equal(
        (await Repo.all(from(User).where("admin", "=", 1))).length,
        1,
      );
      await assert.rejects(
        Repo.all(from(User).where("age", "=", "old" as never)),
        /value 'old' in where cannot be cast to type integer in query/,
      );

      const updated = await Repo.updateAll(User, { set: { age: 3 } }, (q) =>
        q
          .where("admin", "=", 1)
          .where("inserted_at", "<", after as never)
          .returningAll(),
      );
      assert.equal(updated.count, 1);
      assert.equal(updated.rows[0]?.admin, true);
      assert.ok(updated.rows[0]?.inserted_at instanceof Date);
      const deleted = await Repo.deleteAll(User, (q) =>
        q.where("inserted_at", ">", before as never),
      );
      assert.equal(deleted.count, 2);
    });

    test("Repo.all loads schema rows from Kysely queries", async () => {
      await insertUser({ admin: true });
      const admins = await Repo.all(
        User,
        db.selectFrom("users").selectAll().where("admin", "=", 1),
      );
      assert.equal(admins.length, 1);
      assert.equal(admins[0]?.admin, true);
    });

    test("exists and aggregate", async () => {
      assert.equal(await Repo.exists(User), false);
      assert.equal(await Repo.aggregate(User, "max", "age"), null);
      await insertUser({ age: 20, admin: true });
      await insertUser({ email: "b@example.com", age: 25 });
      assert.equal(await Repo.exists(User), true);
      assert.equal(
        await Repo.exists(
          db.selectFrom("users").where("admin", "=", 1).select("id"),
        ),
        true,
      );
      assert.equal(await Repo.aggregate(User, "count"), 2);
      assert.equal(await Repo.aggregate(User, "avg", "age"), 22.5);
      assert.equal(await Repo.aggregate(User, "sum", "age"), 45);
      assert.equal(await Repo.aggregate(User, "max", "admin"), true);
      assert.equal(
        await Repo.aggregate(
          db.selectFrom("users").select("age").where("age", ">", 21),
          "count",
        ),
        1,
      );
    });
  });

describe("SQLite transaction modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ekto-sqlite-modes-"));
  const file = join(dir, "test.db");
  const repos: Repo<DB>[] = [];
  let sqliteDb: ReturnType<typeof side>;

  const repoWith = (config: Partial<RepoConfig> = {}) => {
    const repo = createRepo<DB>({ adapter, database: file, ...config });
    repos.push(repo);
    return repo;
  };

  before(async () => {
    sqliteDb = side(file);
    await sqliteDb.exec(DDL);
  });

  after(async () => {
    for (const repo of repos) await repo.stop();
    await sqliteDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await sqliteDb.exec("DELETE FROM posts; DELETE FROM users;");
  });

  const pause = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  /** Adds a user when there are fewer than `limit`, as a claim of a place. */
  const claim =
    (email: string, limit: number) =>
    async (tx: Repo<DB>): Promise<{ ok: boolean }> => {
      const taken = (await tx.all(User)).length;
      // Long enough for the other transaction to read as well.
      await pause(50);
      if (taken >= limit) return { ok: false };
      await tx.insertOrThrow(userChangeset(User.new(), { email }));
      return { ok: true };
    };

  const count = async () =>
    Number((await sqliteDb.get("SELECT count(*) AS n FROM users")).n);

  for (const driver of ["sqlite3", "node:sqlite"] as const)
    test(`an immediate transaction holds the write lock from its start (${driver})`, async (t) => {
      // Another connection of the same SQLite library, which does not wait
      // for a lock: two libraries in one process do not see each other's.
      const other = new DatabaseSync(file);
      t.after(() => other.close());
      const write =
        driver === "sqlite3"
          ? () =>
              sqliteDb.exec("PRAGMA busy_timeout = 0; UPDATE users SET age = 1")
          : async () => other.exec("UPDATE users SET age = 1");
      const tryWrite = async () => {
        try {
          await write();
          return { ok: true, value: null } as const;
        } catch (error) {
          assert.match(String(error), /SQLITE_BUSY|database is locked/);
          return { ok: false, error } as const;
        }
      };
      /** Whether another connection can write while `repo` is in a transaction. */
      const othersCanWrite = async (
        repo: Repo<DB>,
        options?: TransactOptions,
      ) => (await repo.transact(tryWrite, options)).ok;

      const repo = repoWith({ adapter: sqlite({ driver }) });
      assert.equal(await othersCanWrite(repo), true);
      assert.equal(await othersCanWrite(repo, { mode: "deferred" }), true);
      assert.equal(await othersCanWrite(repo, { mode: "immediate" }), false);
      const multi = Multi.new<DB>().run("write", tryWrite);
      assert.equal((await repo.transact(multi)).ok, true);
      assert.equal(
        (await repo.transact(multi, { mode: "immediate" })).ok,
        false,
        "a Multi takes the mode too",
      );

      const immediate = repoWith({
        adapter: sqlite({ driver }),
        transactionMode: "immediate",
      });
      assert.equal(await othersCanWrite(immediate), false);
      assert.equal(await othersCanWrite(immediate, { mode: "deferred" }), true);
      assert.equal(
        (await immediate.kysely.transaction().execute(tryWrite)).ok,
        false,
        "the default is also that of Kysely's transactions",
      );
    });

  test("a transaction waiting for the connection begins in its own mode", async () => {
    const repo = repoWith();
    const othersCanWrite = async () => {
      await pause(10);
      try {
        await sqliteDb.exec(
          "PRAGMA busy_timeout = 0; UPDATE users SET age = 1",
        );
        return { ok: true, value: true } as const;
      } catch {
        return { ok: true, value: false } as const;
      }
    };
    const results = await Promise.all([
      repo.transact(othersCanWrite),
      repo.transact(othersCanWrite, { mode: "immediate" }),
      repo.transact(othersCanWrite),
      repo.kysely.transaction().execute(othersCanWrite),
    ]);
    assert.deepEqual(
      results.map((r) => r.value),
      [true, false, true, true],
    );
  });

  // Two Repos on one file, as two processes are: within one Repo, Kysely
  // gives out one SQLite connection at a time. Only with sqlite3: node:sqlite
  // would wait for the other's lock on the event loop's thread.
  test("deferred transactions that read and then write fail when they overlap", async () => {
    const results = await Promise.allSettled([
      repoWith().transact(claim("a@example.com", 1)),
      repoWith().transact(claim("b@example.com", 1)),
    ]);
    const failed = results.filter((r) => r.status === "rejected");
    assert.equal(failed.length, 1, "the second to write is refused");
    assert.match(String(failed[0]?.reason), /SQLITE_BUSY/);
    assert.equal(await count(), 1);
  });

  test("immediate transactions run one after the other", async () => {
    const results = await Promise.all([
      repoWith().transact(claim("a@example.com", 1), { mode: "immediate" }),
      repoWith().transact(claim("b@example.com", 1), { mode: "immediate" }),
    ]);
    assert.deepEqual(
      results.map((r) => r.ok).sort(),
      [false, true],
      "the second sees the first's row and gives up",
    );
    assert.equal(await count(), 1);
  });

  test("a transaction inside another has the outer one's mode", async () => {
    const repo = repoWith();
    await assert.rejects(
      repo.transact(async (tx) =>
        tx.transact(async () => ({ ok: true }), { mode: "immediate" }),
      ),
      /cannot start an "immediate" transaction inside a "deferred" one/,
    );
    const result = await repo.transact(
      async (tx) =>
        tx.transact(
          async (inner) =>
            inner.transact(async () => ({ ok: true }), { mode: "immediate" }),
          { mode: "deferred" },
        ),
      { mode: "immediate" },
    );
    assert.ok(result.ok);
  });

  test("the test sandbox gives its transactions the mode they ask for", async () => {
    const repo = repoWith();
    const sandboxed = await checkout(repo);
    try {
      const result = await sandboxed.repo.transact(claim("a@example.com", 1), {
        mode: "immediate",
      });
      assert.ok(result.ok);
      await assert.rejects(
        sandboxed.repo.transact(
          async (tx) =>
            tx.transact(async () => ({ ok: true }), { mode: "immediate" }),
          { mode: "deferred" },
        ),
        /cannot start an "immediate" transaction inside a "deferred" one/,
      );
    } finally {
      await sandboxed.checkin();
    }
    assert.equal(await count(), 0);
  });

  test("a query with a row lock runs in an immediate transaction, without the lock", async () => {
    const { from } = queries<DB>();
    const repo = repoWith();
    const user = await repo.insertOrThrow(
      userChangeset(User.new(), { email: "a@example.com" }),
    );
    const locked = from(User).forUpdate().skipLocked();
    const needsImmediate = /row lock, which sqlite does not have/;
    await assert.rejects(repo.get(locked, user.id), needsImmediate);
    await assert.rejects(
      repo.transact(async (tx) => ({
        ok: true,
        value: await tx.all(locked),
      })),
      needsImmediate,
    );
    const result = await repo.transact(
      async (tx) => {
        const found = await tx.get(locked, user.id);
        return { ok: true, value: [found?.id, (await tx.all(locked)).length] };
      },
      { mode: "immediate" },
    );
    assert.deepEqual(result, { ok: true, value: [user.id, 1] });
  });

  test("rejects a mode it does not know", async () => {
    assert.throws(
      () => repoWith({ transactionMode: "exclusive" as "immediate" }),
      /unknown transaction mode "exclusive"/,
    );
    await assert.rejects(
      repoWith().transact(async () => ({ ok: true }), {
        mode: "exclusive" as "immediate",
      }),
      /unknown transaction mode "exclusive"/,
    );
  });
});
