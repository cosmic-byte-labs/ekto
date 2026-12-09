// Ported from ecto_sql's integration_test/sql/transaction.exs (Ecto.Integration.TransactionTest).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { sql } from "kysely";
import type { QueryEvent } from "./adapter.ts";
import { ConstraintError } from "./errors.ts";
import type { KyselyDB } from "./postgres/index.ts";
import { connectPg, skipWithoutPg } from "./postgres.test-helper.ts";
import { queries } from "./query.ts";
import { createRepo, type Repo } from "./repo.ts";
import { schema, t } from "./schema.ts";
import { sqlite } from "./sqlite/index.ts";

class UniqueError extends Error {
  constructor() {
    super("unique error");
    this.name = "UniqueError";
  }
}

const Trans = schema("transactions", {
  id: t.id(),
  num: t.integer({ nullable: true }),
});

type DB = KyselyDB<[typeof Trans]>;
const { from } = queries<DB>();

const ok = { ok: true, value: undefined } as const;

const checkEvent = (event: QueryEvent | undefined) => {
  assert.ok(event, "expected a query event");
  assert.deepEqual(event.params, []);
  assert.equal(event.error, undefined);
  assert.ok(
    typeof event.durationMs === "number" && event.durationMs >= 0,
    "durationMs",
  );
};

interface Backend {
  readonly name: string;
  readonly skip: string | false;
  readonly sqlite: boolean;
  /** PoolRepo (with onQuery) and TestRepo, on the same database. */
  setup(onQuery: (event: QueryEvent) => void): {
    pool: Repo<DB>;
    other: Repo<DB>;
    ddl: string;
    cleanup: () => void;
  };
}

const PG_DDL =
  "CREATE TABLE transactions (id bigserial PRIMARY KEY, num integer)";
const SQLITE_DDL =
  "CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, num INTEGER)";

const backends: Backend[] = [
  {
    name: "PostgreSQL",
    skip: skipWithoutPg,
    sqlite: false,
    setup: (onQuery) => ({
      pool: connectPg<DB>({ onQuery }),
      other: connectPg<DB>(),
      ddl: PG_DDL,
      cleanup: () => {},
    }),
  },
  ...(["sqlite3", "node:sqlite"] as const).map(
    (driver): Backend => ({
      name: `SQLite (${driver})`,
      skip: false,
      sqlite: true,
      setup: (onQuery) => {
        const dir = mkdtempSync(join(tmpdir(), "ekto-transaction-"));
        const database = join(dir, "test.db");
        return {
          pool: createRepo<DB>({
            adapter: sqlite({ driver }),
            database,
            onQuery,
          }),
          other: createRepo<DB>({ adapter: sqlite({ driver }), database }),
          ddl: SQLITE_DDL,
          cleanup: () => rmSync(dir, { recursive: true, force: true }),
        };
      },
    }),
  ),
];

for (const backend of backends)
  describe(`TransactionTest on ${backend.name}`, { skip: backend.skip }, () => {
    let events: QueryEvent[] = [];
    // PoolRepo is used for writes, TestRepo for reads, as in Ecto.
    let PoolRepo: Repo<DB>;
    let TestRepo: Repo<DB>;
    let cleanup: () => void;

    before(async () => {
      const setup = backend.setup((event) => events.push(event));
      PoolRepo = setup.pool;
      TestRepo = setup.other;
      cleanup = setup.cleanup;
      await sql
        .raw("DROP TABLE IF EXISTS transactions")
        .execute(PoolRepo.kysely);
      await sql.raw(setup.ddl).execute(PoolRepo.kysely);
    });

    after(async () => {
      await sql
        .raw("DROP TABLE IF EXISTS transactions")
        .execute(PoolRepo.kysely);
      await PoolRepo.stop();
      await TestRepo.stop();
      cleanup();
    });

    beforeEach(async () => {
      await PoolRepo.deleteAll(Trans);
      events = [];
    });

    test("transaction returns value", async () => {
      assert.equal(PoolRepo.inTransaction, false);
      const result = await PoolRepo.transact(async (tx) => {
        assert.equal(tx.inTransaction, true);
        const inner = await tx.transact(async (tx2) => {
          assert.equal(tx2.inTransaction, true);
          return { ok: true, value: 42 } as const;
        });
        assert.equal(tx.inTransaction, true);
        assert.equal(inner.ok, true);
        return { ok: true, value: inner.value } as const;
      });
      assert.equal(PoolRepo.inTransaction, false);
      assert.deepEqual(result, { ok: true, value: 42 });
    });

    test("transaction re-raises", async () => {
      await assert.rejects(
        PoolRepo.transact(async (tx) =>
          tx.transact(async () => {
            throw new UniqueError();
          }),
        ),
        UniqueError,
      );
    });

    test("transaction commits", async () => {
      await PoolRepo.transact(async (tx) => {
        const e = await tx.insertOrThrow(Trans.new({ num: 1 }));
        assert.deepEqual(await tx.all(Trans), [e]);
        assert.deepEqual(await TestRepo.all(Trans), []);
        return ok;
      });
      const all = await PoolRepo.all(Trans);
      assert.equal(all.length, 1);
      assert.equal(all[0]?.num, 1);
    });

    test("transaction rolls back", async () => {
      try {
        await PoolRepo.transact(async (tx) => {
          const e = await tx.insertOrThrow(Trans.new({ num: 2 }));
          assert.deepEqual(await tx.all(Trans), [e]);
          assert.deepEqual(await TestRepo.all(Trans), []);
          throw new UniqueError();
        });
      } catch (error) {
        if (!(error instanceof UniqueError)) throw error;
      }
      assert.deepEqual(await TestRepo.all(Trans), []);
    });

    // ecto_sqlite3 excludes :assigns_id_type.
    test("transaction rolls back with reason on aborted transaction", {
      skip: backend.sqlite && "ecto_sqlite3 excludes :assigns_id_type",
    }, async () => {
      const e1 = await PoolRepo.insertOrThrow(Trans.new({ num: 13 }));
      await assert.rejects(
        TestRepo.transact(async () => {
          await PoolRepo.insertOrThrow(Trans.new({ id: e1.id, num: 14 }));
          return ok;
        }),
        ConstraintError,
      );
    });

    test("nested transaction partial rollback", {
      todo: "differs from Ecto: a failed nested transact rolls back only its savepoint; the outer transaction carries on and can commit",
    }, async () => {
      const result = await PoolRepo.transact(async (tx) => {
        const e1 = await tx.insertOrThrow(Trans.new({ num: 3 }));
        assert.deepEqual(await tx.all(Trans), [e1]);
        try {
          await tx.transact(async (tx2) => {
            const e2 = await tx2.insertOrThrow(Trans.new({ num: 4 }));
            assert.deepEqual(await tx2.all(from(Trans).orderBy("num")), [
              e1,
              e2,
            ]);
            throw new UniqueError();
          });
        } catch (error) {
          if (!(error instanceof UniqueError)) throw error;
        }
        await assert.rejects(
          tx.insertOrThrow(Trans.new({ num: 5 })),
          /transaction rolling back/,
        );
        return ok;
      });
      assert.equal(result.ok, false, "{:error, :rollback}");
      assert.deepEqual(await TestRepo.all(Trans), []);
    });

    test("manual rollback doesn't bubble up", async () => {
      const x = await PoolRepo.transact(async (tx) => {
        const e = await tx.insertOrThrow(Trans.new({ num: 6 }));
        assert.deepEqual(await tx.all(Trans), [e]);
        return { ok: false, error: "oops" } as const;
      });
      assert.deepEqual(x, { ok: false, error: "oops" });
      assert.deepEqual(await TestRepo.all(Trans), []);
    });

    test("manual rollback bubbles up on nested transaction", {
      todo: "differs from Ecto: a nested transact returning { ok: false } rolls back only its savepoint; the outer transaction carries on and can commit",
    }, async () => {
      const result = await PoolRepo.transact(async (tx) => {
        const e = await tx.insertOrThrow(Trans.new({ num: 7 }));
        assert.deepEqual(await tx.all(Trans), [e]);
        assert.deepEqual(
          await tx.transact(
            async () => ({ ok: false, error: "oops" }) as const,
          ),
          { ok: false, error: "oops" },
        );
        await assert.rejects(
          tx.insertOrThrow(Trans.new({ num: 8 })),
          /transaction rolling back/,
        );
        return ok;
      });
      assert.equal(result.ok, false, "{:error, :rollback}");
      assert.deepEqual(await TestRepo.all(Trans), []);
    });

    test("transactions are not shared in repo", async () => {
      // A Repo on SQLite has one connection, so the reading transaction
      // runs on the second Repo there.
      const reader = backend.sqlite ? TestRepo : PoolRepo;
      let commit!: () => void;
      const committing = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let entered!: () => void;
      const inTransaction = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const timeout = (promise: Promise<void>) =>
        Promise.race([
          promise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("timeout")), 5000).unref(),
          ),
        ]);

      const writer = PoolRepo.transact(async (tx) => {
        const e = await tx.insertOrThrow(Trans.new({ num: 9 }));
        assert.deepEqual(await tx.all(Trans), [e]);
        entered();
        await timeout(committing);
        return ok;
      });

      await timeout(inTransaction);
      await reader.transact(async (tx) => {
        assert.deepEqual(await tx.all(Trans), []);
        return ok;
      });
      commit();
      await writer;

      const all = await PoolRepo.all(Trans);
      assert.equal(all.length, 1);
      assert.equal(all[0]?.num, 9);
    });

    test("log begin, commit and rollback", async () => {
      await PoolRepo.transact(async () => {
        checkEvent(events[0]);
        events = [];
        return ok;
      });
      checkEvent(events[0]);

      events = [];
      assert.deepEqual(
        await PoolRepo.transact(async () => {
          events = [];
          return { ok: false, error: "log_rollback" } as const;
        }),
        { ok: false, error: "log_rollback" },
      );
      checkEvent(events[0]);
    });

    test("log queries inside transactions", async () => {
      await PoolRepo.transact(async (tx) => {
        events = [];
        assert.deepEqual(await tx.all(Trans), []);
        checkEvent(events[0]);
        return ok;
      });
    });
  });
