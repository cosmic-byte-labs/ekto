/**
 * Preloading associations (Ecto.Repo.Preloader) and association queries
 * (`Ecto.assoc/2`). Used by the Repo, which gives the database access.
 *
 * Each association is loaded with one query over all the records, filtered
 * by their keys, and the related records are matched to their owners in
 * memory; nested preloads then run over all the related records at once.
 */

import { inspect } from "node:util";
import {
  type Kysely,
  type SelectQueryBuilder,
  type SelectQueryNode,
  sql,
} from "kysely";
import {
  association,
  CustomLoader,
  checkThrough,
  directAssociation,
  JoinPreload,
  type Reflection,
} from "./association.ts";
import { schemaQuery } from "./query.ts";
import { type AnySchema, getMeta, putMeta, tableSchema } from "./schema.ts";

/** What the preloader needs from the Repo. */
export interface PreloadContext {
  // biome-ignore lint/suspicious/noExplicitAny: queries over any tables
  readonly db: Kysely<any>;
  /**
   * Whether the queries of sibling associations may run concurrently: not
   * in a transaction, whose single connection runs one query at a time.
   */
  readonly parallel: boolean;
  /**
   * Whether a list of keys is one array parameter, compared with
   * `= ANY($1)` (`Adapter.arrayParameters`).
   */
  readonly arrayParameters: boolean;
  /** The most parameters a statement takes (`Adapter.maxParameters`). */
  readonly maxParameters: number | undefined;
  /** Runs a read query and returns the raw rows. */
  rows(query: AnyQuery, source: string): Promise<readonly Row[]>;
  /**
   * Loads a row as a record, checking that no column is missing, and sets
   * the virtual fields the row has a column for.
   */
  loadRow(schema: AnySchema, row: Row): object;
  /** Loads a raw column value with the type of a schema's field. */
  loadField(schema: AnySchema, field: string, raw: unknown): unknown;
  /** Casts and dumps a value compared with a schema's field in a query. */
  param(schema: AnySchema, field: string, value: unknown): unknown;
}

export interface PreloadOptions {
  /** Reload associations that are already loaded (Ecto's `:force`). */
  readonly force?: boolean;
  /**
   * Whether the queries of sibling associations run concurrently, each on
   * its own connection of the pool (Ecto's `:in_parallel`). Defaults to
   * true. In a transaction they run one after another whatever is given,
   * as a transaction has one connection. Pass false to keep a preload of
   * many associations from taking several connections at once.
   */
  readonly inParallel?: boolean;
}

/** The options of a preload, resolved. */
interface Mode {
  readonly force: boolean;
  readonly parallel: boolean;
}

type Row = Readonly<Record<string, unknown>>;
type Rec = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: any query
type AnyQuery = SelectQueryBuilder<any, any, any>;
type Refine = (query: AnyQuery) => AnyQuery;

/** The join of a join preload: an alias of the query, or one the Repo adds. */
export type JoinSpec =
  | { readonly kind: "joined"; readonly alias: string }
  | { readonly kind: "auto" };

/** The loader of a `customPreload`. */
type Loader = (ids: readonly unknown[]) => unknown;

/** How an association is preloaded, and what is preloaded into it. */
interface Entry {
  /** The refinement of its query. */
  query?: Refine | undefined;
  /** Its join, when it is preloaded from a join of the query. */
  join?: JoinSpec | undefined;
  /** Its loader, when it is preloaded with `customPreload`. */
  loader?: Loader | undefined;
  nested: Preloads;
}

/** A normalized preload: how each association is preloaded. */
export type Preloads = Map<string, Entry>;

/**
 * Where a spec is, for its join preloads: at the root of a query's
 * preloads or under a join preload (`query`), under a preload with a query
 * of its own (`nested`), or given to `Repo.preload` (`records`).
 */
type Place = "query" | "nested" | "records";

/** The column under which a many-to-many query selects the owner key. */
const OWNER_KEY = "__ekto_owner_key";

/** `Repo.preload`: preloads into a record, a list of records or null. */
export async function preload(
  context: PreloadContext,
  input: unknown,
  spec: unknown,
  options: PreloadOptions = {},
): Promise<unknown> {
  if (input === null || input === undefined) return input;
  const preloads = normalize(spec, spec, new Map(), "records");
  const mode: Mode = {
    force: options.force ?? false,
    parallel: options.inParallel ?? true,
  };
  if (Array.isArray(input)) {
    return preloadEach(context, input, preloads, mode);
  }
  if (typeof input !== "object") {
    throw new TypeError(
      `Repo.preload expects a record, a list of records or null, got: ${inspect(input)}`,
    );
  }
  const [record] = await preloadEach(context, [input], preloads, mode);
  return record;
}

/**
 * Checks the shape of a preload spec, as `from(Schema, { preload })` does
 * when the query is built. Its association names are checked when it runs,
 * as associations may refer to schemas not defined yet.
 */
export function checkPreloadSpec(spec: unknown): void {
  normalize(spec, spec, new Map(), "query");
}

/**
 * The preloads of a query, normalized: join preloads are allowed at their
 * root and under other join preloads.
 */
export function queryPreloads(spec: unknown): Preloads {
  return normalize(spec, spec, new Map(), "query");
}

/**
 * Preloads the normalized preloads of a query into its records. The
 * associations a join of the query has loaded are kept, and their nested
 * preloads run.
 */
export function preloadInto(
  context: PreloadContext,
  records: readonly object[],
  preloads: Preloads,
): Promise<unknown[]> {
  return preloadEach(context, records, preloads, {
    force: false,
    parallel: true,
  });
}

/** Normalizes a preload spec, merging repeated associations (Ecto's `normalize`). */
function normalize(
  spec: unknown,
  original: unknown,
  into: Preloads,
  place: Place,
): Preloads {
  // What is under a preload with a query of its own cannot join.
  const under = place === "records" ? place : "nested";
  if (typeof spec === "string") {
    merge(into, spec, { nested: new Map() });
  } else if (Array.isArray(spec)) {
    for (const item of spec) normalize(item, original, into, place);
  } else if (isPlainObject(spec)) {
    for (const [name, value] of Object.entries(spec)) {
      // An undefined value leaves the association out (a conditional spec).
      if (value === undefined) continue;
      if (value === true) {
        merge(into, name, { nested: new Map() });
      } else if (typeof value === "function") {
        merge(into, name, { query: value as Refine, nested: new Map() });
      } else if (value instanceof CustomLoader) {
        const nested =
          value.nested === undefined
            ? new Map()
            : normalize(value.nested, original, new Map(), under);
        merge(into, name, { loader: value.loader, nested });
      } else if (value instanceof JoinPreload) {
        if (place !== "query") joinMisplaced(name, original, place);
        const nested =
          value.nested === undefined
            ? new Map()
            : normalize(value.nested, original, new Map(), place);
        const join: JoinSpec =
          value.kind === "joined"
            ? { kind: "joined", alias: value.alias as string }
            : { kind: "auto" };
        merge(into, name, { join, nested });
      } else if (Array.isArray(value) && typeof value[0] === "function") {
        if (value.length !== 2) invalid(value, original);
        merge(into, name, {
          query: value[0],
          nested: normalize(value[1], original, new Map(), under),
        });
      } else {
        merge(into, name, {
          nested: normalize(value, original, new Map(), under),
        });
      }
    }
  } else {
    invalid(spec, original);
  }
  return into;
}

function joinMisplaced(name: string, original: unknown, place: Place): never {
  throw new TypeError(
    place === "records"
      ? `cannot preload ${name} with a join in ${inspect(original)}: Repo.preload loads into ` +
          "records and has no query to join; joined() and autoJoin() go in the preloads of a query"
      : `cannot preload ${name} with a join in ${inspect(original)}: a join preload goes at the ` +
          "root of a query's preloads or under another join preload, not under a preload " +
          "that runs a query of its own",
  );
}

function invalid(spec: unknown, original: unknown): never {
  throw new TypeError(
    `invalid preload ${inspect(spec)} in ${inspect(original)}; preload expects ` +
      "an association name, an object or an array of them",
  );
}

function merge(into: Preloads, name: string, entry: Entry): void {
  const existing = into.get(name);
  if (existing === undefined) {
    into.set(name, entry);
    return;
  }
  const { query, join, loader, nested } = entry;
  if (existing.query !== undefined && query !== undefined) {
    throw new TypeError(
      `cannot preload ${name} as it has been supplied more than once with different queries`,
    );
  }
  if (existing.loader !== undefined && loader !== undefined) {
    throw new TypeError(
      `cannot preload ${name} as it has been supplied more than once with different loaders`,
    );
  }
  if (
    existing.join !== undefined &&
    join !== undefined &&
    (existing.join.kind !== join.kind ||
      (existing.join.kind === "joined" &&
        join.kind === "joined" &&
        existing.join.alias !== join.alias))
  ) {
    throw new TypeError(
      `cannot preload ${name} as it has been supplied more than once with different joins`,
    );
  }
  existing.query ??= query;
  existing.join ??= join;
  existing.loader ??= loader;
  if (existing.query !== undefined && existing.join !== undefined) {
    throw new TypeError(
      `cannot preload ${name} both with a join and with a query of its own`,
    );
  }
  if (
    existing.loader !== undefined &&
    (existing.query !== undefined || existing.join !== undefined)
  ) {
    throw new TypeError(
      `cannot preload ${name} both with a loader of its own (customPreload) and with a ${
        existing.join !== undefined ? "join" : "query"
      }`,
    );
  }
  for (const [child, value] of nested) merge(existing.nested, child, value);
}

/**
 * Preloads into a list of records of one schema, which may contain nulls
 * (Ecto's `preload_each`). Returns copies; the given records are unchanged.
 */
async function preloadEach(
  context: PreloadContext,
  records: readonly unknown[],
  preloads: Preloads,
  mode: Mode,
): Promise<unknown[]> {
  const sample = records.find(
    (record) => record !== null && record !== undefined,
  );
  if (preloads.size === 0 || sample === undefined) return [...records];
  const schema = schemaOf(sample);
  const owners = records.filter(
    (record): record is Rec => record !== null && record !== undefined,
  );
  for (const record of owners) {
    const other = getMeta(record)?.schema;
    if (other !== schema) {
      throw new TypeError(
        "expected a homogeneous list containing records of the same schema, " +
          `got: ${schema.source} and ${other === undefined ? inspect(record) : other.source}`,
      );
    }
  }

  const { direct, throughs } = expandThroughs(schema, preloads);

  // As Ecto's `maybe_pmap`, the associations load concurrently (each with
  // its nested preloads) unless in a transaction or told not to.
  const load = async ([name, entry]: [string, Entry]) =>
    [
      name,
      await preloadAssociation(
        context,
        association(schema, name),
        owners,
        entry,
        mode,
      ),
    ] as const;
  const entries = [...direct];
  const results: (readonly [string, (owner: Rec) => unknown])[] = [];
  if (context.parallel && mode.parallel && entries.length > 1) {
    results.push(...(await Promise.all(entries.map(load))));
  } else {
    for (const entry of entries) results.push(await load(entry));
  }
  const loaded = new Map(results);

  return records.map((record) => {
    if (record === null || record === undefined) return record;
    const copy = putMeta(record as Rec, {});
    for (const [name, valueFor] of loaded) copy[name] = valueFor(record as Rec);
    for (const { name, through, cardinality } of throughs) {
      const reached = follow(schema, [copy], through as readonly string[]);
      // As in Ecto, a hasOne through is the first record reached.
      copy[name] = cardinality === "many" ? reached : (reached[0] ?? null);
    }
    return copy;
  });
}

/**
 * Replaces the `through` associations of a schema in its preloads by the
 * associations they go through (Ecto's `expand`): `comments` through
 * `posts`, `comments` becomes `posts` with `comments` nested, and what is
 * nested in the through association is nested at the end. `throughs` are
 * the through associations to set from what those load.
 */
function expandThroughs(
  schema: AnySchema,
  preloads: Preloads,
): { direct: Preloads; throughs: readonly Reflection[] } {
  const isThrough = (name: string) =>
    association(schema, name).through !== undefined;
  if (![...preloads.keys()].some(isThrough)) {
    return { direct: preloads, throughs: [] };
  }
  // Merging changes the entries, which are those of the caller.
  const direct = copyOf(preloads);
  const throughs: Reflection[] = [];
  for (;;) {
    const name = [...direct.keys()].find(isThrough);
    if (name === undefined) break;
    const entry = direct.get(name) as Entry;
    direct.delete(name);
    const reflection = association(schema, name);
    const how =
      entry.loader !== undefined
        ? "a loader"
        : entry.join !== undefined
          ? "a join"
          : undefined;
    if (how !== undefined) {
      directAssociation(schema, name, `preload with ${how} of its own`);
    }
    checkThrough(reflection);
    if (!throughs.includes(reflection)) throughs.push(reflection);
    const [first, ...rest] = reflection.through as readonly string[];
    // As Ecto, a query refines the last association on the way.
    const last = rest.pop() as string;
    let nested: Preloads = new Map([
      [last, { query: entry.query, nested: entry.nested }],
    ]);
    for (const hop of rest.reverse()) nested = new Map([[hop, { nested }]]);
    merge(direct, first as string, { nested });
  }
  // A through association that goes through another is set after it.
  return { direct, throughs: throughs.reverse() };
}

function copyOf(preloads: Preloads): Preloads {
  return new Map(
    [...preloads].map(([name, entry]) => [
      name,
      { ...entry, nested: copyOf(entry.nested) },
    ]),
  );
}

/**
 * The records the associations `path` lead to from the given records of
 * `schema`, which have them loaded: each once, by primary key, in the order
 * they are reached (Ecto's `recur_through`).
 */
function follow(
  schema: AnySchema,
  records: readonly Rec[],
  path: readonly string[],
): Rec[] {
  let from = schema;
  let reached = [...records];
  for (const name of path) {
    const reflection = association(from, name);
    if (reflection.through !== undefined) {
      reached = follow(from, reached, reflection.through);
    } else {
      const { primaryKey } = reflection.related;
      const seen = new Set<unknown>();
      const next: Rec[] = [];
      for (const record of reached) {
        const value = record[name];
        const children: unknown[] = Array.isArray(value)
          ? value
          : value === null || value === undefined
            ? []
            : [value];
        for (const child of children as Rec[]) {
          const key =
            primaryKey.length === 1
              ? keyOf(child[primaryKey[0] as string])
              : primaryKey
                  .map((field) => String(keyOf(child[field])))
                  .join("\0");
          if (seen.has(key)) continue;
          seen.add(key);
          next.push(child);
        }
      }
      reached = next;
    }
    from = reflection.related;
  }
  return reached;
}

/**
 * Loads one association for the owners and returns a function giving each
 * owner's value (Ecto's `fetch_ids`, `fetch_query`, `assoc_map` and
 * `load_assoc`).
 */
async function preloadAssociation(
  context: PreloadContext,
  reflection: Reflection,
  owners: readonly Rec[],
  { query, loader, nested }: Entry,
  mode: Mode,
): Promise<(owner: Rec) => unknown> {
  const { name, cardinality, ownerKey } = reflection;
  const many = cardinality === "many";

  // Already loaded associations are kept (unless forced), but still get the
  // nested preloads.
  const isLoaded = (owner: Rec) => !mode.force && Object.hasOwn(owner, name);
  const ids: unknown[] = [];
  const seen = new Set<unknown>();
  const children: unknown[] = [];
  for (const owner of owners) {
    if (isLoaded(owner)) {
      const value = owner[name];
      if (many && Array.isArray(value)) children.push(...value);
      else if (!many && value !== null && value !== undefined)
        children.push(value);
      continue;
    }
    const id = owner[ownerKey];
    if (id === null || id === undefined) continue;
    const key = keyOf(ownerParam(context, reflection, id));
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }

  const fetched =
    ids.length === 0
      ? []
      : loader === undefined
        ? await fetch(context, reflection, ids, query)
        : await fetchCustom(context, reflection, ids, loader);
  children.push(...fetched.map(([, child]) => child));

  // Nested preloads run once over all related records, loaded and fetched.
  const preloaded = new Map<unknown, unknown>();
  if (nested.size > 0 && children.length > 0) {
    const results = await preloadEach(context, children, nested, mode);
    for (const [i, child] of children.entries()) {
      preloaded.set(child, results[i]);
    }
  }
  const final = (child: unknown) =>
    preloaded.has(child) ? preloaded.get(child) : child;

  const byKey = new Map<unknown, unknown>();
  for (const [key, child] of fetched) {
    if (many) {
      const list = byKey.get(key) as unknown[] | undefined;
      if (list === undefined) byKey.set(key, [final(child)]);
      else list.push(final(child));
    } else {
      // As in Ecto, the last record wins when several match.
      byKey.set(key, final(child));
    }
  }

  return (owner) => {
    if (isLoaded(owner)) {
      const value = owner[name];
      if (many && Array.isArray(value)) return value.map(final);
      return value === null || value === undefined ? value : final(value);
    }
    const id = owner[ownerKey];
    const found =
      id === null || id === undefined
        ? undefined
        : byKey.get(keyOf(ownerParam(context, reflection, id)));
    return found ?? (many ? [] : null);
  };
}

/**
 * Fetches the related records of the given owner keys, each with the key
 * of the owner it belongs to.
 */
async function fetch(
  context: PreloadContext,
  reflection: Reflection,
  ids: readonly unknown[],
  refine: Refine | undefined,
): Promise<[key: unknown, record: object][]> {
  const { related, relatedKey } = reflection;
  const base = baseQuery(context, related);
  const refined = refine === undefined ? base : refine(base);
  if (!isSelectQuery(refined)) {
    throw new TypeError(
      `the preload query for ${reflection.name} must return a Kysely select query, got: ${inspect(refined)}`,
    );
  }
  const ordered = preloadOrder(reflection, refined);
  const rows: Row[] = [];
  for (const batch of batches(context, reflection, ordered, ids)) {
    const query = filter(context, reflection, ordered, batch, true);
    rows.push(...(await context.rows(query, related.source)));
  }
  return rows.map((row) => {
    const record = context.loadRow(related, row) as Rec;
    const join = reflection.join;
    const key =
      join === undefined
        ? relatedParam(context, reflection, record[relatedKey])
        : ownerParam(
            context,
            reflection,
            context.loadField(
              reflection.owner,
              reflection.ownerKey,
              row[OWNER_KEY],
            ),
          );
    return [keyOf(key), record];
  });
}

/**
 * The related records the loader of a `customPreload` returns for the
 * given owner keys, each with the key of the owner it belongs to: its
 * related key, or for a many-to-many association the key it is paired
 * with.
 */
async function fetchCustom(
  context: PreloadContext,
  reflection: Reflection,
  ids: readonly unknown[],
  loader: Loader,
): Promise<[key: unknown, record: object][]> {
  const { name, relatedKey, related } = reflection;
  const result: unknown = await loader(ids);
  const pairs = reflection.join !== undefined;
  const expected = pairs
    ? "an array of [ownerKey, record] pairs, as the association is many-to-many"
    : `an array of ${related.source} records`;
  if (!Array.isArray(result)) {
    throw new TypeError(
      `the customPreload loader of ${name} must return ${expected}, got: ${inspect(result)}`,
    );
  }
  return result.map((item: unknown) => {
    const record: unknown = pairs
      ? Array.isArray(item) && item.length === 2
        ? item[1]
        : undefined
      : item;
    if (typeof record !== "object" || record === null) {
      throw new TypeError(
        `the customPreload loader of ${name} must return ${expected}, got an item: ${inspect(item)}`,
      );
    }
    const key = pairs ? (item as unknown[])[0] : (record as Rec)[relatedKey];
    if (key === undefined || key === null) {
      throw new TypeError(
        pairs
          ? `the customPreload loader of ${name} returned a pair without an owner key: ${inspect(item)}`
          : `the customPreload loader of ${name} returned a record without ${relatedKey}, ` +
              `the key its owner is found by: ${inspect(record)}`,
      );
    }
    return [keyOf(ownerParam(context, reflection, key)), record];
  });
}

/**
 * Orders a preload query by the association's `preloadOrder`, unless the
 * query has an order of its own (Ecto's `add_preload_order`).
 */
function preloadOrder(reflection: Reflection, query: AnyQuery): AnyQuery {
  const { related, preloadOrder: order } = reflection;
  const node = query.toOperationNode() as SelectQueryNode;
  if (order.length === 0 || (node.orderBy?.items.length ?? 0) > 0) {
    return query;
  }
  return order.reduce<AnyQuery>(
    (q, [field, direction]) =>
      q.orderBy(`${related.source}.${field}`, direction),
    query,
  );
}

/**
 * The owner keys in batches that fit in a statement of the database, when
 * it limits the parameters of one (`Adapter.maxParameters`) and each key is
 * a parameter. The parameters of the refined query and of the association's
 * `where` count too.
 */
function batches(
  context: PreloadContext,
  reflection: Reflection,
  refined: AnyQuery,
  ids: readonly unknown[],
): readonly (readonly unknown[])[] {
  const max = context.maxParameters;
  if (max === undefined || context.arrayParameters) return [ids];
  const taken =
    refined.compile().parameters.length +
    reflection.where.reduce(
      (count, condition) =>
        count +
        (condition.op === "in"
          ? condition.value.length
          : condition.op === "="
            ? 1
            : 0),
      0,
    );
  const size = Math.max(1, max - taken);
  if (ids.length <= size) return [ids];
  const result: unknown[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    result.push(ids.slice(i, i + size));
  }
  return result;
}

/**
 * The query a refinement receives: the persisted columns of the related
 * schema, qualified with its table, as `from(Related)` selects them. It is
 * a query of the Repo's database, not a `from(Related)` query: it may
 * select columns that are not fields, as the owner key of a many-to-many
 * preload is.
 */
function baseQuery(context: PreloadContext, related: AnySchema): AnyQuery {
  const table = related.source;
  return context.db
    .selectFrom(table)
    .select(related.persistedFields.map((field) => `${table}.${field}`));
}

/**
 * Filters a query of the related schema to the given owner keys (Ecto's
 * `assoc_query`). For a many-to-many association, it joins the join table,
 * and selects the owner key when `selectOwner` is set. The conditions of
 * the association's `where` are added.
 */
function filter(
  context: PreloadContext,
  reflection: Reflection,
  query: AnyQuery,
  ids: readonly unknown[],
  selectOwner: boolean,
): AnyQuery {
  const { related, relatedKey, join } = reflection;
  if (join !== undefined) {
    const values = ids.map((id) => ownerParam(context, reflection, id));
    const joined = keyIn(
      context,
      query.innerJoin(
        join.source,
        `${join.source}.${join.relatedKey}`,
        `${related.source}.${relatedKey}`,
      ),
      `${join.source}.${join.ownerKey}`,
      values,
    );
    const filtered = conditions(context, reflection, joined, related.source);
    return selectOwner
      ? filtered.select(`${join.source}.${join.ownerKey} as ${OWNER_KEY}`)
      : filtered;
  }
  const values = ids.map((id) => relatedParam(context, reflection, id));
  return conditions(
    context,
    reflection,
    keyIn(context, query, `${related.source}.${relatedKey}`, values),
    related.source,
  );
}

/**
 * Adds the conditions of the association's `where` to a query of the
 * related schema, whose table is `table` in the query. Their values are
 * cast and dumped as those of the fields they are compared with.
 */
function conditions(
  context: PreloadContext,
  reflection: Reflection,
  query: AnyQuery,
  table: string,
): AnyQuery {
  const { related } = reflection;
  let result = query;
  for (const { field, op, value } of reflection.where) {
    const column = `${table}.${field}`;
    if (op === "=") {
      result = result.where(
        column,
        "=",
        sql.val(context.param(related, field, value)),
      );
    } else if (op === "in") {
      result = keyIn(
        context,
        result,
        column,
        value.map((item) => context.param(related, field, item)),
      );
    } else {
      result = result.where(column, op, null);
    }
  }
  return result;
}

/**
 * Filters a query to the rows whose column is one of the keys: `=` for one
 * key, `= ANY($1)` with the keys as one array parameter where the driver
 * takes one (as Ecto on PostgreSQL), and an `IN` list otherwise. The array
 * has no cast: the database gives it the type of the column. The values
 * are dumped already, so they go in as `sql.val`, which the Repo does not
 * dump again.
 */
function keyIn(
  context: PreloadContext,
  query: AnyQuery,
  column: string,
  values: readonly unknown[],
): AnyQuery {
  if (values.length === 1) return query.where(column, "=", sql.val(values[0]));
  if (context.arrayParameters) {
    return query.where(
      sql<boolean>`${sql.ref(column)} = any(${sql.val(values)})`,
    );
  }
  return query.where(
    column,
    "in",
    values.map((value) => sql.val(value)),
  );
}

/** An owner key as a query parameter, of the related key's type. */
function relatedParam(
  context: PreloadContext,
  reflection: Reflection,
  value: unknown,
): unknown {
  return context.param(reflection.related, reflection.relatedKey, value);
}

/** An owner key as a query parameter: for a join table, of the owner key's type. */
function ownerParam(
  context: PreloadContext,
  reflection: Reflection,
  value: unknown,
): unknown {
  return reflection.join === undefined
    ? relatedParam(context, reflection, value)
    : context.param(reflection.owner, reflection.ownerKey, value);
}

/** A Map key for a dumped value, so equal keys that are objects match. */
export function keyOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Date) return `date:${value.toISOString()}`;
  if (value instanceof Uint8Array) {
    return `bytes:${Buffer.from(value).toString("hex")}`;
  }
  return `json:${JSON.stringify(value)}`;
}

/**
 * `Repo.assoc`: a query of the records associated with the given records
 * (Ecto's `Ecto.assoc/2`), a `from(Related)` query, so that a Repo loads its
 * rows as records. Records whose key is null match nothing.
 */
export function assocQuery(
  context: PreloadContext,
  input: unknown,
  nameOrPath: string | readonly string[],
): AnyQuery {
  const name =
    typeof nameOrPath === "string" ? nameOrPath : nameOrPath.join(", ");
  if (input === null || input === undefined) {
    throw new TypeError(`cannot retrieve association ${name} for ${input}`);
  }
  const records = Array.isArray(input) ? input : [input];
  if (records.length === 0) {
    throw new TypeError(`cannot retrieve association ${name} for empty list`);
  }
  const schema = schemaOf(records[0]);
  // A through association, or a list of associations, is a chain of hops.
  const [reflection, ...hops] = path(
    schema,
    typeof nameOrPath === "string" ? [nameOrPath] : nameOrPath,
  ) as [Reflection, ...Reflection[]];
  const ids: unknown[] = [];
  const seen = new Set<unknown>();
  for (const record of records) {
    const other =
      typeof record === "object" && record !== null
        ? getMeta(record)?.schema
        : undefined;
    if (other !== schema) {
      throw new TypeError(
        "expected a homogeneous list containing records of the same schema, " +
          `got: ${schema.source} and ${other === undefined ? inspect(record) : other.source}`,
      );
    }
    const id = (record as Rec)[reflection.ownerKey];
    if (id === null || id === undefined) continue;
    const key = keyOf(ownerParam(context, reflection, id));
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  const base = schemaQuery(reflection.related);
  let query =
    ids.length === 0
      ? // `IN ()` is not valid SQL; no key matches nothing.
        base.where((eb) => eb.lit(false))
      : filter(context, reflection, base, ids, false);
  for (const hop of hops) {
    const { owner, related, relatedKey, join } = hop;
    let keys = query.clearSelect().select(`${owner.source}.${hop.ownerKey}`);
    if (join !== undefined) {
      keys = context.db
        .selectFrom(join.source)
        .select(`${join.source}.${join.relatedKey}`)
        .where(`${join.source}.${join.ownerKey}`, "in", keys);
    }
    query = conditions(
      context,
      hop,
      schemaQuery(related).where(`${related.source}.${relatedKey}`, "in", keys),
      related.source,
    );
  }
  return query;
}

/** The direct associations a list of associations goes through, nested through ones expanded. */
function path(schema: AnySchema, names: readonly string[]): Reflection[] {
  if (names.length === 0)
    throw new TypeError("Repo.assoc needs at least one association");
  const hops: Reflection[] = [];
  let current = schema;
  for (const name of names) {
    const reflection = association(current, name);
    if (reflection.through === undefined) hops.push(reflection);
    else {
      checkThrough(reflection);
      hops.push(...path(current, reflection.through));
    }
    current = reflection.related;
  }
  return hops;
}

function schemaOf(record: unknown): AnySchema {
  const schema =
    typeof record === "object" && record !== null
      ? getMeta(record)?.schema
      : undefined;
  if (schema === undefined) {
    throw new TypeError(
      `associations need records created by a schema, got: ${inspect(record)}`,
    );
  }
  return tableSchema(schema, "preload associations of");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSelectQuery(value: unknown): value is AnyQuery {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { toOperationNode?: unknown }).toOperationNode ===
      "function" &&
    (value as AnyQuery).toOperationNode().kind === "SelectQueryNode"
  );
}
