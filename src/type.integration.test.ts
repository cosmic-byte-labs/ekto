// Ecto's integration_test/cases/type.exs (Ecto.Integration.TypeTest), on ekto.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Expression, type RawBuilder, sql } from "kysely";
import { change } from "./changeset.ts";
import {
  Custom,
  from,
  Item,
  ItemColor,
  integrationSuites,
  kysely,
  Order,
  Post,
  Tag,
  Usec,
  User,
} from "./integration.test-helper.ts";
import { decimal } from "./type.ts";

const tagQuery = () => from(Tag);
type TagQuery = ReturnType<typeof tagQuery>;
const postQuery = () => from(Post);
type PostQuery = ReturnType<typeof postQuery>;

const bytes = (value: unknown) =>
  value === null ? null : Uint8Array.from(value as Uint8Array);
const decimalEqual = (a: unknown, b: string) =>
  assert.ok(
    decimal.equal?.(String(a), b),
    `expected ${String(a)} to equal ${b}`,
  );

integrationSuites("TypeTest", "ekto_int_type", (s) => {
  const isPg = s.adapter === "postgres";

  test("primitive types", async () => {
    const { repo } = s;
    const integer = 1;
    const float = 0.1;
    const blob = Uint8Array.of(0, 1);
    const uuid = "00010203-0405-4607-8809-0a0b0c0d0e0f";
    let datetime = new Date("2014-01-16T20:26:51Z");

    await repo.insertOrThrow(
      Post.new({
        blob,
        public: true,
        visits: integer,
        uuid,
        counter: integer,
        inserted_at: datetime,
        intensity: float,
      }),
    );

    // nil
    assert.deepEqual(
      (await repo.all(from("posts").select(sql<null>`NULL`.as("n")))).map(
        (r) => r.n,
      ),
      [null],
    );

    // ID
    assert.deepEqual(
      (await repo.all(from(Post).where("counter", "=", integer))).map(
        (p) => p.counter,
      ),
      [1],
    );

    // Integers
    assert.deepEqual(
      (await repo.all(from(Post).where("visits", "=", integer))).map(
        (p) => p.visits,
      ),
      [1],
    );
    assert.deepEqual(
      (await repo.all(from(Post).where("visits", "=", sql.lit<number>(1)))).map(
        (p) => p.visits,
      ),
      [1],
    );
    assert.deepEqual(
      (
        await repo.all(
          from("posts").select((eb) => eb("visits", "+", sql.lit(2)).as("v")),
        )
      ).map((r) => r.v),
      [3],
    );

    // Floats
    assert.deepEqual(
      (await repo.all(from(Post).where("intensity", "=", float))).map(
        (p) => p.intensity,
      ),
      [0.1],
    );
    assert.deepEqual(
      (
        await repo.all(from(Post).where("intensity", "=", sql<number>`0.1`))
      ).map((p) => p.intensity),
      [0.1],
    );
    assert.deepEqual(
      (
        await repo.all(
          from(Post).select((eb) =>
            eb("intensity", "*", sql.lit(5)).as("intensity"),
          ),
        )
      ).map((p) => p.intensity),
      [0.5],
    );

    // Booleans
    assert.deepEqual(
      (await repo.all(from(Post).where("public", "=", true))).map(
        (p) => p.public,
      ),
      [true],
    );
    assert.deepEqual(
      (await repo.all(from(Post).where("public", "=", sql<boolean>`true`))).map(
        (p) => p.public,
      ),
      [true],
    );

    // Binaries
    const blobLiteral = isPg
      ? sql<Uint8Array>`'\\x0001'::bytea`
      : sql<Uint8Array>`x'0001'`;
    assert.deepEqual(
      (await repo.all(from(Post).where("blob", "=", blobLiteral))).map((p) =>
        bytes(p.blob),
      ),
      [blob],
    );
    assert.deepEqual(
      (await repo.all(from(Post).where("blob", "=", blob))).map((p) =>
        bytes(p.blob),
      ),
      [blob],
    );

    // UUID
    assert.deepEqual(
      (await repo.all(from(Post).where("uuid", "=", uuid))).map((p) => p.uuid),
      [uuid],
    );

    // NaiveDatetime
    assert.deepEqual(
      (await repo.all(from(Post).where("inserted_at", "=", datetime))).map(
        (p) => p.inserted_at,
      ),
      [datetime],
    );

    // Datetime
    datetime = new Date(Math.floor(Date.now() / 1000) * 1000);
    await repo.insertOrThrow(User.new({ inserted_at: datetime }));
    assert.deepEqual(
      (await repo.all(from(User).where("inserted_at", "=", datetime))).map(
        (u) => u.inserted_at,
      ),
      [datetime],
    );

    // usec
    let naiveDatetime = new Date("2014-01-16T20:26:51.000Z");
    datetime = new Date("2014-01-16T20:26:51.000Z");
    await repo.insertOrThrow(
      Usec.new({
        naive_datetime_usec: naiveDatetime,
        utc_datetime_usec: datetime,
      }),
    );
    assert.deepEqual(
      (
        await repo.all(
          from(Usec).where("naive_datetime_usec", "=", naiveDatetime),
        )
      ).map((u) => u.naive_datetime_usec),
      [naiveDatetime],
    );
    assert.deepEqual(
      (
        await repo.all(from(Usec).where("utc_datetime_usec", "=", datetime))
      ).map((u) => u.utc_datetime_usec),
      [datetime],
    );

    naiveDatetime = new Date("2014-01-16T20:26:51.123Z");
    datetime = new Date("2014-01-16T20:26:51.123Z");
    await repo.insertOrThrow(
      Usec.new({
        naive_datetime_usec: naiveDatetime,
        utc_datetime_usec: datetime,
      }),
    );
    assert.deepEqual(
      (
        await repo.all(
          from(Usec).where("naive_datetime_usec", "=", naiveDatetime),
        )
      ).map((u) => u.naive_datetime_usec),
      [naiveDatetime],
    );
    assert.deepEqual(
      (
        await repo.all(from(Usec).where("utc_datetime_usec", "=", datetime))
      ).map((u) => u.utc_datetime_usec),
      [datetime],
    );
  });

  // Ecto types the literal as a float; pg gives the numeric as a string.
  test("primitive types float literal", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({}));
    assert.deepEqual(
      (await repo.all(from("posts").select(sql`1500.0`.as("n")))).map(
        (r) => r.n,
      ),
      [isPg ? "1500.0" : 1500.0],
    );
  });

  test("primitive types boolean negate", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ public: true }));
    assert.deepEqual(
      (
        await repo.all(
          from(Post)
            .where("public", "=", true)
            .select((eb) => eb.not("public").as("public")),
        )
      ).map((p) => p.public),
      [false],
    );
    assert.deepEqual(
      (
        await repo.all(
          from(Post)
            .where("public", "=", true)
            .select((eb) => eb.not(eb.not("public")).as("public")),
        )
      ).map((p) => p.public),
      [true],
    );
  });

  test("aggregate types", async () => {
    const { repo } = s;
    const datetime = new Date("2014-01-16T20:26:51Z");
    await repo.insertOrThrow(Post.new({ inserted_at: datetime }));
    assert.deepEqual(
      await repo.aggregate(Post, "max", "inserted_at"),
      datetime,
    );
  });

  test("aggregate custom types", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ wrapped_visits: ["int", 10] }));
    const sum = await repo.aggregate(Post, "sum", "wrapped_visits");
    assert.ok(Array.isArray(sum));
    assert.equal(sum[0], "int");
  });

  // Ecto loads the aggregate with the field's type; a plain row has SQLite's text.
  test("aggregate filter types", async () => {
    const { repo } = s;
    const datetime = new Date("2014-01-16T20:26:51Z");
    await repo.insertOrThrow(Post.new({ inserted_at: datetime }));
    const rows = await repo.all(
      from("posts").select((eb) =>
        eb.fn.max("inserted_at").filterWhere("public", "=", true).as("max"),
      ),
    );
    assert.deepEqual(
      rows.map((r) => r.max),
      [isPg ? datetime : "2014-01-16T20:26:51Z"],
    );
  });

  test("coalesce text type when default", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ blob: null }));
    const blob = Buffer.from([0, 1]);
    const posts = await repo.all(
      from(Post).select((eb) =>
        eb.fn.coalesce("blob", eb.val(blob)).as("blob"),
      ),
    );
    assert.deepEqual(
      posts.map((p) => bytes(p.blob)),
      [Uint8Array.from(blob)],
    );
  });

  test("coalesce text type when value", async () => {
    const { repo } = s;
    const blob = Uint8Array.of(0, 2);
    const defaultBlob = Buffer.from([0, 1]);
    await repo.insertOrThrow(Post.new({ blob }));
    const posts = await repo.all(
      from(Post).select((eb) =>
        eb.fn.coalesce("blob", eb.val(defaultBlob)).as("blob"),
      ),
    );
    assert.deepEqual(
      posts.map((p) => bytes(p.blob)),
      [blob],
    );
  });

  test("binary id type", async () => {
    const { repo } = s;
    const custom = await repo.insertOrThrow(Custom.new());
    const bid = custom.bid;
    assert.deepEqual(
      (await repo.all(Custom)).map((c) => c.bid),
      [bid],
    );
  });

  test("text type as blob", {
    skip: s.excluded("like_match_blob"),
  }, async () => {
    const { repo } = s;
    const post = await repo.insertOrThrow(
      Post.new({ blob: Uint8Array.of(0, 1, 2) }),
    );
    const id = post.id;
    assert.deepEqual(bytes(post.blob), Uint8Array.of(0, 1, 2));
    assert.deepEqual(
      (
        await repo.all(from(Post).where("blob", "like", Uint8Array.of(0, 1, 2)))
      ).map((p) => p.id),
      [id],
    );
  });

  test("text type as string", {
    skip: s.excluded("like_match_blob", "text_type_as_string"),
  }, async () => {
    const { repo } = s;
    const hello = new TextEncoder().encode("hello");
    const post = await repo.insertOrThrow(Post.new({ blob: hello }));
    const id = post.id;
    assert.deepEqual(bytes(post.blob), hello);
    assert.deepEqual(
      (await repo.all(from(Post).where("blob", "like", hello))).map(
        (p) => p.id,
      ),
      [id],
    );
  });

  test("array type", { skip: s.excluded("array_type") }, async () => {
    const { repo } = s;
    const ints = [1, 2, 3];
    let tag = await repo.insertOrThrow(Tag.new({ ints }));
    const intsOf = async (where: (q: TagQuery) => typeof q) =>
      (await repo.all(where(from(Tag)))).map((t) => t.ints);

    assert.deepEqual(
      await intsOf((q) => q.where((eb) => eb("ints", "=", eb.val([])))),
      [],
    );
    assert.deepEqual(
      await intsOf((q) => q.where((eb) => eb("ints", "=", eb.val([1, 2, 3])))),
      [ints],
    );

    // Both sides interpolation
    assert.deepEqual(
      await intsOf((q) =>
        q.where((eb) =>
          eb(eb.val("b"), "=", eb.fn.any(eb.val(["a", "b", "c"]))),
        ),
      ),
      [ints],
    );
    assert.deepEqual(
      await intsOf((q) =>
        q.where((eb) =>
          eb(eb.val("b"), "in", [eb.val("a"), eb.val("b"), eb.val("c")]),
        ),
      ),
      [ints],
    );

    // Querying
    assert.deepEqual(
      await intsOf((q) => q.where("ints", "=", sql<number[]>`ARRAY[1, 2, 3]`)),
      [ints],
    );
    assert.deepEqual(
      await intsOf((q) =>
        q.where((eb) => eb(sql.lit(0), "=", eb.fn.any("ints"))),
      ),
      [],
    );
    assert.deepEqual(
      await intsOf((q) =>
        q.where((eb) => eb(sql.lit(1), "=", eb.fn.any("ints"))),
      ),
      [ints],
    );

    // Update
    tag = await repo.updateOrThrow(change(tag, { ints: null }));
    assert.equal((await repo.getOrThrow(Tag, tag.id)).ints, null);

    tag = await repo.updateOrThrow(change(tag, { ints: [3, 2, 1] }));
    assert.deepEqual((await repo.getOrThrow(Tag, tag.id)).ints, [3, 2, 1]);

    // Update all
    let result = await repo.exec(
      kysely.updateTable("tags").set({ ints: sql`array_append(ints, ${0})` }),
    );
    assert.equal(result.count, 1);
    assert.deepEqual((await repo.getOrThrow(Tag, tag.id)).ints, [3, 2, 1, 0]);

    result = await repo.exec(
      kysely.updateTable("tags").set({ ints: sql`array_remove(ints, ${2})` }),
    );
    assert.equal(result.count, 1);
    assert.deepEqual((await repo.getOrThrow(Tag, tag.id)).ints, [3, 1, 0]);

    const { count } = await repo.updateAll(Tag, { set: { ints: null } });
    assert.equal(count, 1);
    assert.equal((await repo.getOrThrow(Tag, tag.id)).ints, null);
  });

  test("array type with custom types", {
    skip: s.excluded("array_type"),
  }, async () => {
    const { repo } = s;
    const uuids = ["51fcfbdd-ad60-4ccb-8bf9-47aabd66d075"];
    await repo.insertOrThrow(
      Tag.new({ uuids: ["51fcfbdd-ad60-4ccb-8bf9-47aabd66d075"] }),
    );

    assert.deepEqual(
      (
        await repo.all(from(Tag).where((eb) => eb("uuids", "=", eb.val([]))))
      ).map((t) => t.uuids),
      [],
    );
    assert.deepEqual(
      (
        await repo.all(
          from(Tag).where((eb) =>
            eb("uuids", "=", eb.val(["51fcfbdd-ad60-4ccb-8bf9-47aabd66d075"])),
          ),
        )
      ).map((t) => t.uuids),
      [uuids],
    );

    const { count } = await repo.updateAll(Tag, { set: { uuids: null } });
    assert.equal(count, 1);
    assert.deepEqual(
      (await repo.all(Tag)).map((t) => t.uuids),
      [null],
    );
  });

  test("array type with nil in array", {
    skip: s.excluded("array_type"),
  }, async () => {
    const { repo } = s;
    const tag = await repo.insertOrThrow(Tag.new({ ints: [1, null, 3] }));
    assert.deepEqual(tag.ints, [1, null, 3]);
  });

  test("untyped map", { skip: s.excluded("map_type") }, async () => {
    const { repo } = s;
    const post1 = await repo.insertOrThrow(
      Post.new({ meta: { foo: "bar", baz: "bat" } }),
    );
    const post2 = await repo.insertOrThrow(
      Post.new({ meta: { foo: "bar", baz: "bat" } }),
    );

    assert.deepEqual(
      (await repo.all(from(Post).where("id", "=", String(post1.id)))).map(
        (p) => p.meta,
      ),
      [{ foo: "bar", baz: "bat" }],
    );
    assert.deepEqual(
      (await repo.all(from(Post).where("id", "=", String(post2.id)))).map(
        (p) => p.meta,
      ),
      [{ foo: "bar", baz: "bat" }],
    );
  });

  test("typed string map", { skip: s.excluded("map_type") }, async () => {
    const { repo } = s;
    const post1 = await repo.insertOrThrow(
      Post.new({ links: { foo: "http://foo.com", bar: "http://bar.com" } }),
    );
    const post2 = await repo.insertOrThrow(
      Post.new({ links: { foo: "http://foo.com", bar: "http://bar.com" } }),
    );

    assert.deepEqual(
      (await repo.all(from(Post).where("id", "=", String(post1.id)))).map(
        (p) => p.links,
      ),
      [{ foo: "http://foo.com", bar: "http://bar.com" }],
    );
    assert.deepEqual(
      (await repo.all(from(Post).where("id", "=", String(post2.id)))).map(
        (p) => p.links,
      ),
      [{ foo: "http://foo.com", bar: "http://bar.com" }],
    );
  });

  test("typed float map", { skip: s.excluded("map_type") }, async () => {
    const { repo } = s;
    const post = await repo.insertOrThrow(
      Post.new({ intensities: { foo: 1.0, bar: 416500.0 } }),
    );
    assert.deepEqual(
      (await repo.all(from(Post).where("id", "=", String(post.id)))).map(
        (p) => p.intensities,
      ),
      [{ foo: 1.0, bar: 416500.0 }],
    );
  });

  test("map type on update", { skip: s.excluded("map_type") }, async () => {
    const { repo } = s;
    let post = await repo.insertOrThrow(Post.new({ meta: { world: "hello" } }));
    assert.deepEqual((await repo.getOrThrow(Post, post.id)).meta, {
      world: "hello",
    });

    post = await repo.updateOrThrow(change(post, { meta: { hello: "world" } }));
    assert.deepEqual((await repo.getOrThrow(Post, post.id)).meta, {
      hello: "world",
    });

    await repo.updateAll(Post, { set: { meta: { world: "hello" } } }, (q) =>
      q.where("id", "=", String(post.id)),
    );
    assert.deepEqual((await repo.getOrThrow(Post, post.id)).meta, {
      world: "hello",
    });
  });

  // Ecto's `o.metadata[...]` is PostgreSQL's `#>` with the path as text[].
  const path = (...keys: (string | number)[]): RawBuilder<unknown> =>
    sql`meta #> ${keys.map(String)}::text[]`;
  const json = (value: unknown): Expression<unknown> =>
    sql`${JSON.stringify(value)}::jsonb`;
  const extract = async (expression: RawBuilder<unknown>) =>
    (await s.repo.one(from("orders").select(expression.as("value"))))?.value ??
    null;
  const orderIdWhere = async (
    expression: RawBuilder<unknown>,
    value: unknown,
  ) =>
    (
      await s.repo.one(
        from(Order).where((eb) => eb(expression, "=", json(value))),
      )
    )?.id ?? null;

  test("json_extract_path with primitive values", {
    skip: s.excluded("map_type", "json_extract_path"),
  }, async () => {
    const order = await s.repo.insertOrThrow(
      Order.new({
        meta: {
          id: 123,
          time: "09:00:00",
          code: "good",
          "'single quoted'": "bar",
          '"double quoted"': "baz",
          enabled: true,
          extra: [{ enabled: false }],
        },
      }),
    );

    assert.equal(await extract(path("id")), 123);
    assert.equal(await extract(path("bad")), null);
    assert.equal(await extract(path("bad", "bad")), null);

    const field = "id";
    assert.equal(await extract(path(field)), 123);
    assert.equal(await extract(path("time")), "09:00:00");
    assert.equal(await extract(path("'single quoted'")), "bar");
    assert.equal(await extract(path("';")), null);
    assert.equal(await extract(path('"double quoted"')), "baz");
    assert.equal(await extract(path("enabled")), true);
    assert.equal(await extract(path("extra", 0, "enabled")), false);

    // where
    assert.equal(await orderIdWhere(path("id"), 123), order.id);
    assert.equal(await orderIdWhere(path("id"), 456), null);
    assert.equal(await orderIdWhere(path("code"), "good"), order.id);
    assert.equal(await orderIdWhere(path("code"), "bad"), null);
    assert.equal(await orderIdWhere(path("enabled"), true), order.id);
    assert.equal(
      await orderIdWhere(path("extra", 0, "enabled"), false),
      order.id,
    );
  });

  test("json_extract_path with arrays and objects", {
    skip: s.excluded("map_type", "json_extract_path"),
  }, async () => {
    const order = await s.repo.insertOrThrow(
      Order.new({ meta: { tags: [{ name: "red" }, { name: "green" }] } }),
    );

    assert.equal(await extract(path("tags", 0, "name")), "red");
    assert.equal(await extract(path("tags", 99, "name")), null);

    const index = 1;
    assert.equal(await extract(path("tags", index, "name")), "green");

    // where
    assert.equal(await orderIdWhere(path("tags", 0, "name"), "red"), order.id);
    assert.equal(await orderIdWhere(path("tags", 0, "name"), "blue"), null);
    assert.equal(await orderIdWhere(path("tags", 99, "name"), "red"), null);
  });

  test("json_extract_path with custom field source", {
    skip: s.excluded("map_type", "json_extract_path"),
  }, async () => {
    const order = await s.repo.insertOrThrow(
      Order.new({ meta: { tags: [{ name: "red" }, { name: "green" }] } }),
    );
    assert.equal(await orderIdWhere(path("tags", 0, "name"), "red"), order.id);
  });

  test("embeds one", { skip: s.excluded("map_type") }, async () => {
    const { repo } = s;
    const item = Item.new({ price: 123, valid_at: "2014-01-16" });
    const order = await repo.insertOrThrow(
      change(Order.new()).putEmbed("item", item),
    );

    let dbitem = (await repo.getOrThrow(Order, order.id)).item;
    assert.ok(dbitem);
    assert.equal(dbitem.reference, item.reference);
    assert.equal(dbitem.price, item.price);
    assert.equal(dbitem.valid_at, item.valid_at);
    assert.ok(dbitem.id);

    dbitem = (await repo.all(from(Order).select("item")))[0]?.item ?? null;
    assert.ok(dbitem);
    assert.equal(dbitem.reference, item.reference);
    assert.equal(dbitem.price, item.price);
    assert.equal(dbitem.valid_at, item.valid_at);
    assert.ok(dbitem.id);

    const updated = change(dbitem, { price: 456 }).applyChanges();
    assert.equal(
      (await repo.updateAll(Order, { set: { item: updated } })).count,
      1,
    );
    assert.equal((await repo.getOrThrow(Order, order.id)).item?.price, 456);
  });

  test("json_extract_path with embeds", {
    skip: s.excluded("map_type", "json_extract_path"),
  }, async () => {
    await s.repo.insertOrThrow(
      Order.new({ items: [Item.new({ valid_at: "2020-01-01" })] }),
    );
    assert.equal(
      await extract(sql`items #> ${["0", "valid_at"]}::text[]`),
      "2020-01-01",
    );
  });

  test("embeds one with custom type", {
    skip: s.excluded("map_type", "map_type_schemaless"),
  }, async () => {
    const { repo } = s;
    const item = Item.new({ price: 123, reference: "PREFIX-EXAMPLE" });
    const order = await repo.insertOrThrow(
      change(Order.new()).putEmbed("item", item),
    );

    const dbitem = (await repo.getOrThrow(Order, order.id)).item;
    assert.equal(dbitem?.reference, "PREFIX-EXAMPLE");
    const rows = await repo.all(from("orders").select("item"));
    assert.equal(rows.length, 1);
    assert.equal(
      (rows[0]?.item as { reference: string } | undefined)?.reference,
      "EXAMPLE",
    );
  });

  test("empty embeds one", { skip: s.excluded("map_type") }, async () => {
    const { repo } = s;
    const order = await repo.insertOrThrow(Order.new());
    assert.equal(order.item, null);
    assert.equal((await repo.getOrThrow(Order, order.id)).item, null);
  });

  test("embeds many", {
    skip: s.excluded("map_type", "array_type"),
  }, async () => {
    const { repo } = s;
    const item = Item.new({ price: 123, valid_at: "2014-01-16" });
    const tag = await repo.insertOrThrow(
      change(Tag.new()).putEmbed("items", [item]),
    );

    let [dbitem] = (await repo.getOrThrow(Tag, tag.id)).items;
    assert.ok(dbitem);
    assert.equal(dbitem.price, item.price);
    assert.equal(dbitem.valid_at, item.valid_at);
    assert.ok(dbitem.id);

    const all = (await repo.all(from(Tag).select("items"))).map((t) => t.items);
    assert.equal(all.length, 1);
    [dbitem] = all[0] ?? [];
    assert.ok(dbitem);
    assert.equal(dbitem.price, item.price);
    assert.equal(dbitem.valid_at, item.valid_at);
    assert.ok(dbitem.id);

    const updated = change(dbitem, { price: 456 }).applyChanges();
    assert.equal(
      (await repo.updateAll(Tag, { set: { items: [updated] } })).count,
      1,
    );
    assert.equal((await repo.getOrThrow(Tag, tag.id)).items[0]?.price, 456);
  });

  test("empty embeds many", {
    skip: s.excluded("map_type", "array_type"),
  }, async () => {
    const { repo } = s;
    const tag = await repo.insertOrThrow(Tag.new());
    assert.deepEqual(tag.items, []);
    assert.deepEqual((await repo.getOrThrow(Tag, tag.id)).items, []);
  });

  test("nested embeds", {
    skip: s.excluded("map_type", "array_type"),
  }, async () => {
    const { repo } = s;
    const red = ItemColor.new({ name: "red" });
    const blue = ItemColor.new({ name: "blue" });
    const item = Item.new({ primary_color: red, secondary_colors: [blue] });
    const order = await repo.insertOrThrow(
      change(Order.new()).putEmbed("item", item),
    );

    let dbitem = (await repo.getOrThrow(Order, order.id)).item;
    assert.equal(dbitem?.primary_color?.name, "red");
    assert.deepEqual(
      dbitem?.secondary_colors.map((c) => c.name),
      ["blue"],
    );
    assert.ok(dbitem?.id);
    assert.ok(dbitem?.primary_color?.id);

    dbitem = (await repo.all(from(Order).select("item")))[0]?.item ?? null;
    assert.equal(dbitem?.primary_color?.name, "red");
    assert.deepEqual(
      dbitem?.secondary_colors.map((c) => c.name),
      ["blue"],
    );
    assert.ok(dbitem?.id);
    assert.ok(dbitem?.primary_color?.id);
  });

  test("decimal type", { skip: s.excluded("decimal_type") }, async () => {
    const { repo } = s;
    const value = "1.0";
    await repo.insertOrThrow(Post.new({ cost: value }));
    const costs = async (q: PostQuery) =>
      (await repo.all(q)).map((p) => p.cost);

    let [cost] = await costs(from(Post).where("cost", "=", value));
    decimalEqual(cost, value);
    [cost] = await costs(
      from(Post).where("cost", "=", 1.0 as unknown as string),
    );
    decimalEqual(cost, value);
    [cost] = await costs(from(Post).where("cost", "=", 1 as unknown as string));
    decimalEqual(cost, value);
    [cost] = await costs(from(Post).where("cost", "=", sql<string>`1.0`));
    decimalEqual(cost, value);
    [cost] = await costs(from(Post).where("cost", "=", sql<string>`1`));
    decimalEqual(cost, value);
    [cost] = await costs(
      from(Post).select((eb) => eb("cost", "*", sql<string>`2`).as("cost")),
    );
    decimalEqual(cost, "2.0");
    [cost] = await costs(
      from(Post).select((eb) => eb("cost", "-", eb.ref("cost")).as("cost")),
    );
    decimalEqual(cost, "0.0");
  });

  test("decimal typed aggregations", {
    skip: s.excluded("decimal_type", "decimal_precision"),
  }, async () => {
    const { repo } = s;
    const value = "1.0";
    await repo.insertOrThrow(Post.new({ cost: value }));

    const [integerType, floatType] = isPg
      ? ["bigint", "float"]
      : ["INTEGER", "REAL"];
    assert.deepEqual(
      (
        await repo.all(
          from("posts").select((eb) =>
            eb.cast(eb.fn.sum("cost"), sql.raw(integerType)).as("n"),
          ),
        )
      ).map((r) => r.n),
      // pg gives the bigint as a string, where Ecto gives an integer.
      [isPg ? "1" : 1],
    );
    assert.deepEqual(
      (
        await repo.all(
          from("posts").select((eb) =>
            eb.cast(eb.fn.sum("cost"), sql.raw(floatType)).as("n"),
          ),
        )
      ).map((r) => r.n),
      [1.0],
    );
    decimalEqual(await repo.aggregate(Post, "sum", "cost"), value);
  });

  test("on coalesce with mixed types", {
    skip: s.excluded("decimal_type"),
  }, async () => {
    const { repo } = s;
    const value = "1.0";
    await repo.insertOrThrow(Post.new({ cost: value }));
    const [post] = await repo.all(
      from(Post).select((eb) => eb.fn.coalesce("cost", sql.lit(0)).as("cost")),
    );
    decimalEqual(post?.cost, value);
  });

  test("unions with literals", {
    skip: s.excluded("union_with_literals"),
  }, async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({}));
    await repo.insertOrThrow(Post.new({}));

    const literals = (a: number | string, b: number | string) =>
      repo.all(
        from("posts")
          .select(sql.lit(a).as("n"))
          .unionAll(from("posts").select(sql.lit(b).as("n"))),
      );

    assert.deepEqual(await literals(1, 2), [
      { n: 1 },
      { n: 1 },
      { n: 2 },
      { n: 2 },
    ]);
    assert.deepEqual(await literals(1.0, 2.0), [
      { n: 1.0 },
      { n: 1.0 },
      { n: 2.0 },
      { n: 2.0 },
    ]);
    assert.deepEqual(await literals("foo", "bar"), [
      { n: "foo" },
      { n: "foo" },
      { n: "bar" },
      { n: "bar" },
    ]);
  });

  test("schemaless types", async () => {
    const { repo } = s;
    await repo.insertOrThrow(Post.new({ visits: 123 }));
    assert.deepEqual(
      (await repo.all(from("posts").select("visits"))).map((r) => r.visits),
      [123],
    );
  });

  test("schemaless calendar types", async () => {
    const { repo } = s;
    const datetime = new Date("2014-01-16T20:26:51Z");
    assert.equal(
      (
        await repo.exec(
          kysely.insertInto("posts").values({ inserted_at: datetime } as never),
        )
      ).count,
      1,
    );
    assert.equal(
      (
        await repo.exec(
          kysely.updateTable("posts").set({ inserted_at: datetime } as never),
        )
      ).count,
      1,
    );
    assert.equal(
      (
        await repo.all(
          from("posts")
            .where("inserted_at", ">=", datetime as never)
            .select("inserted_at"),
        )
      ).length,
      1,
    );
    assert.equal(
      (
        await repo.all(
          from("posts")
            .where("inserted_at", "in", [datetime as never])
            .select("inserted_at"),
        )
      ).length,
      1,
    );
    assert.equal(
      (
        await repo.all(
          from("posts")
            .where("inserted_at", "in", [datetime] as never[])
            .select("inserted_at"),
        )
      ).length,
      1,
    );
  });
});
