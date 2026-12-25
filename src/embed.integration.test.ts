// Ported from Ecto's test/ecto/repo/embedded_test.exs (Ecto.Repo.EmbeddedTest),
// on real databases in place of Ecto's mock adapter: a row with id ROW is
// there for the updates, and a unique index on x gives the constraint errors
// Ecto's tests put in the adapter's context.
//
// The embed tests of test/ecto/repo_test.exs (Ecto.RepoTest) follow them.
//
// Left out: the tests with has_one associations (ekto has no putAssoc), and
// changing the record in its own data (embeds of a plain map in the data are
// not records, so they cannot be given).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { sql } from "kysely";
import type { QueryEvent } from "./adapter.ts";
import { type AnyChangeset, Changeset, cast, change } from "./changeset.ts";
import { NoPrimaryKeyValueError } from "./errors.ts";
import type { KyselyDB } from "./postgres/index.ts";
import { connectPg, skipWithoutPg } from "./postgres.test-helper.ts";
import { createRepo, type Repo } from "./repo.ts";
import {
  embeddedSchema,
  getMeta,
  type New,
  putMeta,
  schema,
  t,
} from "./schema.ts";
import { sqlite } from "./sqlite/index.ts";

const SubEmbed = embeddedSchema(
  { y: t.string({ nullable: true }) },
  { primaryKey: false },
);

// A clock that moves a second on each reading, so updated_at always grows.
let clock = Date.parse("2026-01-01T00:00:00Z");
const tick = () => {
  clock += 1000;
  return new Date(clock);
};

const MyEmbed = embeddedSchema({
  x: t.string({ nullable: true }),
  sub_embed: t.embedsOne(SubEmbed, { onReplace: "delete" }),
  ...t.timestamps({ type: "utcDatetimeMsec", autogenerate: tick }),
});

const MySchema = schema("my_schema", {
  id: t.id(),
  x: t.string({ nullable: true }),
  embed: t.embedsOne(MyEmbed, { onReplace: "delete" }),
  embeds: t.embedsMany(MyEmbed, { onReplace: "delete" }),
});

type DB = KyselyDB<[typeof MySchema]>;
type MyEmbedRecord = New<typeof MyEmbed>;

const UUID = "30313233-3435-4637-9839-616263646566";
/** The row the updates write. */
const ROW = 1000;

const PG_DDL = `
  CREATE TABLE my_schema (
    id bigserial PRIMARY KEY,
    x varchar(255),
    embed jsonb,
    embeds jsonb DEFAULT '[]'
  );
  CREATE UNIQUE INDEX my_schema_x_index ON my_schema (x)`;
const SQLITE_DDL = `
  CREATE TABLE my_schema (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    x TEXT,
    embed TEXT,
    embeds TEXT DEFAULT '[]'
  );
  CREATE UNIQUE INDEX my_schema_x_index ON my_schema (x)`;

interface Backend {
  readonly name: string;
  readonly skip: string | false;
  setup(onQuery: (event: QueryEvent) => void): {
    repo: Repo<DB>;
    ddl: string;
    cleanup: () => void;
  };
}

const backends: Backend[] = [
  {
    name: "PostgreSQL",
    skip: skipWithoutPg,
    setup: (onQuery) => ({
      repo: connectPg<DB>({ onQuery }),
      ddl: PG_DDL,
      cleanup: () => {},
    }),
  },
  ...(["sqlite3", "node:sqlite"] as const).map(
    (driver): Backend => ({
      name: `SQLite (${driver})`,
      skip: false,
      setup: (onQuery) => {
        const dir = mkdtempSync(join(tmpdir(), "ekto-embed-"));
        return {
          repo: createRepo<DB>({
            adapter: sqlite({ driver }),
            database: join(dir, "test.db"),
            onQuery,
          }),
          ddl: SQLITE_DDL,
          cleanup: () => rmSync(dir, { recursive: true, force: true }),
        };
      },
    }),
  ),
];

/** A record of the row with id ROW, as loaded. */
const stored = (fields: Partial<New<typeof MySchema>> = {}) =>
  putMeta(MySchema.new({ id: ROW, ...fields }), { state: "loaded" });

for (const backend of backends)
  describe(`EmbeddedTest on ${backend.name}`, { skip: backend.skip }, () => {
    let TestRepo: Repo<DB>;
    let cleanup: () => void;
    let events: QueryEvent[] = [];
    const transactions = () =>
      events.filter((event) => /^\s*begin/i.test(event.sql)).length;

    before(async () => {
      const setup = backend.setup((event) => events.push(event));
      TestRepo = setup.repo;
      cleanup = setup.cleanup;
      await sql.raw("DROP TABLE IF EXISTS my_schema").execute(TestRepo.kysely);
      for (const statement of setup.ddl.split(";"))
        await sql.raw(statement).execute(TestRepo.kysely);
    });

    after(async () => {
      await sql.raw("DROP TABLE IF EXISTS my_schema").execute(TestRepo.kysely);
      await TestRepo.stop();
      cleanup();
    });

    beforeEach(async () => {
      await sql.raw("DELETE FROM my_schema").execute(TestRepo.kysely);
      await sql
        .raw(`INSERT INTO my_schema (id) VALUES (${ROW})`)
        .execute(TestRepo.kysely);
      events = [];
    });

    // insert

    test("adds embeds to changeset as empty on insert", async () => {
      const record = await TestRepo.insertOrThrow(MySchema.new());
      assert.equal(record.embed, null);
      assert.deepEqual(record.embeds, []);
    });

    test("handles embeds on insert", async () => {
      let record = await TestRepo.insertOrThrow(
        change(MySchema.new()).putEmbed("embed", MyEmbed.new({ x: "xyz" })),
      );
      let embed = record.embed;
      assert.ok(embed?.id);
      assert.equal(embed.x, "xyz");
      assert.ok(embed.inserted_at);
      assert.equal(embed.inserted_at, embed.updated_at);

      record = await TestRepo.insertOrThrow(
        change(MySchema.new()).putEmbed("embeds", [MyEmbed.new({ x: "xyz" })]),
      );
      embed = record.embeds[0] ?? null;
      assert.ok(embed?.id);
      assert.equal(embed.x, "xyz");
      assert.ok(embed.inserted_at);
      assert.equal(embed.inserted_at, embed.updated_at);
    });

    test("handles embeds from struct on insert", async () => {
      let record = await TestRepo.insertOrThrow(
        MySchema.new({ embed: MyEmbed.new({ x: "xyz" }) }),
      );
      let embed = record.embed;
      assert.ok(embed?.id);
      assert.equal(embed.x, "xyz");
      assert.ok(embed.inserted_at);
      assert.equal(embed.inserted_at, embed.updated_at);

      record = await TestRepo.insertOrThrow(
        MySchema.new({ embeds: [MyEmbed.new({ x: "xyz" })] }),
      );
      embed = record.embeds[0] ?? null;
      assert.ok(embed?.id);
      assert.equal(embed.x, "xyz");
      assert.ok(embed.inserted_at);
      assert.equal(embed.inserted_at, embed.updated_at);
    });

    test("loads what it inserts", async () => {
      // Not in Ecto's test, which has no database to read from.
      const record = await TestRepo.insertOrThrow(
        MySchema.new({
          embed: MyEmbed.new({
            x: "xyz",
            sub_embed: SubEmbed.new({ y: "abc" }),
          }),
          embeds: [MyEmbed.new({ x: "one" }), MyEmbed.new({ x: "two" })],
        }),
      );
      const loaded = await TestRepo.getOrThrow(MySchema, record.id);
      assert.deepEqual(loaded.embed, record.embed);
      assert.deepEqual(loaded.embeds, record.embeds);
      assert.ok(loaded.embed?.inserted_at instanceof Date);
      assert.equal(loaded.embed?.sub_embed?.y, "abc");
      assert.equal(getMeta(loaded.embed as object)?.schema, MyEmbed);
      assert.equal(getMeta(loaded.embed as object)?.state, "loaded");
    });

    test("handles invalid embeds from struct on insert", async () => {
      const result = await TestRepo.insert(MySchema.new({ embed: 1 as never }));
      assert.ok(!result.ok);
      assert.deepEqual(result.changeset.errors, [
        { field: "embed", message: "is invalid", meta: { type: "map" } },
      ]);
    });

    test("raises on changesets in embeds from struct on insert", async () => {
      let message =
        /expected embed in my_schema to contain records, got a changeset/;
      await assert.rejects(
        TestRepo.insert(
          MySchema.new({
            embed: change(MyEmbed.new({ x: "xyz" })) as never,
          }),
        ),
        message,
      );

      message =
        /expected embeds in my_schema to contain records, got a changeset/;
      await assert.rejects(
        TestRepo.insert(
          MySchema.new({
            embeds: [change(MyEmbed.new({ x: "xyz" })) as never],
          }),
        ),
        message,
      );

      message =
        /expected sub_embed in EmbeddedSchema to contain records, got a changeset/;
      const subEmbed = change(SubEmbed.new({ y: "xyz" })) as never;
      await assert.rejects(
        TestRepo.insert(
          MySchema.new({
            embed: MyEmbed.new({ x: "xyz", sub_embed: subEmbed }),
          }),
        ),
        message,
      );
      await assert.rejects(
        TestRepo.insert(
          change(MySchema.new()).putEmbed(
            "embed",
            MyEmbed.new({ x: "xyz", sub_embed: subEmbed }),
          ),
        ),
        message,
      );
    });

    test("returns untouched changeset on constraint mismatch on insert", async () => {
      await TestRepo.insertOrThrow(MySchema.new({ x: "taken" }));
      const result = await TestRepo.insert(
        change(MySchema.new({ x: "taken" }))
          .putEmbed("embed", MyEmbed.new({ x: "xyz" }))
          .uniqueConstraint("x"),
      );
      assert.ok(!result.ok);
      const { changeset } = result;
      assert.equal(getMeta(changeset.data)?.state, "built");
      assert.equal(changeset.data.embed, null);
      const embed = changeset.changes.embed as unknown as AnyChangeset;
      assert.ok(embed instanceof Changeset);
      assert.equal(embed.data.id, null);
      assert.equal(changeset.valid, false);
    });

    test("handles nested embeds on insert", async () => {
      const embed = change(MyEmbed.new({ x: "xyz" })).putEmbed(
        "sub_embed",
        SubEmbed.new({ y: "xyz" }),
      );
      const record = await TestRepo.insertOrThrow(
        change(MySchema.new()).putEmbed("embed", embed),
      );
      assert.equal(record.embed?.sub_embed?.y, "xyz");
    });

    test("a null embeds_many column is read back as an empty list", async () => {
      // Ecto.Embedded.load(nil, many) is []: also for the fields a write
      // returns, where the column has no default.
      const inserted = await TestRepo.insertOrThrow(MySchema.new());
      await sql`UPDATE my_schema SET embeds = NULL WHERE id = ${inserted.id}`.execute(
        TestRepo.kysely,
      );
      const loaded = await TestRepo.getOrThrow(MySchema, inserted.id);
      assert.deepEqual(loaded.embeds, []);
      const updated = await TestRepo.updateOrThrow(change(loaded, { x: "n" }), {
        returning: true,
      });
      assert.deepEqual(updated.embeds, []);
      const deleted = await TestRepo.deleteOrThrow(updated, {
        returning: true,
      });
      assert.deepEqual(deleted.embeds, []);
    });

    test("handles replaced embeds on insert", async () => {
      const record = await TestRepo.insertOrThrow(
        change(MySchema.new({ embeds: [MyEmbed.new({ x: "xyz" })] })).putEmbed(
          "embeds",
          [],
        ),
      );
      assert.deepEqual(record.embeds, []);
    });

    test("duplicate pk on insert", async () => {
      const embeds = [
        change(MyEmbed.new({ x: "xyz", id: UUID })),
        change(MyEmbed.new(), { x: "abc", id: UUID }),
      ];
      const result = await TestRepo.insert(
        change(MySchema.new()).putEmbed("embeds", embeds),
      );
      assert.ok(!result.ok);
      assert.equal(result.changeset.valid, false);
      assert.deepEqual(
        result.changeset.traverseErrors(({ message }) => message),
        { embeds: [{}, { id: ["has already been taken"] }] },
      );
    });

    test("duplicate pk in the data on insert", async () => {
      // Not in Ecto's tests. The embeds of the data are surfaced without
      // their validity (Relation.surface_changes), so the invalid one raises
      // when its record is built (Ecto.Embedded.to_struct).
      const embeds = [
        MyEmbed.new({ x: "xyz", id: UUID }),
        MyEmbed.new({ x: "abc", id: UUID }),
      ];
      await assert.rejects(
        TestRepo.insert(MySchema.new({ embeds })),
        (error) =>
          error instanceof TypeError &&
          /changeset for embedded EmbeddedSchema is invalid, but the parent changeset was not marked as invalid/.test(
            error.message,
          ),
      );
    });

    test("raise when trying to autogenerate embed primary keys with type id", () => {
      // Ecto raises on insert; ekto, when the schema is defined.
      assert.throws(
        () => embeddedSchema({ id: t.id() }),
        /cannot be generated by the database/,
      );
    });

    // transactions

    const embedChangesetWithPrepare = (
      embed: object,
      prepared: boolean[],
    ): AnyChangeset =>
      change(embed).prepareChanges((cs) => {
        prepared.push(cs.repo?.inTransaction === true);
        return cs;
      });

    test("does not run transaction for embeds without prepare callbacks", async () => {
      await TestRepo.insertOrThrow(
        MySchema.new({
          embed: MyEmbed.new({ x: "xyz" }),
          embeds: [MyEmbed.new({ x: "xyz" })],
        }),
      );
      assert.equal(transactions(), 0);

      const embed = change(MyEmbed.new({ x: "xyz" })).putEmbed(
        "sub_embed",
        SubEmbed.new({ y: "xyz" }),
      );
      await TestRepo.updateOrThrow(
        change(stored({ embed: MyEmbed.new({ x: "xyz", id: UUID }) }))
          .putEmbed("embed", embed)
          .putEmbed("embeds", [MyEmbed.new({ x: "abc" })]),
      );
      assert.equal(transactions(), 0);
    });

    test("runs embed prepare callbacks in transaction", async () => {
      const prepared: boolean[] = [];
      await TestRepo.insertOrThrow(
        change(MySchema.new()).putEmbed(
          "embed",
          embedChangesetWithPrepare(MyEmbed.new({ x: "xyz" }), prepared),
        ),
      );
      assert.equal(transactions(), 1);
      assert.deepEqual(prepared, [true]);

      await TestRepo.updateOrThrow(
        change(stored()).putEmbed(
          "embed",
          embedChangesetWithPrepare(MyEmbed.new({ x: "xyz" }), prepared),
        ),
      );
      assert.equal(transactions(), 2);
      assert.deepEqual(prepared, [true, true]);

      await TestRepo.insertOrThrow(
        change(MySchema.new()).putEmbed("embeds", [
          MyEmbed.new({ x: "abc" }),
          embedChangesetWithPrepare(MyEmbed.new({ x: "xyz" }), prepared),
        ]),
      );
      assert.equal(transactions(), 3);
      assert.deepEqual(prepared, [true, true, true]);
    });

    test("runs nested embed prepare callbacks in transaction", async () => {
      const prepared: boolean[] = [];
      const embed = change(MyEmbed.new({ x: "xyz" })).putEmbed(
        "sub_embed",
        embedChangesetWithPrepare(SubEmbed.new({ y: "xyz" }), prepared),
      );
      await TestRepo.insertOrThrow(
        change(MySchema.new()).putEmbed("embed", embed),
      );
      assert.equal(transactions(), 1);
      assert.deepEqual(prepared, [true]);
    });

    test("the transaction rolls back when an embed's prepare callback throws", async () => {
      // Not in Ecto's test.
      const embed = change(MyEmbed.new({ x: "xyz" })).prepareChanges(
        async (cs) => {
          await cs.repo?.insert(MySchema.new({ x: "side effect" }));
          throw new Error("prepare failed");
        },
      );
      await assert.rejects(
        TestRepo.insert(change(MySchema.new()).putEmbed("embed", embed)),
        /prepare failed/,
      );
      assert.equal(await TestRepo.aggregate(MySchema, "count"), 1);
    });

    test("raises on embed changesets for another struct", async () => {
      const base = change(MySchema.new());
      const changeset = new Changeset({
        ...base,
        changes: { embed: change(SubEmbed.new()) as never },
      });
      await assert.rejects(
        TestRepo.insert(changeset),
        /expected changeset for embedded schema/,
      );
    });

    // update

    test("skips embeds on update when not changing", async () => {
      const embed = MyEmbed.new({ x: "xyz" });

      // If embed is not in changeset, embeds are left out
      let record = await TestRepo.updateOrThrow(
        change(stored({ embed }), { x: "abc" }),
      );
      assert.equal(record.embed, embed);

      record = await TestRepo.updateOrThrow(
        change(stored({ embeds: [embed] }), { x: "abc" }),
      );
      assert.deepEqual(record.embeds, [embed]);
    });

    test("inserting embeds on update", async () => {
      let record = await TestRepo.updateOrThrow(
        change(stored()).putEmbed("embed", MyEmbed.new({ x: "xyz" })),
      );
      let embed = record.embed;
      assert.ok(embed?.id);
      assert.equal(embed.x, "xyz");
      assert.ok(embed.updated_at);

      record = await TestRepo.updateOrThrow(
        change(stored()).putEmbed("embeds", [MyEmbed.new({ x: "xyz" })]),
      );
      embed = record.embeds[0] ?? null;
      assert.ok(embed?.id);
      assert.equal(embed.x, "xyz");
      assert.ok(embed.updated_at);
    });

    test("replacing embeds on update", async () => {
      let embed: MyEmbedRecord | null = MyEmbed.new({ x: "xyz", id: UUID });

      // Replacing embed with a new one
      let record = await TestRepo.updateOrThrow(
        change(stored({ embed })).putEmbed("embed", MyEmbed.new({ x: "abc" })),
      );
      embed = record.embed;
      assert.ok(embed);
      assert.notEqual(embed.id, UUID);
      assert.equal(embed.x, "abc");
      assert.ok(embed.inserted_at);
      assert.ok(embed.updated_at);

      // Replacing embed with null
      record = await TestRepo.updateOrThrow(
        change(stored({ embed })).putEmbed("embed", null),
      );
      assert.equal(record.embed, null);
    });

    test("changing embeds on update raises if there is no id", async () => {
      const embed = MyEmbed.new({ x: "xyz" });

      // Raises if there's no id
      const embedChangeset = change(embed, { x: "abc" });
      await assert.rejects(
        TestRepo.update(
          change(stored({ embed })).putEmbed("embed", embedChangeset),
        ),
        NoPrimaryKeyValueError,
      );
    });

    test("changing embeds on update", async () => {
      const sample = MyEmbed.new({ x: "xyz", id: UUID });
      const sampleChangeset = change(sample, { x: "abc" });

      const changeset = change(stored({ embed: sample })).putEmbed(
        "embed",
        sampleChangeset,
      );
      let record = await TestRepo.updateOrThrow(changeset);
      let embed = record.embed;
      assert.equal(embed?.id, UUID);
      assert.equal(embed?.x, "abc");
      assert.equal(embed?.inserted_at, null);
      assert.ok(embed?.updated_at);

      const mapChangeset = changeset.putEmbed("embed", { id: UUID, x: "def" });
      record = await TestRepo.updateOrThrow(mapChangeset);
      embed = record.embed;
      assert.equal(embed?.id, UUID);
      assert.equal(embed?.x, "def");
      assert.equal(embed?.inserted_at, null);
      assert.ok(embed?.updated_at);

      record = await TestRepo.updateOrThrow(
        change(stored({ embeds: [sample] })).putEmbed("embeds", [
          sampleChangeset,
        ]),
      );
      embed = record.embeds[0] ?? null;
      assert.equal(embed?.id, UUID);
      assert.equal(embed?.x, "abc");
      assert.equal(embed?.inserted_at, null);
      assert.ok(embed?.updated_at);
    });

    test("empty changeset on update", async () => {
      const embed = MyEmbed.new({ x: "xyz", id: UUID });
      const noChanges = change(embed);

      let record = await TestRepo.updateOrThrow(
        change(stored({ embed }), { x: "abc" }).putEmbed("embed", noChanges),
      );
      assert.equal(record.embed?.updated_at, null);

      const changes = change(
        MyEmbed.new({ x: "xyz", id: "30313233-3435-3637-3839-616263646567" }),
        { x: "abc" },
      );
      record = await TestRepo.updateOrThrow(
        change(stored({ embeds: [embed] })).putEmbed("embeds", [
          noChanges,
          changes,
        ]),
      );
      assert.equal(record.embeds[0]?.updated_at, null);
    });

    test("removing embeds on update", async () => {
      const embed = MyEmbed.new({ x: "xyz", id: UUID });

      let record = await TestRepo.updateOrThrow(
        change(stored({ embed })).putEmbed("embed", null),
      );
      assert.equal(record.embed, null);

      record = await TestRepo.updateOrThrow(
        change(stored({ embeds: [embed] })).putEmbed("embeds", []),
      );
      assert.deepEqual(record.embeds, []);
    });

    test("updated_at is auto-updated", async () => {
      const embed = MyEmbed.new({ x: "xyz", id: UUID });
      let record = await TestRepo.insertOrThrow(MySchema.new({ embed }));
      const insertedAtOrig = record.embed?.inserted_at;
      const updatedAtOrig = record.embed?.updated_at;
      assert.ok(insertedAtOrig && updatedAtOrig);

      assert.ok(record.embed);
      const embedChangeset = change(record.embed, { x: "abc" });
      record = await TestRepo.updateOrThrow(
        change(record).putEmbed("embed", embedChangeset),
      );
      const insertedAtNew = record.embed?.inserted_at;
      const updatedAtNew = record.embed?.updated_at;
      assert.ok(insertedAtNew && updatedAtNew);
      assert.equal(insertedAtNew.getTime(), insertedAtOrig.getTime());
      assert.ok(updatedAtNew.getTime() > updatedAtOrig.getTime());
    });

    test("returns untouched changeset on constraint mismatch on update", async () => {
      await TestRepo.insertOrThrow(MySchema.new({ x: "foo" }));
      const embed = MyEmbed.new({ x: "xyz" });
      const result = await TestRepo.update(
        change(stored({ embed: null }), { x: "foo" })
          .putEmbed("embed", embed)
          .uniqueConstraint("x"),
      );
      assert.ok(!result.ok);
      const { changeset } = result;
      assert.equal(changeset.data.embed, null);
      const changed = changeset.changes.embed as unknown as AnyChangeset;
      assert.ok(changed instanceof Changeset);
      assert.equal(changed.data.id, null);
      assert.equal(changeset.valid, false);
    });

    test("handles nested embeds on update", async () => {
      const embed = MyEmbed.new({ id: UUID, x: "xyz" });
      const embedChangeset = change(embed).putEmbed(
        "sub_embed",
        SubEmbed.new({ y: "xyz" }),
      );
      const record = await TestRepo.updateOrThrow(
        change(stored({ embed })).putEmbed("embed", embedChangeset),
      );
      assert.equal(record.embed?.sub_embed?.y, "xyz");
    });

    // repo_test.exs

    test("insertAll with an embedsOne field", async () => {
      await TestRepo.insertAll(MySchema, [
        { x: "one", embed: MyEmbed.new({ x: "x" }) },
      ]);
      const row = await TestRepo.getByOrThrow(MySchema, { x: "one" });
      // As Ecto's insert_all, embeds are written as given: no id is generated.
      assert.equal(row?.embed?.id, null);
      assert.equal(row?.embed?.x, "x");
    });

    test("insertAll with an embedsMany field", async () => {
      await TestRepo.insertAll(MySchema, [
        { x: "many", embeds: [MyEmbed.new({ x: "x" })] },
      ]);
      const row = await TestRepo.getByOrThrow(MySchema, { x: "many" });
      assert.equal(row?.embeds.length, 1);
      assert.equal(row?.embeds[0]?.id, null);
      assert.equal(row?.embeds[0]?.x, "x");
    });

    test("insertAll raises when an embedded record is needed", async () => {
      await assert.rejects(
        TestRepo.insertAll(MySchema, [{ embed: { x: "x" } as never }]),
        /does not match type/,
      );
      await assert.rejects(
        TestRepo.insertAll(MySchema, [{ embeds: [{ x: "x" }] as never }]),
        /does not match type/,
      );
    });

    test("insert surfaces embed fields", async () => {
      const withX = (data: MyEmbedRecord, params: Record<string, unknown>) =>
        cast(data, params, ["id", "x"]);

      // embedsOne
      let inserted = await TestRepo.insertOrThrow(
        cast(
          MySchema.new({
            embed: MyEmbed.new({
              x: "old_x",
              sub_embed: SubEmbed.new({ y: "old_y" }),
            }),
          }),
          { embed: { x: "new_x" } },
          [],
        ).castEmbed("embed", { with: withX }),
      );
      assert.equal(inserted.embed?.x, "new_x");
      assert.equal(inserted.embed?.sub_embed?.y, "old_y");

      // embedsMany
      const dataEmbed1 = MyEmbed.new({
        id: UUID,
        x: "old_x_1",
        sub_embed: SubEmbed.new({ y: "old_y_1" }),
      });
      const dataEmbed2 = MyEmbed.new({
        id: "30313233-3435-3637-3839-616263646567",
        x: "old_x_2",
      });
      inserted = await TestRepo.insertOrThrow(
        cast(
          MySchema.new({ embeds: [dataEmbed1, dataEmbed2] }),
          { embeds: [{ id: UUID, x: "new_x_1" }, {}] },
          [],
        ).castEmbed("embeds", { with: withX }),
      );
      const [first, second] = inserted.embeds;
      assert.equal(first?.id, UUID);
      assert.equal(first?.x, "new_x_1");
      assert.equal(first?.sub_embed?.y, "old_y_1");
      assert.ok(second?.id);
      assert.notEqual(second.id, dataEmbed2.id);
      assert.equal(second.x, null);
    });

    test("prepareChanges on embeds", async () => {
      let preparedRepo: unknown;
      let counter = 0;
      const embedChangeset = cast(MyEmbed.new(), { x: "one" }, ["x"])
        .prepareChanges((changeset) => {
          preparedRepo = changeset.repo;
          counter = 1;
          return changeset;
        })
        .prepareChanges((changeset) => {
          assert.equal(counter, 1);
          counter = 2;
          return changeset.updateChange("x", (x) => x?.toUpperCase() ?? null);
        });

      const changeset = cast(MySchema.new(), { x: "one" }, ["x"]).putEmbed(
        "embeds",
        [embedChangeset],
      );
      const record = await TestRepo.insertOrThrow(changeset);
      assert.equal(record.embeds[0]?.x, "ONE");
      assert.equal(transactions(), 1);
      // Ecto's TestRepo: here, the Repo of the transaction it runs in.
      assert.equal((preparedRepo as Repo<DB>).inTransaction, true);
      assert.equal(counter, 2);
    });

    test("replaceAll replaces embeds too", async () => {
      // Ecto's "passes all fields+embeds on replace_all".
      await TestRepo.insertOrThrow(
        MySchema.new({ id: ROW, embeds: [MyEmbed.new({ x: "new" })] }),
        { onConflict: "replaceAll", conflictTarget: ["id"] },
      );
      const loaded = await TestRepo.getOrThrow(MySchema, ROW);
      assert.equal(loaded.embeds[0]?.x, "new");
    });

    // delete

    test("embeds are not removed on delete", async () => {
      const embed = MyEmbed.new({ id: UUID, x: "xyz" });

      let record = await TestRepo.deleteOrThrow(stored({ embed }));
      assert.equal(record.embed, embed);

      await sql
        .raw(`INSERT INTO my_schema (id) VALUES (${ROW})`)
        .execute(TestRepo.kysely);
      record = await TestRepo.deleteOrThrow(stored({ embeds: [embed] }));
      assert.deepEqual(record.embeds, [embed]);
    });
  });
