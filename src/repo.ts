/**
 * The Repo: the only part of ekto that touches the database. Modelled on
 * `Ecto.Repo` (and `Ecto.Repo.Schema` for writes).
 *
 * ```ts
 * const repo = createRepo({ adapter: postgres(), url: process.env.DATABASE_URL });
 * const result = await repo.insert(changeset);
 * if (result.ok) console.log(result.value.id);
 * else console.log(result.changeset.traverseErrors());
 * ```
 *
 * Writes return `{ ok: true, value }` or `{ ok: false, changeset }` like
 * Ecto's `{:ok, struct}` / `{:error, changeset}`; each has an `…OrThrow`
 * variant (Ecto's `insert!`). Unexpected failures (a stale entry, a value
 * that cannot be dumped, a database error) are thrown.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";
import {
  type Compilable,
  CompiledQuery,
  type DeleteQueryBuilder,
  type DeleteResult,
  type InsertResult,
  isCompilable,
  isCompiledQuery,
  Kysely,
  type KyselyPlugin,
  sql as ksql,
  type MergeResult,
  type RawBuilder,
  type SelectQueryBuilder,
  SelectQueryNode,
  type UpdateQueryBuilder,
  type UpdateResult,
} from "kysely";
import {
  type Adapter,
  type ConnectionOptions,
  type ConstraintViolation,
  checkTransactionMode,
  type ExecuteResult,
  Executor,
  type QueryEvent,
  type TransactionMode,
} from "./adapter.ts";
import type { DumpParam } from "./assoc-join.ts";
import type {
  AssociationName,
  MergeFields,
  PreloadedFields,
  PreloadSpec,
  RelatedSchema,
} from "./association.ts";
import {
  type Action,
  type AnyChangeset,
  Changeset,
  type ChangesetError,
  type Constraint,
  change,
  InvalidChangesetError,
  isChangeset,
} from "./changeset.ts";
import {
  ChangeError,
  ConstraintError,
  MultiplePrimaryKeyError,
  MultipleResultsError,
  NoPrimaryKeyFieldError,
  NoPrimaryKeyValueError,
  NoResultsError,
  SchemaMismatchError,
  StaleEntryError,
} from "./errors.ts";
import { emptyInListsPlugin } from "./in-lists.ts";
import { hydrate, type JoinedAssociation, planJoins } from "./join-preload.ts";
import type { DriverTypes, KyselyTable } from "./kysely.ts";
import { Multi, type MultiResult, type Operation } from "./multi.ts";
import { pooledDialect } from "./pool.ts";
import {
  assocQuery,
  type PreloadContext,
  type PreloadOptions,
  type Preloads,
  preload,
  preloadInto,
  queryPreloads,
} from "./preloader.ts";
import {
  type AssocQuery,
  bindQuery,
  builderOf,
  type CheckSelection,
  isUnboundQuery,
  type SchemaRecord,
  type SchemaRow,
  schemaOfQuery,
  type UnboundQuery,
  type Unmarked,
} from "./query.ts";
import {
  type AnyField,
  type AnySchema,
  type FieldName,
  getMeta,
  type Infer,
  type Inserted,
  isSchema,
  type Loader,
  load,
  putMeta,
  type RecordState,
  type SchemaOf,
  type ValueOfField,
} from "./schema.ts";
import { schemaParamsPlugin } from "./schema-params.ts";
import { type CompiledSql, isCompiledSql, Sql, sql } from "./sql.ts";
import {
  CastError,
  castValue,
  dumpValue,
  formatType,
  loadValue,
  type Type,
} from "./type.ts";

/**
 * The result of a write: the written record, or the changeset with errors.
 * An insert's record is `Inserted<D>`: its generated fields are set.
 */
export type WriteResult<D extends object, V = D> =
  | { readonly ok: true; readonly value: V }
  | { readonly ok: false; readonly changeset: Changeset<D> };

interface ReturningOptions<D> {
  /**
   * Fields to read back from the database after the write: `true` for all
   * of them (Ecto's `:returning`). Fields with `readAfterWrites` are
   * always read back.
   */
  readonly returning?: boolean | readonly (keyof D & string)[];
}

interface SavepointOptions {
  /**
   * Run the write in a savepoint when it is inside a transaction, so that
   * a failed write leaves the transaction usable on PostgreSQL (Ecto's
   * `mode: :savepoint`). SQLite needs none.
   */
  readonly savepoint?: boolean;
}

interface StaleOptions<D> {
  /** Treat a write that matched no row as successful (Ecto's `:allow_stale`). */
  readonly allowStale?: boolean;
  /**
   * Return an error on this field instead of throwing `StaleEntryError`
   * (Ecto's `:stale_error_field`).
   */
  readonly staleErrorField?: keyof D & string;
  /** The message of that error; defaults to "is stale". */
  readonly staleErrorMessage?: string;
}

/**
 * What to do when an insert violates a unique constraint (Ecto's
 * `:on_conflict`): raise (the default), do nothing, update the existing
 * row with the inserted values of some or all fields, or update it with
 * `set` and `inc` as `updateAll` does. Replacing all fields includes the
 * primary key and fields the insert did not set.
 */
export type OnConflict<D> =
  | "raise"
  | "nothing"
  | "replaceAll"
  | { readonly replace: readonly (keyof D & string)[] }
  | { readonly replaceAllExcept: readonly (keyof D & string)[] }
  | ConflictUpdate<D>;

/** The updates of `onConflict` (Ecto's `on_conflict: [set: …, inc: …]`). */
export interface ConflictUpdate<D> {
  /** Values to set; cast and dumped through the field types. */
  readonly set?: { readonly [K in keyof D]?: D[K] };
  /** Amounts to add to the existing row's numeric fields. */
  readonly inc?: { readonly [K in keyof D]?: number };
}

interface ConflictOptions<D> {
  readonly onConflict?: OnConflict<D>;
  /**
   * The columns of the unique index the conflict is on (Ecto's
   * `:conflict_target`), or a raw SQL fragment such as
   * `"(email) WHERE deleted_at IS NULL"`. Required when `onConflict` replaces
   * fields.
   */
  readonly conflictTarget?:
    | readonly (keyof D & string)[]
    | { readonly unsafeFragment: string };
}

/**
 * With `onConflict: "nothing"`, an insert that conflicted returns the record
 * without reading anything back (so without a generated id), as Ecto does.
 */
export interface InsertOptions<D>
  extends ReturningOptions<D>,
    ConflictOptions<D>,
    SavepointOptions {}

/** The persisted fields of a schema (its Kysely table's columns). */
export type PersistedName<S extends AnySchema> = keyof KyselyTable<
  S,
  DriverTypes
> &
  string;

/** A row for `insertAll`: values of persisted fields; missing ones get their column default. */
export type InsertAllEntry<S extends AnySchema> = {
  readonly [K in PersistedName<S>]?: Infer<S>[K];
};

export interface InsertAllOptions<S extends AnySchema>
  extends ConflictOptions<Infer<S>> {
  /** Fields to read back, `true` for all; they are loaded as records. */
  readonly returning?: boolean | readonly PersistedName<S>[];
}

/** The result of `insertAll`. */
export interface InsertAllResult<S extends AnySchema> {
  /** The rows inserted (or updated, on conflict). */
  readonly count: number;
  /** The records read back with `returning`; empty without it. */
  readonly rows: Infer<S>[];
}

/** The result of `updateAll` and `deleteAll`. */
export interface WriteAllResult<S extends AnySchema> {
  /** The rows updated or deleted. */
  readonly count: number;
  /**
   * The rows of the query's `returning` (Kysely's `returning` or
   * `returningAll`), loaded as records; empty without it.
   */
  readonly rows: Infer<S>[];
}

/** The updates of `updateAll` (Ecto's `update_all` keyword list). */
export interface UpdateAll<S extends AnySchema> {
  /** Values to set; cast and dumped through the field types. */
  readonly set?: { readonly [K in PersistedName<S>]?: Infer<S>[K] };
  /** Amounts to add to numeric fields. */
  readonly inc?: { readonly [K in PersistedName<S>]?: number };
}

type TableOf<DB, S extends AnySchema> = S["source"] & keyof DB & string;

export interface UpdateOptions<D>
  extends ReturningOptions<D>,
    StaleOptions<D>,
    SavepointOptions {
  /**
   * Update even without changes, e.g. to bump `updated_at` (Ecto's `:force`).
   */
  readonly force?: boolean;
}

export interface DeleteOptions<D>
  extends ReturningOptions<D>,
    StaleOptions<D>,
    SavepointOptions {}

/**
 * A query the Repo runs: a `CompiledSql` (`{ sql, params }`), ekto's `sql`
 * tag, or a Kysely query (a builder, its `CompiledQuery`, or Kysely's own
 * `sql` tag).
 */
export type Query<Row = unknown> =
  | CompiledSql<Row>
  | Sql<Row>
  | Compilable<Row>
  | CompiledQuery<Row>
  | RawBuilder<Row>;

/** The aggregates of `Repo.aggregate` (Ecto's). */
export type Aggregate = "count" | "avg" | "sum" | "min" | "max";

const AGGREGATES: ReadonlySet<string> = new Set([
  "count",
  "avg",
  "sum",
  "min",
  "max",
]);

/** The row type of a query; untyped queries give `Record<string, unknown>`. */
export type RowOf<Q> = Unmarked<RowType<MarkedRowOf<Q>>>;
type RowType<R> = unknown extends R ? Record<string, unknown> : R;
/** The row type of a query, with the `SchemaRow` mark of a `from(Schema)` query. */
type MarkedRowOf<Q> =
  Q extends Sql<infer R>
    ? R
    : Q extends RawBuilder<infer R>
      ? R
      : Q extends Compilable<infer R>
        ? R
        : Q extends CompiledQuery<infer R>
          ? R
          : Q extends CompiledSql<infer R>
            ? R
            : unknown;

/**
 * What `Repo.all(query)` gives for each row of a query: a record of the
 * schema for a `from(Schema)` query, else the row (`RowOf`).
 */
export type ResultOf<Q> =
  IsAny<MarkedRowOf<Q>> extends true
    ? RowOf<Q>
    : [MarkedRowOf<Q>] extends [SchemaRow<infer S extends AnySchema, infer P>]
      ? SchemaRecord<S, P>
      : RowOf<Q>;
type IsAny<T> = 0 extends 1 & T ? true : false;

/** A `from(Schema)` query, as `Repo.get` and `Repo.getBy` take it. */
export type SchemaQueryOf = Compilable<SchemaRow<AnySchema, unknown>>;
/** The schema of a `from(Schema)` query. */
export type QuerySchema<Q> =
  Q extends Compilable<SchemaRow<infer S extends AnySchema, unknown>>
    ? S
    : never;

/** A compiled query, with the schema and preloads of a `from(Schema)` query. */
type Compiled = {
  compiled: CompiledQuery;
  schema?: AnySchema;
  preload?: Preloads;
  /** The associations the query preloads from its joins. */
  joined?: readonly JoinedAssociation[];
};

/**
 * Type check for `Repo.all(Schema, query)`: a typed query must select every
 * persisted column of the schema. Untyped queries are checked at runtime.
 */
export type SchemaQuery<S extends AnySchema, Q> =
  RowOf<Q> extends Record<string, unknown>
    ? Record<string, unknown> extends RowOf<Q>
      ? Q
      : MissingColumns<S, Q>
    : MissingColumns<S, Q>;
type MissingColumns<S extends AnySchema, Q> = [
  Exclude<keyof KyselyTable<S, DriverTypes>, keyof RowOf<Q>>,
] extends [never]
  ? Q
  : Q & {
      readonly "query does not select the columns": Exclude<
        keyof KyselyTable<S, DriverTypes>,
        keyof RowOf<Q>
      >;
    };

/** Kysely's results of writes without `returning`, which return no rows. */
type ExecRow<R> = [R] extends [
  InsertResult | UpdateResult | DeleteResult | MergeResult,
]
  ? never
  : R;

/** The result of `Repo.query` and `Repo.exec`. */
export interface QueryResult<R> {
  /** The rows returned; a write returns rows only with `returning`. */
  readonly rows: R[];
  /** The number of rows returned, or of rows a write affected. */
  readonly count: number;
}

/** Options of `Repo.transact`. */
export interface TransactOptions {
  /** SQLite's transaction mode, instead of the Repo's `transactionMode`. */
  readonly mode?: TransactionMode;
}

/**
 * A Repo's configuration (Ecto's Repo config): the adapter, how it
 * connects, and its pool.
 */
export interface RepoConfig extends ConnectionOptions {
  /** The database, e.g. `postgres()` from `ekto/postgres`. */
  readonly adapter: Adapter;
  /**
   * The number of connections the Repo keeps (Ecto's `:pool_size`), by
   * default the adapter's: 10 on PostgreSQL, 1 on SQLite.
   */
  readonly poolSize?: number;
  /**
   * How long a query should wait for a connection at most, in ms (Ecto's
   * `:queue_target`, 50). When every checkout in a `queueInterval` waits
   * longer, requests waiting more than twice this long fail with a
   * `ConnectionError` instead of waiting on.
   */
  readonly queueTarget?: number;
  /** The window `queueTarget` is checked in, in ms (Ecto's `:queue_interval`, 2000). */
  readonly queueInterval?: number;
  /**
   * How often idle connections are pinged, in ms (Ecto's `:idle_interval`,
   * 1000): a connection idle for `idleInterval` to twice that is pinged,
   * and closed if the ping fails.
   */
  readonly idleInterval?: number;
  /** How many connections are pinged per `idleInterval` (`:idle_limit`), all by default. */
  readonly idleLimit?: number;
  /**
   * How long a connection lives, in ms, as `[min, max]` (Ecto's
   * `:max_lifetime`, none): each connection closes after a time between
   * the two, spread so they do not all reconnect at once, e.g.
   * `[480_000, 540_000]` for 8 to 9 minutes. A connection in use closes
   * when it is checked in.
   */
  readonly maxLifetime?: readonly [number, number];
  /**
   * Kysely plugins for `repo.kysely` and the queries of `queries()` this
   * Repo runs, e.g. `ParseJSONResultsPlugin`.
   */
  readonly plugins?: readonly KyselyPlugin[];
  /** Called after every query ekto runs, e.g. for logging. */
  readonly onQuery?: (event: QueryEvent) => void;
}

/** A Repo's configuration with its defaults (Ecto's `Repo.config/0`). */
export type ResolvedRepoConfig = RepoConfig & {
  readonly poolSize: number;
  readonly queueTarget: number;
  readonly queueInterval: number;
  readonly idleInterval: number;
  readonly idleLimit: number;
};

// biome-ignore lint/suspicious/noExplicitAny: a Repo over any database type
export interface Repo<DB = any> {
  readonly adapter: Adapter;
  /** The configuration it was created with, and its defaults (Ecto's `Repo.config/0`). */
  readonly config: ResolvedRepoConfig;
  /**
   * Closes its connections (Ecto's `Repo.stop/1`). Queries waiting for a
   * connection fail, and so do later ones.
   */
  stop(): Promise<void>;
  /**
   * The Kysely instance this Repo runs on (a transaction's, for a Repo given
   * by `transact` or as `changeset.repo`), for queries ekto does not build.
   */
  readonly kysely: Kysely<DB>;
  /** Whether this Repo runs in a transaction. */
  readonly inTransaction: boolean;

  /**
   * Inserts a record or a changeset (Ecto's `Repo.insert/2`). Non-null
   * fields of the record are inserted along with the changes.
   */
  insert<D extends object>(
    input: Changeset<D> | D,
    options?: InsertOptions<D>,
  ): Promise<WriteResult<D, Inserted<D>>>;
  /** Like `insert`, but throws `InvalidChangesetError` instead of returning an error. */
  insertOrThrow<D extends object>(
    input: Changeset<D> | D,
    options?: InsertOptions<D>,
  ): Promise<Inserted<D>>;

  /**
   * Updates the changes of a changeset by primary key (Ecto's
   * `Repo.update/2`). Without changes, no query runs.
   */
  update<D extends object>(
    changeset: Changeset<D>,
    options?: UpdateOptions<D>,
  ): Promise<WriteResult<D>>;
  /** Like `update`, but throws `InvalidChangesetError` instead of returning an error. */
  updateOrThrow<D extends object>(
    changeset: Changeset<D>,
    options?: UpdateOptions<D>,
  ): Promise<D>;

  /**
   * Inserts the changeset when its record was built, updates it when it was
   * loaded (Ecto's `Repo.insert_or_update/2`).
   */
  insertOrUpdate<D extends object>(
    changeset: Changeset<D>,
    options?: InsertOptions<D> & UpdateOptions<D>,
  ): Promise<WriteResult<D, Inserted<D>>>;
  /**
   * Like `insertOrUpdate`, but throws `InvalidChangesetError` instead of
   * returning an error.
   */
  insertOrUpdateOrThrow<D extends object>(
    changeset: Changeset<D>,
    options?: InsertOptions<D> & UpdateOptions<D>,
  ): Promise<Inserted<D>>;

  /** Deletes a record or a changeset's record by primary key (Ecto's `Repo.delete/2`). */
  delete<D extends object>(
    input: Changeset<D> | D,
    options?: DeleteOptions<D>,
  ): Promise<WriteResult<D>>;
  /** Like `delete`, but throws `InvalidChangesetError` instead of returning an error. */
  deleteOrThrow<D extends object>(
    input: Changeset<D> | D,
    options?: DeleteOptions<D>,
  ): Promise<D>;

  /**
   * Fetches a record by primary key, or `null` (Ecto's `Repo.get/3`). In
   * place of the schema it takes a `from(Schema)` query, with its
   * preloads and its lock: `tx.get(from(Task).forUpdate(), id)`.
   */
  get<S extends AnySchema>(schema: S, id: unknown): Promise<Infer<S> | null>;
  get<Q extends SchemaQueryOf>(
    query: Q & CheckSelection<Q>,
    id: unknown,
  ): Promise<ResultOf<Q> | null>;
  /** Like `get`, but throws `NoResultsError` when there is no such record. */
  getOrThrow<S extends AnySchema>(schema: S, id: unknown): Promise<Infer<S>>;
  getOrThrow<Q extends SchemaQueryOf>(
    query: Q & CheckSelection<Q>,
    id: unknown,
  ): Promise<ResultOf<Q>>;
  /**
   * Fetches the record whose fields equal the given values, or `null`
   * (Ecto's `Repo.get_by/3`). Throws `MultipleResultsError` when more than
   * one matches. Takes a `from(Schema)` query in place of the schema, as
   * `get` does.
   */
  getBy<S extends AnySchema>(
    schema: S,
    clauses: Readonly<Partial<Infer<S>>>,
  ): Promise<Infer<S> | null>;
  getBy<Q extends SchemaQueryOf>(
    query: Q & CheckSelection<Q>,
    clauses: Readonly<Partial<Infer<QuerySchema<Q>>>>,
  ): Promise<ResultOf<Q> | null>;
  /** Like `getBy`, but throws `NoResultsError` when no record matches. */
  getByOrThrow<S extends AnySchema>(
    schema: S,
    clauses: Readonly<Partial<Infer<S>>>,
  ): Promise<Infer<S>>;
  getByOrThrow<Q extends SchemaQueryOf>(
    query: Q & CheckSelection<Q>,
    clauses: Readonly<Partial<Infer<QuerySchema<Q>>>>,
  ): Promise<ResultOf<Q>>;

  /**
   * Fetches all records of a schema (Ecto's `Repo.all/2`). With a query,
   * its rows are loaded through the schema; they must contain every
   * persisted column (else `SchemaMismatchError`), and other columns are
   * dropped. Without a schema, a `from(Schema)` query (see `queries`) is
   * loaded through its schema, and the rows of other queries are returned
   * as the driver gives them. Writes are rejected; use `exec`.
   */
  all<S extends AnySchema>(schema: S): Promise<Infer<S>[]>;
  all<S extends AnySchema, Q extends Query>(
    schema: S,
    query: SchemaQuery<S, Q>,
  ): Promise<Infer<S>[]>;
  all<Q extends Query>(query: Q & CheckSelection<Q>): Promise<ResultOf<Q>[]>;

  /**
   * Like `all`, but returns one record (or row) or `null`, and throws
   * `MultipleResultsError` when the query returns more (Ecto's `Repo.one/2`).
   */
  one<S extends AnySchema>(schema: S): Promise<Infer<S> | null>;
  one<S extends AnySchema, Q extends Query>(
    schema: S,
    query: SchemaQuery<S, Q>,
  ): Promise<Infer<S> | null>;
  one<Q extends Query>(
    query: Q & CheckSelection<Q>,
  ): Promise<ResultOf<Q> | null>;
  /** Like `one`, but throws `NoResultsError` instead of returning `null`. */
  oneOrThrow<S extends AnySchema>(schema: S): Promise<Infer<S>>;
  oneOrThrow<S extends AnySchema, Q extends Query>(
    schema: S,
    query: SchemaQuery<S, Q>,
  ): Promise<Infer<S>>;
  oneOrThrow<Q extends Query>(
    query: Q & CheckSelection<Q>,
  ): Promise<ResultOf<Q>>;

  /**
   * Whether a schema's table, or a query, has any rows (Ecto's
   * `Repo.exists?/2`). The query runs as a subquery with `LIMIT 1`.
   */
  exists(queryable: AnySchema | Query): Promise<boolean>;

  /**
   * Computes an aggregate over a schema's table (Ecto's `Repo.aggregate/3`
   * and `/4`). `count` without a field counts rows; with one, its non-null
   * values. `sum`, `min` and `max` are loaded through the field's type, as is
   * `avg` of a decimal field; `avg` of other fields is a number. All but
   * `count` are `null` for no rows.
   */
  aggregate<S extends AnySchema>(
    schema: S,
    aggregate: "count",
  ): Promise<number>;
  aggregate<S extends AnySchema>(
    schema: S,
    aggregate: "count",
    field: FieldName<S>,
  ): Promise<number>;
  aggregate<S extends AnySchema, F extends FieldName<S>>(
    schema: S,
    aggregate: "avg",
    field: F,
  ): Promise<
    | (NonNullable<ValueOfField<S, F>> extends number
        ? number
        : NonNullable<ValueOfField<S, F>>)
    | null
  >;
  aggregate<S extends AnySchema, F extends FieldName<S>>(
    schema: S,
    aggregate: "sum" | "min" | "max",
    field: F,
  ): Promise<NonNullable<ValueOfField<S, F>> | null>;
  /**
   * Computes an aggregate over the rows of a query, run as a subquery.
   * `count` is a number; other aggregates are returned as the driver gives
   * them.
   */
  aggregate(query: Query, aggregate: "count", column?: string): Promise<number>;
  aggregate(
    query: Query,
    aggregate: Exclude<Aggregate, "count">,
    column: string,
  ): Promise<unknown>;

  /**
   * Runs a query and returns its rows as the driver gives them (Ecto's
   * `Repo.query/3`). Kysely writes are rejected; use `exec`.
   */
  query<Q extends Query>(query: Q): Promise<QueryResult<RowOf<Q>>>;

  /**
   * Runs a write such as a Kysely `deleteFrom` and returns the number of
   * affected rows. Such writes bypass changesets: nothing is cast,
   * validated or generated, and constraint violations are thrown as
   * `ConstraintError`.
   */
  exec<Q extends Query>(query: Q): Promise<QueryResult<ExecRow<RowOf<Q>>>>;

  /**
   * The SQL and parameters of a query, as this Repo would run it, with its
   * dialect and plugins (Ecto's `Repo.to_sql/2`). It does not touch the
   * database. Given a schema, the query is the one `all(schema)` runs.
   *
   * ```ts
   * repo.toSql(from(Post).where("title", "=", "Ecto"));
   * // { sql: 'select "posts"."id", … from "posts" where "title" = $1', params: ["Ecto"] }
   * ```
   */
  toSql<Q extends AnySchema | Query>(query: Q & CheckSelection<Q>): CompiledSql;

  /**
   * Inserts many rows in one query (Ecto's `Repo.insert_all/3`). Values are
   * dumped through the field types but not cast or validated. Only a
   * primary key declared with `autogenerate` is generated for a row that
   * leaves it out, not timestamps. Constraint violations are thrown as
   * `ConstraintError`.
   */
  insertAll<S extends AnySchema>(
    schema: S,
    entries: readonly InsertAllEntry<S>[],
    options?: InsertAllOptions<S>,
  ): Promise<InsertAllResult<S>>;

  /**
   * Updates all rows of a schema's table, or those the Kysely query
   * `refine` returns selects (Ecto's `Repo.update_all/3`). Values are cast
   * and dumped through the field types; `updated_at` is not touched. With
   * `returning` in the query, the rows come back as records, as with a
   * `select` in Ecto:
   *
   * ```ts
   * const { rows } = await repo.updateAll(Post, { inc: { views: 1 } }, (q) =>
   *   q.where("id", "=", id).returningAll(),
   * );
   * ```
   */
  updateAll<S extends AnySchema>(
    schema: S,
    updates: UpdateAll<S>,
    refine?: (
      query: UpdateQueryBuilder<
        DB,
        TableOf<DB, S>,
        TableOf<DB, S>,
        UpdateResult
      >,
    ) => Compilable<unknown>,
  ): Promise<WriteAllResult<S>>;

  /**
   * Deletes all rows of a schema's table, or those `refine` selects (Ecto's
   * `Repo.delete_all/2`). With `returning` in the query, the deleted rows
   * come back as records.
   */
  deleteAll<S extends AnySchema>(
    schema: S,
    refine?: (
      query: DeleteQueryBuilder<DB, TableOf<DB, S>, DeleteResult>,
    ) => Compilable<unknown>,
  ): Promise<WriteAllResult<S>>;

  /**
   * Runs `fn` in a transaction with `tx`, a Repo bound to it (Ecto's
   * `Repo.transact/2`). `fn` returns a result: `{ ok: true, … }` commits,
   * `{ ok: false, … }` rolls back; either is returned. Throwing rolls back
   * and rethrows. Called on a transaction's Repo, it uses a savepoint.
   *
   * Given a Multi, runs its operations in order and returns their results,
   * or the failed step, its error and the changes before it.
   *
   * On SQLite, `{ mode: "immediate" }` takes the write lock when the
   * transaction begins.
   */
  transact<C extends Record<string, unknown>>(
    multi: Multi<DB, C>,
    options?: TransactOptions,
  ): Promise<MultiResult<C>>;
  transact<R extends { readonly ok: boolean }>(
    fn: (tx: Repo<DB>) => Promise<R>,
    options?: TransactOptions,
  ): Promise<R>;

  /**
   * Preloads associations into a record, a list of records of one schema
   * or null (Ecto's `Repo.preload/3`), with one query per association.
   * Returns copies with the associations set; associations already loaded
   * are kept unless `force` is set, and their nested preloads still run.
   * Outside a transaction the queries of sibling associations run
   * concurrently, unless `inParallel` is false.
   *
   * ```ts
   * const post = await repo.getOrThrow(Post, id);
   * const loaded = await repo.preload(post, { author: true, comments: "author" });
   * ```
   */
  preload<
    R extends object | null,
    const P extends PreloadSpec<SchemaOf<NonNullable<R>>, DB>,
    const O extends PreloadOptions = PreloadOptions,
  >(
    records: readonly R[],
    spec: P,
    options?: O,
  ): Promise<WithPreloads<R, P, O>[]>;
  preload<
    R extends object,
    const P extends PreloadSpec<SchemaOf<R>, DB>,
    const O extends PreloadOptions = PreloadOptions,
  >(record: R, spec: P, options?: O): Promise<WithPreloads<R, P, O>>;
  preload<R extends object, const P extends PreloadSpec<SchemaOf<R>, DB>>(
    record: R | null,
    spec: P,
    options?: PreloadOptions,
  ): Promise<(R & PreloadedFields<SchemaOf<R>, P>) | null>;

  /**
   * The query of the records associated with a record or a list of records
   * of one schema (Ecto's `Ecto.assoc/2`): a `from(Related)` query, to refine
   * and run, e.g.
   * `repo.all(repo.assoc(post, "comments").orderBy("id"))`, which loads
   * comments.
   */
  assoc<R extends object, N extends AssociationName<SchemaOf<R>>>(
    records: R | readonly R[],
    name: N,
  ): AssocQuery<DB, RelatedSchema<SchemaOf<R>, N>>;
  /** The query of the records at the end of a list of associations, followed in turn. */
  assoc<R extends object>(
    records: R | readonly R[],
    path: readonly [AssociationName<SchemaOf<R>>, ...string[]],
  ): AssocQuery<DB, AnySchema>;

  /** Builds a loaded record from a raw database row (Ecto's `Repo.load/2`). */
  load<S extends AnySchema>(
    schema: S,
    row: Readonly<Record<string, unknown>>,
  ): Infer<S>;
}

/**
 * A record (or null) with the associations of `P` loaded. An association
 * the record already has is merged with the preloaded one, as
 * `Repo.preload` keeps it and runs its nested preloads: comments preloaded
 * with their author into a post with comments are comments with an author,
 * not the intersection of two arrays. With `force: true` it is reloaded,
 * and has the type the preload gives it.
 */
type WithPreloads<R, P, O = PreloadOptions> = R extends object
  ? O extends { readonly force: true }
    ? Omit<R, keyof PreloadedFields<SchemaOf<R>, P>> &
        PreloadedFields<SchemaOf<R>, P>
    : MergeFields<R, PreloadedFields<SchemaOf<R>, P>>
  : R;

type Entries = readonly (readonly [string, unknown])[];
type Values = Readonly<Record<string, unknown>>;

type ApplyWrite = (
  changeset: AnyChangeset,
  action: Action,
  query: CompiledSql,
  returning: readonly string[],
  options: StaleOptions<object> & { readonly conflictNothing?: boolean },
  source: string,
) => Promise<ApplyResult>;

type ApplyResult =
  | { readonly ok: true; readonly values: Values }
  | { readonly ok: false; readonly changeset: AnyChangeset };

/**
 * Creates a Repo with its connection pool (Ecto's `use Ecto.Repo` and
 * `Repo.start_link/1`):
 *
 * ```ts
 * const repo = createRepo<DB>({
 *   adapter: postgres(),
 *   url: process.env.DATABASE_URL,
 *   poolSize: 10,
 * });
 * ```
 *
 * Connections open as they are needed; `repo.stop()` closes them.
 *
 * In the test sandbox (`ekto/testing`), this Repo runs on the sandbox's
 * transaction instead, as Ecto's Repo uses the connection the sandbox
 * gave the calling process.
 */
export function createRepo<DB>(options: RepoConfig): Repo<DB> {
  if (options.transactionMode !== undefined)
    checkTransactionMode(options.transactionMode);
  const config: ResolvedRepoConfig = Object.freeze({
    ...options,
    poolSize: options.poolSize ?? options.adapter.defaultPoolSize,
    queueTarget: options.queueTarget ?? 50,
    queueInterval: options.queueInterval ?? 2000,
    idleInterval: options.idleInterval ?? 1000,
    idleLimit:
      options.idleLimit ?? options.poolSize ?? options.adapter.defaultPoolSize,
  });
  const { dialect, pool } = pooledDialect(
    config.adapter.connect(config, config.poolSize),
    {
      size: config.poolSize,
      queueTarget: config.queueTarget,
      queueInterval: config.queueInterval,
      idleInterval: config.idleInterval,
      idleLimit: config.idleLimit,
      ...(config.maxLifetime && { maxLifetime: config.maxLifetime }),
    },
    config.adapter.ping?.bind(config.adapter),
  );
  const db = new Kysely<DB>({
    dialect,
    plugins: [emptyInListsPlugin, ...(config.plugins ?? [])],
  });
  const executor = new Executor(db, {
    config,
    onQuery: config.onQuery,
    transactionMode: config.adapter.transactionModes
      ? (config.transactionMode ?? "deferred")
      : undefined,
    stop: async () => {
      // Kysely destroys no driver it never connected, so the pool is
      // stopped here too.
      await pool.stop();
      await db.destroy();
    },
  });
  const root = bind(config.adapter, executor, () => frozen).repo;
  const current = (): Record<string, unknown> =>
    (sandboxes.getStore()?.get(executor) ??
      sharedSandboxes.get(executor) ??
      root) as unknown as Record<string, unknown>;
  const repo: Record<string, unknown> = {};
  for (const key of Object.keys(root))
    Object.defineProperty(repo, key, {
      enumerable: true,
      get: () => current()[key],
    });
  const frozen = Object.freeze(repo) as unknown as Repo<DB>;
  roots.set(frozen, {
    executor,
    current: () => current() as unknown as Repo<DB>,
  });
  return frozen;
}

// biome-ignore lint/suspicious/noExplicitAny: Repos over any database type
type AnyRepo = Repo<any>;
// biome-ignore lint/suspicious/noExplicitAny: executors over any database type
type AnyExecutor = Executor<any>;

/** The executor of each bound Repo. */
const executors = new WeakMap<AnyRepo, AnyExecutor>();
/** Repos made by createRepo: their own executor and the Repo they run on now. */
const roots = new WeakMap<
  AnyRepo,
  { readonly executor: AnyExecutor; readonly current: () => AnyRepo }
>();

/** The sandbox Repos owned by the running async context (Ecto's ownership). */
const sandboxes = new AsyncLocalStorage<ReadonlyMap<AnyExecutor, AnyRepo>>();
/** The sandbox Repos shared with every caller (Ecto's shared mode). */
const sharedSandboxes = new WeakMap<AnyExecutor, AnyRepo>();

/** The executor `repo` runs on now: a sandbox's when one is active. */
function executorOf<DB>(repo: Repo<DB>): Executor<DB> {
  const executor = executors.get(roots.get(repo)?.current() ?? repo);
  if (executor === undefined)
    throw new TypeError("expected a Repo created with createRepo");
  return executor as Executor<DB>;
}

/** The executor of a Repo made by createRepo, which sandboxes replace. */
function rootExecutorOf<DB>(repo: Repo<DB>): Executor<DB> {
  const root = roots.get(repo);
  if (root === undefined)
    throw new TypeError(
      "expected the Repo created with createRepo, not a transaction's or sandbox's Repo",
    );
  return root.executor as Executor<DB>;
}

/**
 * Starts the test sandbox's transaction on `repo` (for `ekto/testing`, not
 * exported from `ekto`): returns a Repo on it, which reports no
 * transaction and turns its own transactions into savepoints, and the
 * function ending it.
 */
export async function checkoutSandbox<DB>(repo: Repo<DB>): Promise<{
  readonly repo: Repo<DB>;
  readonly end: (ok: boolean) => Promise<void>;
}> {
  const { executor, end } = await executorOf(repo).begin(true);
  return { repo: bind(repo.adapter, executor).repo, end };
}

/**
 * Runs `fn` with `repo` running on `sandboxed` in its async context (for
 * `ekto/testing`; Ecto's sandbox ownership).
 */
export function runInSandbox<DB, T>(
  repo: Repo<DB>,
  sandboxed: Repo<DB>,
  fn: () => T,
): T {
  const owned = new Map(sandboxes.getStore());
  owned.set(rootExecutorOf(repo), sandboxed);
  return sandboxes.run(owned, fn);
}

/**
 * Makes `repo` run on `sandboxed` for every caller until the returned
 * function is called (for `ekto/testing`; Ecto's shared mode).
 */
export function shareSandbox<DB>(
  repo: Repo<DB>,
  sandboxed: Repo<DB>,
): () => void {
  const executor = rootExecutorOf(repo);
  if (sharedSandboxes.has(executor))
    throw new Error(
      "the Repo is already shared with another test's sandbox; tests running " +
        "concurrently need their own sandbox (use withSandbox)",
    );
  sharedSandboxes.set(executor, sandboxed);
  return () => {
    if (sharedSandboxes.get(executor) === sandboxed)
      sharedSandboxes.delete(executor);
  };
}

/** A Repo running on one executor: the root, a transaction or a savepoint. */
function bind<DB>(
  adapter: Adapter,
  executor: Executor<DB>,
  /** The Repo changesets get as `repo`: the one createRepo returned, for the root. */
  self?: () => Repo<DB>,
): { readonly repo: Repo<DB>; readonly applyWrite: ApplyWrite } {
  const loader: Loader = (type, value) => adapter.load(type.type, value);

  // -------------------------------------------------------------------------
  // Helpers (Ecto.Repo.Schema)
  // -------------------------------------------------------------------------

  function schemaOf(data: object, action: string): AnySchema {
    const meta = getMeta(data);
    if (!meta) {
      throw new TypeError(
        `cannot ${action} schemaless data; Repo writes need a record created by a schema`,
      );
    }
    return meta.schema;
  }

  function putRepoAndAction(
    changeset: AnyChangeset,
    action: Action,
  ): AnyChangeset {
    if (changeset.action === "ignore") {
      if (changeset.valid) {
        throw new TypeError(
          `a valid changeset with action "ignore" was given to Repo.${action}. ` +
            "Changesets can only be ignored in a repository action if they are also invalid",
        );
      }
    } else if (changeset.action !== null && changeset.action !== action) {
      throw new TypeError(
        `a changeset with action "${changeset.action}" was given to Repo.${action}`,
      );
    }
    return new Changeset({ ...changeset, action, repo: self?.() ?? repo });
  }

  /** On insert, non-null record fields count as changes (Ecto's `surface_changes`). */
  function surfaceChanges(
    changeset: AnyChangeset,
    fields: readonly string[],
  ): AnyChangeset {
    const changes: Record<string, unknown> = { ...changeset.changes };
    const data = changeset.data as Record<string, unknown>;
    for (const field of fields) {
      if (Object.hasOwn(changes, field)) continue;
      const value = data[field];
      if (value !== null && value !== undefined) changes[field] = value;
    }
    return new Changeset({ ...changeset, changes });
  }

  async function runPrepare(changeset: AnyChangeset): Promise<AnyChangeset> {
    let current = changeset;
    for (const fn of changeset.prepare) {
      const result: unknown = await fn(current);
      if (!isChangeset(result)) {
        throw new TypeError(
          `expected the function given to prepareChanges to return a Changeset, got: ${inspect(result)}`,
        );
      }
      current = result;
    }
    return current;
  }

  /**
   * Runs a write in a transaction when it has prepare functions, rolling
   * back when it fails (Ecto's `wrap_in_transaction`). In a transaction
   * already, it runs in it, and failing rolls it back, unless the write asks
   * for a savepoint. The prepare functions get the transaction's Repo as
   * `changeset.repo`, and `fn` its `applyWrite`.
   *
   * Where an error aborts the transaction, a write also gets a savepoint
   * when it asks for one, or runs directly on the test sandbox.
   */
  function wrapInTransaction<D extends object>(
    changeset: AnyChangeset,
    options: SavepointOptions,
    fn: (changeset: AnyChangeset, apply: ApplyWrite) => Promise<WriteResult<D>>,
  ): Promise<WriteResult<D>> {
    const prepares = changeset.prepare.length > 0;
    const asked = options.savepoint === true && executor.inTransaction;
    const savepoint =
      (adapter.abortsTransactionOnError === true &&
        (executor.onSandbox || asked)) ||
      (prepares && asked);
    if (!prepares && !savepoint) return fn(changeset, applyWrite);
    return executor.transaction(
      (child) => {
        const inner = bind(adapter, child);
        return fn(
          prepares
            ? new Changeset({ ...changeset, repo: inner.repo })
            : changeset,
          inner.applyWrite,
        );
      },
      (result) => result.ok,
      undefined,
      { savepoint },
    );
  }

  function returningFields(
    schema: AnySchema,
    returning: boolean | readonly string[] | undefined,
  ): string[] {
    let fields: string[];
    if (returning === true) fields = [...schema.persistedFields];
    else if (Array.isArray(returning)) {
      for (const field of returning) persistedField(schema, field);
      fields = [...returning];
    } else fields = [];
    for (const field of schema.readAfterWrites) {
      if (!fields.includes(field)) fields.push(field);
    }
    return fields;
  }

  function persistedField(schema: AnySchema, field: string): Type<unknown> {
    const definition = schema.fields[field] as AnyField | undefined;
    if (!definition || definition.options.virtual) {
      throw new TypeError(
        `field ${field} does not exist in schema ${schema.source} or is virtual`,
      );
    }
    return definition.type;
  }

  /** Dumps values for the database, throwing `ChangeError` (Ecto's `dump_fields!`). */
  function dumpFields(
    action: string,
    schema: AnySchema,
    entries: Entries,
  ): [string, unknown][] {
    return entries.map(([field, value]) => {
      const type = persistedField(schema, field);
      const result = dumpValue(type, value);
      if (!result.ok) {
        throw new ChangeError(
          `value ${inspect(value)} for ${schema.source}.${field} in ${action} ` +
            `does not match type ${formatType(type.type)}`,
        );
      }
      const dumped = result.value;
      return [field, dumped === null ? null : adapter.dump(type.type, dumped)];
    });
  }

  /**
   * Values generated by ekto for fields without a change, one value per
   * generator, so `inserted_at` and `updated_at` match (Ecto's
   * `autogenerate_changes`).
   */
  function autogenerateChanges(
    schema: AnySchema,
    action: "insert" | "update",
    changes: Values,
  ): Record<string, unknown> {
    const groups = new Map<() => unknown, string[]>();
    const fields =
      action === "insert" ? schema.autogenerateFields : schema.autoupdateFields;
    for (const field of fields) {
      if (Object.hasOwn(changes, field)) continue;
      const { options } = schema.fields[field] as AnyField;
      const generate = (
        action === "insert" ? options.autogenerate : options.autoupdate
      ) as () => unknown;
      groups.set(generate, [...(groups.get(generate) ?? []), field]);
    }
    const generated: Record<string, unknown> = {};
    for (const [generate, group] of groups) {
      const value = generate();
      for (const field of group) generated[field] = value;
    }
    return generated;
  }

  function addPkFilter(
    filters: Values,
    data: Record<string, unknown>,
    schema: AnySchema,
  ): Record<string, unknown> {
    if (schema.primaryKey.length === 0)
      throw new NoPrimaryKeyFieldError(schema.source);
    const result: Record<string, unknown> = { ...filters };
    for (const field of schema.primaryKey) {
      const value = data[field];
      if (value === null || value === undefined)
        throw new NoPrimaryKeyValueError(data);
      result[field] = value;
    }
    return result;
  }

  function loadField(schema: AnySchema, field: string, raw: unknown): unknown {
    return loadTyped(schema, field, persistedField(schema, field), raw);
  }

  /** Loads a raw column value with a field's type and the adapter's loader. */
  function loadTyped(
    schema: AnySchema,
    field: string,
    type: Type<unknown>,
    raw: unknown,
  ): unknown {
    const result = loadValue(
      type,
      raw === null || raw === undefined ? raw : adapter.load(type.type, raw),
    );
    if (!result.ok) {
      throw new TypeError(
        `cannot load ${inspect(raw)} as type ${formatType(type.type)} ` +
          `for field ${field} in schema ${schema.source}`,
      );
    }
    return result.value;
  }

  /** The written record: data, changes and generated values (Ecto's `load_changes`). */
  function loadChanges(
    changeset: AnyChangeset,
    state: RecordState,
    values: Values,
    autogen: Values,
    schema: AnySchema,
  ): object {
    const record = Object.assign(
      putMeta(changeset.data, { state }),
      changeset.changes,
      autogen,
    ) as Record<string, unknown>;
    for (const [field, raw] of Object.entries(values)) {
      record[field] = loadField(schema, field, raw);
    }
    return record;
  }

  /** Runs a write and interprets the result (Ecto's `apply` and the adapter's `struct`). */
  async function applyWrite(
    changeset: AnyChangeset,
    action: Action,
    query: CompiledSql,
    returning: readonly string[],
    options: StaleOptions<object> & { readonly conflictNothing?: boolean },
    source: string,
  ): Promise<ApplyResult> {
    let result: ExecuteResult;
    try {
      result = await executor.execute(query, source);
    } catch (error) {
      const violations = adapter.toConstraints(error);
      if (violations.length === 0) throw error;
      return {
        ok: false,
        changeset: constraintsToErrors(changeset, action, violations),
      };
    }
    const count =
      returning.length > 0
        ? result.rows.length
        : (result.numAffectedRows ?? result.rows.length);
    if (count === 1) return { ok: true, values: result.rows[0] ?? {} };
    if (count > 1) throw new MultiplePrimaryKeyError(action, source, count);
    if (options.allowStale || options.conflictNothing)
      return { ok: true, values: {} };
    if (options.staleErrorField !== undefined) {
      return {
        ok: false,
        changeset: changeset.addError(
          options.staleErrorField,
          options.staleErrorMessage ?? "is stale",
          { stale: true },
        ),
      };
    }
    throw new StaleEntryError(action, changeset);
  }

  /**
   * Turns violated constraints into errors, using the constraints the
   * changeset declares; throws `ConstraintError` for undeclared ones (Ecto's
   * `constraints_to_errors`).
   */
  function constraintsToErrors(
    changeset: AnyChangeset,
    action: Action,
    violations: readonly ConstraintViolation[],
  ): AnyChangeset {
    const errors: ChangesetError[] = violations.map(({ type, constraint }) => {
      const declared = changeset.constraints.find(
        (c) => c.type === type && constraintMatches(c, constraint),
      );
      if (!declared)
        throw new ConstraintError(action, type, constraint, changeset);
      return {
        field: declared.field,
        message: declared.errorMessage,
        meta: { constraint: declared.errorType, constraintName: constraint },
      };
    });
    return new Changeset({
      ...changeset,
      errors: [...errors, ...changeset.errors],
      valid: false,
    });
  }

  // -------------------------------------------------------------------------
  // SQL (Ecto.Adapters.Postgres.Connection; the same text works on SQLite)
  // -------------------------------------------------------------------------

  const ident = (name: string) => sql.identifier(name);

  function withReturning(
    query: Sql,
    returning: readonly string[],
  ): CompiledSql {
    const full =
      returning.length === 0
        ? query
        : sql`${query} RETURNING ${sql.splice(returning.map(ident))}`;
    return full.compile(adapter.syntax);
  }

  function where(filters: Entries): Sql {
    return filters
      .map(([field, value]) =>
        value === null
          ? sql`${ident(field)} IS NULL`
          : sql`${ident(field)} = ${value}`,
      )
      .reduce((acc, condition) => sql`${acc} AND ${condition}`);
  }

  /** A cell `insertAll` has no value for, filled with the column default. */
  const DEFAULT = sql`DEFAULT`;

  function insertSql(
    source: string,
    header: readonly string[],
    rows: readonly (readonly unknown[])[],
    onConflict: Sql | undefined,
    returning: readonly string[],
  ): CompiledSql {
    if (header.length === 0 && rows.length > 1 && !adapter.defaultInValues)
      throw new TypeError(
        `${adapter.name} cannot insert several rows of only default values in one statement`,
      );
    let query =
      header.length === 0
        ? rows.length > 1
          ? sql`INSERT INTO ${ident(source)} VALUES ${sql.splice(rows.map(() => sql`(DEFAULT)`))}`
          : sql`INSERT INTO ${ident(source)} DEFAULT VALUES`
        : sql`INSERT INTO ${ident(source)} (${sql.splice(header.map(ident))}) VALUES ${sql.splice(
            rows.map((row) => sql`(${sql.splice(row)})`),
          )}`;
    if (onConflict) query = sql`${query} ${onConflict}`;
    return withReturning(query, returning);
  }

  /** The `ON CONFLICT` clause (Ecto's `on_conflict/2` in the PostgreSQL connection). */
  function onConflictSql(
    schema: AnySchema,
    options: ConflictOptions<Values>,
  ): Sql | undefined {
    const { onConflict = "raise", conflictTarget } = options;
    if (onConflict === "raise") {
      if (conflictTarget !== undefined) {
        throw new TypeError(
          'conflictTarget is forbidden when onConflict is "raise"',
        );
      }
      return undefined;
    }
    let target = sql``;
    if (conflictTarget !== undefined) {
      if (Array.isArray(conflictTarget)) {
        for (const field of conflictTarget) persistedField(schema, field);
        target = sql` (${sql.splice(conflictTarget.map(ident))})`;
      } else {
        const { unsafeFragment } = conflictTarget as { unsafeFragment: string };
        target = new Sql([{ kind: "text", text: ` ${unsafeFragment}` }]);
      }
    }
    if (onConflict === "nothing") return sql`ON CONFLICT${target} DO NOTHING`;

    if (
      typeof onConflict === "object" &&
      !("replace" in onConflict || "replaceAllExcept" in onConflict)
    ) {
      const { values, increments } = updateEntries(
        schema,
        onConflict as UpdateAll<AnySchema>,
        "onConflict",
      );
      if (conflictTarget === undefined && adapter.upsertNeedsConflictTarget) {
        throw new TypeError(
          "the conflictTarget option is required when onConflict updates fields",
        );
      }
      const set = sql.splice([
        ...values.map(([f, value]) => sql`${ident(f)} = ${value}`),
        ...increments.map(
          ([f, n]) =>
            sql`${ident(f)} = ${ident(schema.source)}.${ident(f)} + ${n}`,
        ),
      ]);
      return sql`ON CONFLICT${target} DO UPDATE SET ${set}`;
    }

    let fields: readonly string[];
    if (onConflict === "replaceAll") fields = schema.persistedFields;
    else if ("replace" in onConflict) {
      fields = onConflict.replace;
      for (const field of fields) persistedField(schema, field);
    } else {
      for (const field of onConflict.replaceAllExcept)
        persistedField(schema, field);
      fields = schema.persistedFields.filter(
        (field) => !onConflict.replaceAllExcept.includes(field),
      );
    }
    if (fields.length === 0)
      throw new TypeError("onConflict needs at least one field to replace");
    if (conflictTarget === undefined && adapter.upsertNeedsConflictTarget) {
      throw new TypeError(
        "the conflictTarget option is required when onConflict replaces fields",
      );
    }
    const set = sql.splice(
      fields.map((f) => sql`${ident(f)} = EXCLUDED.${ident(f)}`),
    );
    return sql`ON CONFLICT${target} DO UPDATE SET ${set}`;
  }

  function updateSql(
    source: string,
    values: Entries,
    filters: Entries,
    returning: readonly string[],
  ): CompiledSql {
    const set = sql.splice(
      values.map(([field, value]) => sql`${ident(field)} = ${value}`),
    );
    return withReturning(
      sql`UPDATE ${ident(source)} SET ${set} WHERE ${where(filters)}`,
      returning,
    );
  }

  function deleteSql(
    source: string,
    filters: Entries,
    returning: readonly string[],
  ): CompiledSql {
    return withReturning(
      sql`DELETE FROM ${ident(source)} WHERE ${where(filters)}`,
      returning,
    );
  }

  function selectSql(schema: AnySchema, filters: Entries): CompiledSql {
    const columns = sql.splice(schema.persistedFields.map(ident));
    const query =
      filters.length === 0
        ? sql`SELECT ${columns} FROM ${ident(schema.source)}`
        : sql`SELECT ${columns} FROM ${ident(schema.source)} WHERE ${where(filters)}`;
    return query.compile(adapter.syntax);
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  async function insert(
    input: object,
    options: InsertOptions<object> = {},
  ): Promise<WriteResult<object>> {
    let changeset: AnyChangeset = isChangeset(input) ? input : change(input);
    if (!changeset.valid)
      return { ok: false, changeset: putRepoAndAction(changeset, "insert") };

    const schema = schemaOf(changeset.data, "insert");
    // As Ecto, a record written to another table (putMeta) keeps its source.
    const source = getMeta(changeset.data)?.source ?? schema.source;
    const returning = returningFields(schema, options.returning);
    const onConflict = onConflictSql(
      schema,
      options as ConflictOptions<Values>,
    );
    changeset = putRepoAndAction(changeset, "insert");
    changeset = surfaceChanges(changeset, schema.persistedFields);

    return wrapInTransaction(changeset, options, async (cs, apply) => {
      const prepared = await runPrepare(cs);
      if (!prepared.valid) return { ok: false, changeset: prepared };

      const id = schema.autogenerateId;
      const returnFields =
        id !== undefined && !Object.hasOwn(prepared.changes, id)
          ? [id, ...returning.filter((field) => field !== id)]
          : returning;
      const changes = pick(prepared.changes, schema.persistedFields);
      const autogen = autogenerateChanges(schema, "insert", changes);
      const values = [
        ...dumpFields("insert", schema, Object.entries(changes)),
        ...dumpFields("insert", schema, Object.entries(autogen)),
      ];
      const query = insertSql(
        source,
        values.map(([field]) => field),
        [values.map(([, value]) => value)],
        onConflict,
        returnFields,
      );
      const result = await apply(
        prepared,
        "insert",
        query,
        returnFields,
        { conflictNothing: options.onConflict === "nothing" },
        source,
      );
      if (!result.ok) return result;
      return {
        ok: true,
        value: loadChanges(prepared, "loaded", result.values, autogen, schema),
      };
    });
  }

  async function update(
    changeset: AnyChangeset,
    options: UpdateOptions<object> = {},
  ): Promise<WriteResult<object>> {
    if (!isChangeset(changeset)) {
      throw new TypeError(
        "giving a record to Repo.update is not supported; ekto cannot track " +
          "changes when a record is given, a Changeset must be given instead",
      );
    }
    if (!changeset.valid)
      return { ok: false, changeset: putRepoAndAction(changeset, "update") };

    const schema = schemaOf(changeset.data, "update");
    const source = getMeta(changeset.data)?.source ?? schema.source;
    const force = options.force === true;
    const filters = addPkFilter(
      changeset.filters,
      changeset.data as Record<string, unknown>,
      schema,
    );
    const returning = returningFields(schema, options.returning);
    // Unlike insert, update does not copy record fields into the changes.
    const current = putRepoAndAction(changeset, "update");
    if (Object.keys(current.changes).length === 0 && !force)
      return { ok: true, value: current.data };

    return wrapInTransaction(current, options, async (cs, apply) => {
      const prepared = await runPrepare(cs);
      if (!prepared.valid) return { ok: false, changeset: prepared };

      const changes = pick(prepared.changes, schema.persistedFields);
      let autogen = autogenerateChanges(schema, "update", changes);
      let values: Values = {};
      // With no changes, or only generated ones and no `force`, skip the query.
      if (
        Object.keys(changes).length > 0 ||
        (Object.keys(autogen).length > 0 && force)
      ) {
        const query = updateSql(
          source,
          [
            ...dumpFields("update", schema, Object.entries(changes)),
            ...dumpFields("update", schema, Object.entries(autogen)),
          ],
          dumpFields("update", schema, Object.entries(filters)),
          returning,
        );
        const result = await apply(
          prepared,
          "update",
          query,
          returning,
          options,
          source,
        );
        if (!result.ok) return result;
        values = result.values;
      } else {
        autogen = {};
      }
      return {
        ok: true,
        value: loadChanges(prepared, "loaded", values, autogen, schema),
      };
    });
  }

  async function remove(
    input: object,
    options: DeleteOptions<object> = {},
  ): Promise<WriteResult<object>> {
    const changeset: AnyChangeset = isChangeset(input) ? input : change(input);
    if (!changeset.valid)
      return { ok: false, changeset: putRepoAndAction(changeset, "delete") };

    const schema = schemaOf(changeset.data, "delete");
    const source = getMeta(changeset.data)?.source ?? schema.source;
    const returning = returningFields(schema, options.returning);
    const current = putRepoAndAction(changeset, "delete");

    return wrapInTransaction(current, options, async (cs, apply) => {
      const prepared = await runPrepare(cs);
      if (!prepared.valid) return { ok: false, changeset: prepared };

      const filters = addPkFilter(
        prepared.filters,
        prepared.data as Record<string, unknown>,
        schema,
      );
      const query = deleteSql(
        source,
        dumpFields("delete", schema, Object.entries(filters)),
        returning,
      );
      const result = await apply(
        prepared,
        "delete",
        query,
        returning,
        options,
        source,
      );
      if (!result.ok) return result;
      return {
        ok: true,
        value: loadChanges(prepared, "deleted", result.values, {}, schema),
      };
    });
  }

  function insertOrUpdate(
    changeset: AnyChangeset,
    options: InsertOptions<object> & UpdateOptions<object> = {},
  ): Promise<WriteResult<object>> {
    if (!isChangeset(changeset)) {
      throw new TypeError(
        "giving a record to Repo.insertOrUpdate is not supported; ekto cannot " +
          "tell whether to insert or update it, a Changeset must be given instead",
      );
    }
    const state = getMeta(changeset.data)?.state;
    if (state === "built") return insert(changeset, options);
    if (state === "loaded") return update(changeset, options);
    throw new TypeError(
      state === "deleted"
        ? "the changeset's record has been deleted"
        : "cannot insert or update schemaless data",
    );
  }

  async function orThrow(
    action: Action,
    result: Promise<WriteResult<object>>,
  ): Promise<object> {
    const written = await result;
    if (written.ok) return written.value;
    throw new InvalidChangesetError(action, written.changeset);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** Casts and dumps a value compared in a query, as Ecto's planner does. */
  function queryParam(
    schema: AnySchema,
    field: string,
    value: unknown,
    kind = "where",
  ) {
    const type = persistedField(schema, field);
    const cast = castValue(type, value);
    if (!cast.ok) {
      throw new CastError(
        type.type,
        value,
        `value ${inspect(value)} in ${kind} cannot be cast to type ${formatType(type.type)} in query`,
      );
    }
    return cast.value;
  }

  async function one(
    schema: AnySchema,
    query: CompiledSql,
  ): Promise<object | null> {
    const { rows } = await executor.execute(query, schema.source);
    if (rows.length > 1) throw new MultipleResultsError(query.sql, rows.length);
    const row = rows[0];
    return row === undefined ? null : load(schema, row, loader);
  }

  /** The clauses of `getBy`, cast to their fields' types. */
  function getByFilters(schema: AnySchema, clauses: Values) {
    return Object.entries(clauses).map(([field, value]) => {
      if (value === null || value === undefined) {
        throw new TypeError(
          `${String(value)} given for ${field}; comparison with null is forbidden ` +
            "as it is unsafe. Write a query with an IS NULL condition instead",
        );
      }
      return [field, queryParam(schema, field, value)] as const;
    });
  }

  function getByQuery(schema: AnySchema, clauses: Values): CompiledSql {
    return selectSql(
      schema,
      dumpFields("query", schema, getByFilters(schema, clauses)),
    );
  }

  /** The primary key of `Repo.get` as the clauses of `getBy`. */
  function idClause(schema: AnySchema, id: unknown): Values {
    const [key, ...rest] = schema.primaryKey;
    if (key === undefined || rest.length > 0) {
      throw new TypeError(
        `Repo.get requires the schema ${schema.source} to have exactly one ` +
          `primary key, got: ${schema.primaryKey.join(", ") || "none"}`,
      );
    }
    if (id === null || id === undefined) {
      throw new TypeError(
        "cannot perform Repo.get because the given value is null",
      );
    }
    return { [key]: id };
  }

  function getQuery(schema: AnySchema, id: unknown): CompiledSql {
    return getByQuery(schema, idClause(schema, id));
  }

  /**
   * Runs `get` or `getBy` on a `from(Schema)` query: the query with the
   * clauses added to it.
   */
  async function getFrom(
    fn: string,
    query: unknown,
    clauses: (schema: AnySchema) => Values,
  ): Promise<{ row: object | null; sql: string }> {
    const unbound = isCompilable(query) ? query.compile() : undefined;
    const of = isUnboundQuery(unbound) ? schemaOfQuery(unbound) : undefined;
    if (of === undefined) {
      throw new TypeError(
        `Repo.${fn} expects a schema or a from(Schema) query, got: ${inspect(query)}`,
      );
    }
    const { schema } = of;
    // biome-ignore lint/suspicious/noExplicitAny: a query of any table
    let narrowed = query as SelectQueryBuilder<any, any, any>;
    const filters = getByFilters(schema, clauses(schema));
    for (const [field, value] of dumpFields("query", schema, filters))
      narrowed = narrowed.where(
        `${schema.source}.${field}`,
        "=",
        ksql.val(value),
      );
    return oneRow(fn, [narrowed]);
  }

  async function oneOrThrow(
    schema: AnySchema,
    query: CompiledSql,
  ): Promise<object> {
    const record = await one(schema, query);
    if (record === null) throw new NoResultsError(query.sql);
    return record;
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  const writeKinds: Readonly<Record<string, string>> = {
    InsertQueryNode: "insert",
    UpdateQueryNode: "update",
    DeleteQueryNode: "delete",
    MergeQueryNode: "merge",
  };

  /**
   * Casts and dumps a value a query compares with a schema's field. A value
   * the driver would return, as Kysely's types ask for on SQLite (`1` for
   * `true`), is loaded instead.
   */
  const whereParam: DumpParam = (schema, field, value) => {
    let typed: unknown;
    try {
      typed = queryParam(schema, field, value);
    } catch (error) {
      const type = persistedField(schema, field);
      const loaded = (() => {
        try {
          return loadValue(type, adapter.load(type.type, value));
        } catch {
          return undefined;
        }
      })();
      if (!loaded?.ok) throw error;
      typed = loaded.value;
    }
    return dumpFields("query", schema, [[field, typed]])[0]?.[1];
  };

  function compileQuery(query: unknown, fn: string): CompiledQuery {
    return compile(query, fn).compiled;
  }

  /** Whether a query is compiled with the joins and columns of its join preloads. */
  type Joins = "with joins" | "as written";

  /**
   * Compiles a query, and gives the schema a `from(Schema)` query loads.
   * Queries of `queries()` are compiled here, with this Repo's Kysely
   * instance, so its dialect and plugins apply.
   */
  function compile(
    query: unknown,
    fn: string,
    joins: Joins = "as written",
  ): Compiled {
    if (query instanceof Sql) {
      const { sql: text, params } = query.compile(adapter.syntax);
      return { compiled: CompiledQuery.raw(text, [...params]) };
    }
    if (isUnboundQuery(query)) return bound(query, joins);
    if (isCompiledQuery(query)) return { compiled: query };
    if (isRawBuilder(query)) return { compiled: query.compile(executor.db) };
    if (isCompilable(query)) {
      const compiled: unknown = query.compile();
      return isUnboundQuery(compiled)
        ? bound(compiled, joins)
        : { compiled: compiled as CompiledQuery };
    }
    if (isCompiledSql(query))
      return { compiled: CompiledQuery.raw(query.sql, [...query.params]) };
    throw new TypeError(
      `Repo.${fn} expects a query ({ sql, params }, sql\`…\` or a Kysely query), got: ${inspect(query)}`,
    );
  }

  /**
   * Compiles a query of `queries()`. Only what loads its records
   * (`all`, `one`, `oneOrThrow`) and `toSql` compile it with the joins and
   * columns of its join preloads: a count, a subquery or `Repo.query` runs
   * it as written.
   */
  function bound(query: UnboundQuery, joins: Joins): Compiled {
    const { db } = executor;
    const dump = whereParam;
    const of = schemaOfQuery(query);
    if (of === undefined) return { compiled: bindQuery(query, db, dump) };
    const { schema } = of;
    if (of.preload === undefined) {
      return { compiled: bindQuery(query, db, dump), schema };
    }
    const preload = queryPreloads(of.preload);
    const plan =
      joins === "with joins"
        ? planJoins(schema, preload, builderOf(query))
        : undefined;
    return plan === undefined
      ? { compiled: bindQuery(query, db, dump), schema, preload }
      : {
          compiled: bindQuery(query, db, dump, plan.node),
          schema,
          preload,
          joined: plan.joined,
        };
  }

  /** Compiles a query that must not write (Repo.all/one/query). */
  function compileRead(query: unknown, fn: string): CompiledQuery {
    return compileReadWithSchema(query, fn).compiled;
  }

  function compileReadWithSchema(
    query: unknown,
    fn: string,
    joins: Joins = "as written",
  ): Compiled {
    const result = compile(query, fn, joins);
    const write = writeKinds[result.compiled.query.kind];
    if (write !== undefined) {
      throw new TypeError(
        `Repo.${fn} was given a Kysely ${write} query; run writes with Repo.exec`,
      );
    }
    return withLock(result, fn);
  }

  const lockModifiers: ReadonlySet<string> = new Set([
    "ForUpdate",
    "ForNoKeyUpdate",
    "ForShare",
    "ForKeyShare",
    "NoWait",
    "SkipLocked",
  ]);

  /**
   * Checks a query with a row lock (`forUpdate()` and the like). It needs
   * a transaction, which holds the lock. Where there are no row locks
   * (SQLite), it needs an `immediate` one, whose write lock does the same,
   * and runs without the clause.
   */
  function withLock(result: Compiled, fn: string): Compiled {
    const node = result.compiled.query;
    if (!SelectQueryNode.is(node)) return result;
    const kept = (node.endModifiers ?? []).filter(
      (m) => m.modifier === undefined || !lockModifiers.has(m.modifier),
    );
    if (kept.length === (node.endModifiers ?? []).length) return result;
    if (adapter.rowLocks) {
      if (executor.inTransaction) return result;
      throw new Error(
        `Repo.${fn} was given a query with a row lock outside a transaction, ` +
          "where the lock is released as soon as it is taken. Run it inside " +
          "Repo.transact",
      );
    }
    if (executor.transactionMode !== "immediate") {
      throw new Error(
        `Repo.${fn} was given a query with a row lock, which ${adapter.name} ` +
          'does not have. Run it inside Repo.transact with { mode: "immediate" }, ' +
          "which holds the write lock from its start",
      );
    }
    const compiled = executor.db
      .getExecutor()
      .compileQuery({ ...node, endModifiers: kept }, result.compiled.queryId);
    return { ...result, compiled };
  }

  /**
   * Runs a read of `all`, `one` or `oneOrThrow` and loads its rows, with
   * the preload spec of a `from(Schema, { preload })` query, which the
   * caller preloads.
   */
  async function allRows(
    fn: string,
    first: unknown,
    second: unknown,
    hasQuery: boolean,
  ): Promise<{ rows: readonly object[]; sql: string; preload?: Preloads }> {
    if (!isSchema(first)) {
      if (hasQuery) {
        throw new TypeError(
          `Repo.${fn} expects a schema as its first argument when given a query, got: ${inspect(first)}`,
        );
      }
      const { compiled, schema, preload, joined } = compileReadWithSchema(
        first,
        fn,
        "with joins",
      );
      const { rows } = await executor.execute(compiled, schema?.source);
      return {
        rows: schema
          ? records(schema, rows, joined, (row) => loadSelected(schema, row))
          : rows,
        sql: compiled.sql,
        preload,
      };
    }
    const { compiled, preload, joined } = hasQuery
      ? compileReadWithSchema(second, fn, "with joins")
      : {
          compiled: compileQuery(selectSql(first, []), fn),
          preload: undefined,
          joined: undefined,
        };
    const { rows } = await executor.execute(compiled, first.source);
    return {
      rows: records(first, rows, joined, (row) => loadRow(first, row)),
      sql: compiled.sql,
      preload,
    };
  }

  /**
   * The records of the rows of a schema query. The rows of a query with
   * join preloads are merged by primary key, so there can be fewer records
   * than rows.
   */
  function records(
    schema: AnySchema,
    rows: readonly Values[],
    joined: readonly JoinedAssociation[] | undefined,
    root: (row: Values) => object,
  ): readonly object[] {
    return joined === undefined
      ? rows.map(root)
      : hydrate(schema, joined, rows, root, loadSelected);
  }

  /**
   * Preloads the preloads of a `from(Schema, { preload })` query into its
   * records: those its joins have not loaded.
   */
  async function preloaded(
    records: readonly object[],
    preloads: Preloads | undefined,
  ): Promise<readonly object[]> {
    if (preloads === undefined || records.length === 0) return records;
    return (await preloadInto(preloadContext, records, preloads)) as object[];
  }

  /**
   * Loads a row of a `from(Schema)` query, setting the virtual fields it
   * selects (Ecto's `select_merge` into a struct), loaded with their types.
   */
  function loadSelected(schema: AnySchema, row: Values): object {
    const record = loadRow(schema, row) as Record<string, unknown>;
    for (const name of schema.virtualFields) {
      if (!Object.hasOwn(row, name)) continue;
      const { type } = schema.fields[name] as AnyField;
      record[name] = loadTyped(schema, name, type, row[name]);
    }
    return record;
  }

  /** Loads a row of a schema query, checking that no column is missing. */
  function loadRow(schema: AnySchema, row: Values): object {
    const missing = schema.persistedFields.filter(
      (field) => !Object.hasOwn(row, field),
    );
    if (missing.length > 0) {
      const camel = missing.some((field) =>
        Object.hasOwn(
          row,
          field.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase()),
        ),
      );
      throw new SchemaMismatchError(
        schema.source,
        missing,
        camel
          ? "; the row has camelCase keys, and Kysely's CamelCasePlugin is not supported"
          : "",
      );
    }
    return load(schema, row, loader);
  }

  async function all(
    ...args: [unknown] | [unknown, unknown]
  ): Promise<readonly object[]> {
    const { rows, preload: spec } = await allRows(
      "all",
      args[0],
      args[1],
      args.length > 1,
    );
    return preloaded(rows, spec);
  }

  async function oneRow(
    fn: string,
    args: [unknown] | [unknown, unknown],
  ): Promise<{ row: object | null; sql: string }> {
    const {
      rows,
      sql: text,
      preload: spec,
    } = await allRows(fn, args[0], args[1], args.length > 1);
    if (rows.length > 1) throw new MultipleResultsError(text, rows.length);
    const [row = null] = await preloaded(rows, spec);
    return { row, sql: text };
  }

  function found({ row, sql: text }: { row: object | null; sql: string }) {
    if (row === null) throw new NoResultsError(text);
    return row;
  }

  async function query(input: unknown): Promise<QueryResult<object>> {
    const result = await executor.execute(compileRead(input, "query"));
    return {
      rows: [...result.rows],
      count: result.numAffectedRows ?? result.rows.length,
    };
  }

  function toSql(input: unknown): CompiledSql {
    const compiled = isSchema(input)
      ? compileQuery(selectSql(input, []), "toSql")
      : compile(input, "toSql", "with joins").compiled;
    return { sql: compiled.sql, params: [...compiled.parameters] };
  }

  /** A read query as a subquery: its SQL without a trailing semicolon. */
  function subquery(input: unknown, fn: string): CompiledQuery {
    const compiled = compileRead(input, fn);
    return CompiledQuery.raw(compiled.sql.replace(/[\s;]+$/, ""), [
      ...compiled.parameters,
    ]);
  }

  async function exists(input: unknown): Promise<boolean> {
    let compiled: CompiledQuery;
    if (isSchema(input)) {
      const table = adapter.syntax.quoteIdentifier(input.source);
      compiled = CompiledQuery.raw(`SELECT 1 FROM ${table} LIMIT 1`, []);
    } else {
      const { sql: text, parameters } = subquery(input, "exists");
      compiled = CompiledQuery.raw(`SELECT 1 FROM (${text}) AS q LIMIT 1`, [
        ...parameters,
      ]);
    }
    const { rows } = await executor.execute(
      compiled,
      isSchema(input) ? input.source : undefined,
    );
    return rows.length > 0;
  }

  async function aggregate(
    input: unknown,
    op: Aggregate,
    field?: string,
  ): Promise<unknown> {
    if (!AGGREGATES.has(op)) {
      throw new TypeError(
        `unknown aggregate ${inspect(op)}; expected count, avg, sum, min or max`,
      );
    }
    if (op !== "count" && field === undefined)
      throw new TypeError(`Repo.aggregate needs a field for ${op}`);
    const quote = adapter.syntax.quoteIdentifier;
    const expression = `${op}(${field === undefined ? "*" : quote(field)})`;
    let compiled: CompiledQuery;
    let type: Type<unknown> | undefined;
    if (isSchema(input)) {
      if (field !== undefined) type = persistedField(input, field);
      compiled = CompiledQuery.raw(
        `SELECT ${expression} AS ${quote("value")} FROM ${quote(input.source)}`,
        [],
      );
    } else {
      const { sql: text, parameters } = subquery(input, "aggregate");
      compiled = CompiledQuery.raw(
        `SELECT ${expression} AS ${quote("value")} FROM (${text}) AS q`,
        [...parameters],
      );
    }
    const { rows } = await executor.execute(
      compiled,
      isSchema(input) ? input.source : undefined,
    );
    const value = (rows[0] as Values | undefined)?.value ?? null;
    if (op === "count") return Number(adapter.load("integer", value));
    if (value === null || !isSchema(input) || field === undefined) return value;
    if (op === "avg" && type?.type !== "decimal") {
      const number = adapter.load("float", value);
      return typeof number === "string" ? Number(number) : number;
    }
    return loadField(input, field, value);
  }

  /** Runs a write without a changeset; constraint violations are thrown. */
  async function runWrite(
    compiled: CompiledQuery,
    source: string | undefined,
    action = writeKinds[compiled.query.kind] ?? "write",
  ): Promise<ExecuteResult> {
    try {
      return await executor.execute(compiled, source);
    } catch (error) {
      const [violation] = adapter.toConstraints(error);
      if (violation === undefined) throw error;
      throw new ConstraintError(action, violation.type, violation.constraint);
    }
  }

  async function exec(input: unknown): Promise<QueryResult<object>> {
    const result = await runWrite(compileQuery(input, "exec"), undefined);
    return {
      rows: [...result.rows],
      count: result.numAffectedRows ?? result.rows.length,
    };
  }

  // -------------------------------------------------------------------------
  // Bulk writes (insert_all, update_all, delete_all)
  // -------------------------------------------------------------------------

  async function insertAll(
    schema: AnySchema,
    entries: readonly Values[],
    options: InsertAllOptions<AnySchema> = {},
  ): Promise<InsertAllResult<AnySchema>> {
    const returning =
      options.returning === true
        ? [...schema.persistedFields]
        : Array.isArray(options.returning)
          ? options.returning
          : [];
    for (const field of returning) persistedField(schema, field);
    const onConflict = onConflictSql(schema, options);
    if (entries.length === 0) return { count: 0, rows: [] };

    // As Ecto's insert_all, only a primary key ekto generates is filled in.
    const keys = schema.primaryKey.filter((field) =>
      schema.autogenerateFields.includes(field),
    );
    const dumped = entries.map((entry) => {
      const given = Object.entries(entry).filter(
        ([, value]) => value !== undefined,
      );
      for (const field of keys) {
        if (entry[field] !== undefined) continue;
        const { options } = schema.fields[field] as AnyField;
        given.push([field, (options.autogenerate as () => unknown)()]);
      }
      return Object.fromEntries(dumpFields("insertAll", schema, given));
    });
    const header = [...new Set(dumped.flatMap((row) => Object.keys(row)))];
    const rows = dumped.map((row) =>
      header.map((field) => (Object.hasOwn(row, field) ? row[field] : DEFAULT)),
    );
    const query = insertSql(schema.source, header, rows, onConflict, returning);
    const result = await runWrite(
      CompiledQuery.raw(query.sql, [...query.params]),
      schema.source,
      "insert",
    );
    return {
      count: result.numAffectedRows ?? result.rows.length,
      rows: result.rows.map((row) => load(schema, row, loader)),
    };
  }

  /** The `set` and `inc` of `updateAll` and `onConflict`, cast and dumped. */
  function updateEntries(
    schema: AnySchema,
    updates: UpdateAll<AnySchema>,
    action: string,
  ): { values: Entries; increments: Entries } {
    const { set = {}, inc = {}, ...rest } = updates;
    const unknown = Object.keys(rest);
    if (unknown.length > 0) {
      throw new TypeError(
        `unknown update operators ${unknown.join(", ")} in ${action}; use set or inc`,
      );
    }
    const values = dumpFields(
      action,
      schema,
      Object.entries(set).map(([field, value]) => [
        field,
        queryParam(schema, field, value, "update"),
      ]),
    );
    const increments = dumpFields(
      action,
      schema,
      Object.entries(inc).map(([field, value]) => {
        if (typeof value !== "number") {
          throw new TypeError(
            `inc of ${field} in ${action} must be a number, got: ${inspect(value)}`,
          );
        }
        return [field, value];
      }),
    );
    if (values.length + increments.length === 0)
      throw new TypeError(`${action} needs at least one field to update`);
    return { values, increments };
  }

  async function updateAll(
    schema: AnySchema,
    updates: UpdateAll<AnySchema>,
    refine: (query: never) => Compilable<unknown> = (q) => q,
  ): Promise<{ count: number; rows: object[] }> {
    const { values, increments } = updateEntries(schema, updates, "updateAll");

    // biome-ignore lint/suspicious/noExplicitAny: built for any table
    const builder = (executor.db as Kysely<any>)
      .updateTable(schema.source)
      .withPlugin(schemaParamsPlugin(schema, whereParam))
      // biome-ignore lint/suspicious/noExplicitAny: Kysely's expression builder
      .set((eb: any) => ({
        ...Object.fromEntries(values),
        ...Object.fromEntries(
          increments.map(([field, n]) => [field, eb(field, "+", n)]),
        ),
      }));
    const result = await runWrite(
      compileQuery(refine(builder as never), "updateAll"),
      schema.source,
    );
    return writeAllResult(schema, result);
  }

  function writeAllResult(
    schema: AnySchema,
    result: ExecuteResult,
  ): { count: number; rows: object[] } {
    return {
      count: result.numAffectedRows ?? result.rows.length,
      rows: result.rows.map((row) => load(schema, row, loader)),
    };
  }

  async function deleteAll(
    schema: AnySchema,
    refine: (query: never) => Compilable<unknown> = (q) => q,
  ): Promise<{ count: number; rows: object[] }> {
    // biome-ignore lint/suspicious/noExplicitAny: built for any table
    const builder = (executor.db as Kysely<any>)
      .deleteFrom(schema.source)
      .withPlugin(schemaParamsPlugin(schema, whereParam));
    const result = await runWrite(
      compileQuery(refine(builder as never), "deleteAll"),
      schema.source,
    );
    return writeAllResult(schema, result);
  }

  // -------------------------------------------------------------------------
  // Transactions and Multi
  // -------------------------------------------------------------------------

  async function transact(
    input: unknown,
    options: TransactOptions = {},
  ): Promise<unknown> {
    const { mode } = options;
    if (mode !== undefined) checkTransactionMode(mode);
    if (input instanceof Multi) return transactMulti(input, mode);
    if (typeof input !== "function") {
      throw new TypeError(
        `Repo.transact expects a function or a Multi, got: ${inspect(input)}`,
      );
    }
    return executor.transaction(
      async (child) => {
        const result: unknown = await input(bind(adapter, child).repo);
        if (!isResult(result)) {
          throw new TypeError(
            "expected the function given to Repo.transact to return " +
              `{ ok: true, … } or { ok: false, … }, got: ${inspect(result)}`,
          );
        }
        return result;
      },
      (result) => result.ok,
      mode,
      { rolledBack: () => ({ ok: false, error: "rollback" }) },
    );
  }

  async function transactMulti(
    multi: Multi,
    mode: TransactionMode | undefined,
  ): Promise<MultiResult<Record<string, unknown>>> {
    const operations = multi.toList();
    const invalid = invalidChangeset(operations);
    if (invalid) return { ...invalid, changesSoFar: {} };
    return executor.transaction(
      (child) => runOperations(bind(adapter, child).repo, operations, {}),
      (result) => result.ok,
      mode,
      {
        rolledBack: () => ({
          ok: false,
          step: "",
          error: "rollback",
          changesSoFar: {},
        }),
      },
    );
  }

  /** A changeset given to the Multi that is invalid before anything runs. */
  function invalidChangeset(
    operations: readonly (readonly [string | undefined, Operation])[],
  ): { ok: false; step: string; error: AnyChangeset } | undefined {
    for (const [name, operation] of operations) {
      if (
        operation.kind === "changeset" &&
        isChangeset(operation.input) &&
        !operation.input.valid
      ) {
        const error = putRepoAndAction(
          operation.input,
          operation.input.action ?? "insert",
        );
        return { ok: false, step: name ?? "", error };
      }
    }
    return undefined;
  }

  async function runOperations(
    tx: Repo,
    operations: readonly (readonly [string | undefined, Operation])[],
    initial: Record<string, unknown>,
  ): Promise<MultiResult<Record<string, unknown>>> {
    const changes: Record<string, unknown> = { ...initial };
    const fail = (step: string, error: unknown) =>
      ({ ok: false, step, error, changesSoFar: { ...changes } }) as const;

    for (const [name = "", operation] of operations) {
      switch (operation.kind) {
        case "changeset": {
          const input =
            typeof operation.input === "function"
              ? operation.input(changes)
              : operation.input;
          const options = operation.options as never;
          const result = await (operation.action === "insert"
            ? tx.insert(input, options)
            : operation.action === "update"
              ? tx.update(input as AnyChangeset, options)
              : operation.action === "delete"
                ? tx.delete(input, options)
                : tx.insertOrUpdate(input as AnyChangeset, options));
          if (!result.ok) return fail(name, result.changeset);
          changes[name] = result.value;
          break;
        }
        case "insertAll": {
          const entries =
            typeof operation.entries === "function"
              ? operation.entries(changes)
              : operation.entries;
          changes[name] = await tx.insertAll(
            operation.schema,
            entries as never,
            operation.options,
          );
          break;
        }
        case "updateAll": {
          const { refine } = operation;
          changes[name] = await tx.updateAll(
            operation.schema,
            operation.updates,
            refine && ((query) => refine(query as never, changes)),
          );
          break;
        }
        case "deleteAll": {
          const { refine } = operation;
          changes[name] = await tx.deleteAll(
            operation.schema,
            refine && ((query) => refine(query as never, changes)),
          );
          break;
        }
        case "run": {
          const result: unknown = await operation.fn(tx, changes);
          if (!isResult(result) || !("value" in result || "error" in result)) {
            throw new TypeError(
              `expected the Multi function named ${JSON.stringify(name)} to return ` +
                `{ ok: true, value } or { ok: false, error }, got: ${inspect(result)}`,
            );
          }
          if (!result.ok)
            return fail(name, (result as { error: unknown }).error);
          changes[name] = (result as { value: unknown }).value;
          break;
        }
        case "read": {
          const args =
            typeof operation.args === "function"
              ? operation.args(changes)
              : operation.args;
          changes[name] = await (
            tx[operation.fn] as (...args: unknown[]) => Promise<unknown>
          )(...args);
          break;
        }
        case "put":
          changes[name] = operation.value;
          break;
        case "error":
          return fail(name, operation.value);
        case "merge": {
          const merged: unknown = await operation.fn(changes);
          if (!(merged instanceof Multi)) {
            throw new TypeError(
              `expected the function given to Multi.merge to return a Multi, got: ${inspect(merged)}`,
            );
          }
          const nested = merged.toList();
          const duplicates = nested.filter(
            ([n]) => n !== undefined && Object.hasOwn(changes, n),
          );
          if (duplicates.length > 0) {
            throw new TypeError(
              `the Multi given to merge has operations named ${duplicates
                .map(([n]) => JSON.stringify(n))
                .join(", ")} already`,
            );
          }
          const invalid = invalidChangeset(nested);
          if (invalid) return { ...invalid, changesSoFar: { ...changes } };
          const result = await runOperations(tx, nested, changes);
          if (!result.ok) return result;
          Object.assign(changes, result.value);
          break;
        }
      }
    }
    return { ok: true, value: changes };
  }

  const preloadContext: PreloadContext = {
    get parallel() {
      return !executor.inTransaction;
    },
    get db() {
      // biome-ignore lint/suspicious/noExplicitAny: preload queries are built dynamically
      return executor.db as Kysely<any>;
    },
    arrayParameters: adapter.arrayParameters ?? false,
    maxParameters: adapter.maxParameters,
    rows: async (query, source) =>
      (await executor.execute(compileRead(query, "preload"), source)).rows,
    loadRow: loadSelected,
    loadField,
    param: (schema, field, value) =>
      dumpFields("query", schema, [
        [field, queryParam(schema, field, value, "preload")],
      ])[0]?.[1],
  };

  const repo: Repo<DB> = {
    adapter,
    config: executor.context.config as ResolvedRepoConfig,
    stop: executor.context.stop,
    get kysely() {
      return executor.db;
    },
    get inTransaction() {
      return executor.inTransaction;
    },
    insert: insert as Repo["insert"],
    insertOrThrow: ((input: object, options?: InsertOptions<object>) =>
      orThrow("insert", insert(input, options))) as Repo["insertOrThrow"],
    update: update as Repo["update"],
    updateOrThrow: ((
      changeset: AnyChangeset,
      options?: UpdateOptions<object>,
    ) =>
      orThrow("update", update(changeset, options))) as Repo["updateOrThrow"],
    insertOrUpdate: insertOrUpdate as Repo["insertOrUpdate"],
    insertOrUpdateOrThrow: ((
      changeset: AnyChangeset,
      options?: InsertOptions<object> & UpdateOptions<object>,
    ) =>
      orThrow(
        getMeta(changeset.data)?.state === "loaded" ? "update" : "insert",
        insertOrUpdate(changeset, options),
      )) as Repo["insertOrUpdateOrThrow"],
    delete: remove as Repo["delete"],
    deleteOrThrow: ((input: object, options?: DeleteOptions<object>) =>
      orThrow("delete", remove(input, options))) as Repo["deleteOrThrow"],
    get: (async (source: unknown, id: unknown) =>
      isSchema(source)
        ? one(source, getQuery(source, id))
        : (await getFrom("get", source, (schema) => idClause(schema, id)))
            .row) as Repo["get"],
    getOrThrow: (async (source: unknown, id: unknown) =>
      isSchema(source)
        ? oneOrThrow(source, getQuery(source, id))
        : found(
            await getFrom("getOrThrow", source, (schema) =>
              idClause(schema, id),
            ),
          )) as Repo["getOrThrow"],
    getBy: (async (source: unknown, clauses: Values) =>
      isSchema(source)
        ? one(source, getByQuery(source, clauses))
        : (await getFrom("getBy", source, () => clauses)).row) as Repo["getBy"],
    getByOrThrow: (async (source: unknown, clauses: Values) =>
      isSchema(source)
        ? oneOrThrow(source, getByQuery(source, clauses))
        : found(
            await getFrom("getByOrThrow", source, () => clauses),
          )) as Repo["getByOrThrow"],
    all: all as Repo["all"],
    one: (async (...args: [unknown] | [unknown, unknown]) =>
      (await oneRow("one", args)).row) as Repo["one"],
    oneOrThrow: (async (...args: [unknown] | [unknown, unknown]) =>
      found(await oneRow("oneOrThrow", args))) as Repo["oneOrThrow"],
    exists: exists as Repo["exists"],
    aggregate: aggregate as Repo["aggregate"],
    query: query as Repo["query"],
    exec: exec as Repo["exec"],
    toSql: toSql as Repo["toSql"],
    insertAll: insertAll as Repo["insertAll"],
    updateAll: updateAll as Repo["updateAll"],
    deleteAll: deleteAll as Repo["deleteAll"],
    transact: transact as Repo["transact"],
    preload: ((input: unknown, spec: unknown, options?: PreloadOptions) =>
      preload(preloadContext, input, spec, options)) as Repo["preload"],
    assoc: ((input: unknown, name: string | readonly string[]) =>
      assocQuery(preloadContext, input, name)) as unknown as Repo<DB>["assoc"],
    load: ((schema: AnySchema, row: Values) =>
      load(schema, row, loader)) as Repo["load"],
  };
  executors.set(repo, executor);
  return { repo: Object.freeze(repo), applyWrite };
}

/** Whether `value` is a result: an object with a boolean `ok`. */
function isResult(value: unknown): value is { readonly ok: boolean } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { ok?: unknown }).ok === "boolean"
  );
}

/** Kysely's own `sql` tag, which compiles with a Kysely instance. */
function isRawBuilder(value: unknown): value is RawBuilder<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { isRawBuilder?: unknown }).isRawBuilder === true
  );
}

function constraintMatches(declared: Constraint, name: string | null): boolean {
  if (name === null) return false;
  const { constraint, match } = declared;
  if (constraint instanceof RegExp) return constraint.test(name);
  if (match === "suffix") return name.endsWith(constraint);
  if (match === "prefix") return name.startsWith(constraint);
  return name === constraint;
}

function pick(
  values: Values,
  keys: readonly string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(values, key)) result[key] = values[key];
  }
  return result;
}
