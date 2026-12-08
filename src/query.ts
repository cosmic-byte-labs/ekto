/**
 * Queries that belong to no Repo, as in Ecto, where a query is data and the
 * Repo runs it. `queries<DB>()` gives the query builders of a database:
 *
 * ```ts
 * export const { from, kysely } = queries<DB>();
 *
 * const posts = await repo.all(
 *   from(Post).where("author", "=", "José").orderBy("published_at", "desc"),
 * );
 * ```
 *
 * The queries are Kysely's builders on a Kysely instance without a
 * database: they compile and run only when given to a Repo, with the
 * Repo's dialect and plugins, in its transaction or test sandbox.
 */

import { inspect } from "node:util";
import {
  type AliasNode,
  type ColumnNode,
  type CompiledQuery,
  createQueryId,
  createSelectQueryBuilder,
  type DatabaseIntrospector,
  type Dialect,
  type IdentifierNode,
  Kysely,
  type OperationNode,
  PostgresAdapter,
  type QueryCompiler,
  type QueryCreator,
  type QueryId,
  type ReferenceNode,
  type RootOperationNode,
  type Selectable,
  type SelectionNode,
  type SelectQueryBuilder,
  type SelectQueryNode,
} from "kysely";
import type { PreloadedFields, PreloadSpec } from "./association.ts";
import { checkPreloadSpec } from "./preloader.ts";
import { type AnySchema, type Infer, isSchema } from "./schema.ts";

/** The message of running or printing a query without a Repo. */
const NO_DATABASE =
  "this query has no database of its own: run it with a Repo, e.g. repo.all(query)";

const unbound: unique symbol = Symbol("ekto.unboundQuery");

/**
 * What a query of `queries()` compiles to by itself: its operation node and
 * query id, without SQL, which the Repo running it compiles.
 */
export interface UnboundQuery {
  readonly query: RootOperationNode;
  readonly queryId: QueryId;
  readonly parameters: readonly unknown[];
  readonly sql: string;
  readonly [unbound]: true;
}

/** Whether `value` is what a query of `queries()` compiles to by itself. */
export function isUnboundQuery(value: unknown): value is UnboundQuery {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { [unbound]?: unknown })[unbound] === true
  );
}

const noDatabase = (): never => {
  throw new Error(NO_DATABASE);
};

const compiler: QueryCompiler = {
  compileQuery: (node: RootOperationNode, queryId: QueryId) =>
    Object.freeze({
      query: node,
      queryId,
      parameters: Object.freeze([]),
      get sql(): string {
        return noDatabase();
      },
      [unbound]: true,
    }) as unknown as CompiledQuery,
};

const introspector: DatabaseIntrospector = {
  getSchemas: async () => noDatabase(),
  getTables: async () => noDatabase(),
};

/**
 * A dialect without a database: queries compile to their operation node,
 * and running one throws.
 */
const unboundDialect: Dialect = {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => ({
    init: async () => {},
    acquireConnection: async () => noDatabase(),
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  }),
  createIntrospector: () => introspector,
  createQueryCompiler: () => compiler,
};

declare const schemaBrand: unique symbol;

/**
 * Marks the row type of a `from(Schema)` query, so that `Repo.all` knows
 * its rows are records of the schema, with the associations of `P`
 * preloaded (`from(Schema, { preload })`). It exists only in types.
 */
export type SchemaRow<S extends AnySchema, P = never> = {
  readonly [schemaBrand]: { readonly schema: S; readonly preload: P };
};

/**
 * The record of a row marked `SchemaRow<S, P>`: the schema's record with
 * the associations of `P` loaded.
 */
export type SchemaRecord<S extends AnySchema, P> = Infer<S> &
  PreloadedFields<S, P>;

/** `R` without the `SchemaRow` mark. */
export type Unmarked<R> =
  R extends SchemaRow<AnySchema, unknown>
    ? { [K in keyof R as K extends typeof schemaBrand ? never : K]: R[K] }
    : R;

/**
 * Type check of a query given to a Repo: when it is a `from(Schema)` query,
 * the columns it selects besides the table's must be fields of the schema
 * (virtual fields), as `Repo.all` checks when it runs the query. It is
 * `unknown` when the query passes, and otherwise an object type naming the
 * columns, which the query lacks.
 */
export type CheckSelection<Q> =
  // biome-ignore lint/suspicious/noExplicitAny: any table
  Q extends SelectQueryBuilder<infer QDB, any, infer O>
    ? 0 extends 1 & O
      ? unknown
      : [O] extends [SchemaRow<infer S extends AnySchema, unknown>]
        ? NotFields<
            Exclude<
              Extract<keyof O, string>,
              keyof S["fields"] | keyof Selectable<QDB[TableOf<QDB, S>]>
            >
          >
        : unknown
    : unknown;

/** The error of `CheckSelection`, naming the columns that are not fields. */
export type NotFields<C> = [C] extends [never]
  ? unknown
  : {
      readonly "from(Schema) selects columns that are not fields of its schema": C;
    };

/** The table of a schema in `DB`. */
type TableOf<DB, S extends AnySchema> = S["source"] & keyof DB & string;

/**
 * The query `from(Schema)` returns: a Kysely select of the schema's
 * persisted columns from its table, whose rows `Repo.all` loads as records,
 * with the associations of `P` preloaded.
 */
export type FromQuery<DB, S extends AnySchema, P = never> = SelectQueryBuilder<
  DB,
  TableOf<DB, S>,
  Selectable<DB[TableOf<DB, S>]> & SchemaRow<S, P>
>;

/** The options of `from(Schema, options)`. */
export interface FromOptions<P> {
  /**
   * Associations to preload into the records when a Repo loads them (Ecto's
   * `preload` in a query), as in `Repo.preload`: one query per association,
   * after the query, in its transaction.
   */
  readonly preload: P;
}

/**
 * The query `Repo.assoc` returns for the related schema `R`: a `from(R)`
 * query, filtered to the associated records.
 */
export type AssocQuery<DB, R> = R extends AnySchema ? FromQuery<DB, R> : never;

/** Kysely's `selectFrom` of `DB`. */
type SelectFromOf<DB> = QueryCreator<DB>["selectFrom"];

/**
 * The `from` of `queries<DB>()`. Given a table instead of a schema, it is
 * Kysely's `selectFrom`: a query of plain rows, selecting nothing yet, from
 * a table (`"posts"`, `"posts as p"`), tables or a subquery.
 *
 * ```ts
 * const counts = await repo.all(
 *   from("posts")
 *     .select(["category", (eb) => eb.fn.countAll().as("count")])
 *     .groupBy("category"),
 * );
 * ```
 */
export interface From<DB> extends SelectFromOf<DB> {
  /**
   * A query of a schema's records (Ecto's `from p in Post`): a Kysely
   * select of the schema's persisted columns, qualified with its table so
   * that joins do not clash. `Repo.all`, `one` and `oneOrThrow` load its
   * rows as records, unless its selection was cleared (`clearSelect()`),
   * which makes it a query of plain rows.
   *
   * Like Ecto's `select_merge` into a struct, it may select more columns
   * only for the schema's fields: a column named after a field overrides
   * it, and one named after a virtual field sets it, loaded with the
   * field's type. Any other column fails type checking where the query is
   * given to a Repo, and running or printing the query throws when it
   * selects one, or `*`.
   *
   * Its associations given as `preload` are preloaded into the records
   * when `Repo.all`, `one` or `oneOrThrow` loads them, as by `Repo.preload`
   * (Ecto's `preload` in a query):
   *
   * ```ts
   * const posts = await repo.all(from(Post).where("title", "like", "Ecto%"));
   * const withAuthors = await repo.all(from(Post, { preload: "author" }));
   * ```
   */
  <S extends AnySchema & { readonly source: keyof DB & string }>(
    schema: S,
  ): FromQuery<DB, S>;
  <
    S extends AnySchema & { readonly source: keyof DB & string },
    const P extends PreloadSpec<S, DB>,
  >(
    schema: S,
    options: FromOptions<P>,
  ): FromQuery<DB, S, P>;
}

/** The query builders of a database, made by `queries<DB>()`. */
export interface Queries<DB> {
  /**
   * A query of a schema's records, `from(Post)`, or of a table,
   * `from("posts")` (Kysely's `selectFrom`). See {@link From}.
   */
  readonly from: From<DB>;
  /**
   * A Kysely instance without a database, for queries that do not start
   * with a select: writes (`kysely.deleteFrom(…)`, run with `repo.exec`),
   * `with` (CTEs) and the like. Its queries run only when given to a Repo;
   * their `execute()` throws.
   */
  readonly kysely: Kysely<DB>;
}

/**
 * The schema, original selections and preloads of each `from(Schema)`
 * query, by query id.
 */
const schemaQueries = new WeakMap<
  QueryId,
  {
    readonly schema: AnySchema;
    readonly selections: readonly OperationNode[];
    readonly preload: unknown;
  }
>();

/**
 * The query builders of the database `DB` (the Kysely database type, e.g.
 * `KyselyDB` of `ekto/postgres`): `from` and a Kysely instance without a
 * database, `kysely`. Define them once, beside the Repo:
 *
 * ```ts
 * export const repo = createRepo<DB>({ adapter: postgres(), url: process.env.DATABASE_URL });
 * export const { from, kysely } = queries<DB>();
 * ```
 *
 * Their queries belong to no Repo: give them to one to run them, e.g.
 * `repo.all(from(Post))`. Each Repo compiles them with its own dialect and
 * plugins, in its transaction or test sandbox.
 */
export function queries<DB>(): Queries<DB> {
  const kysely = new Kysely<DB>({ dialect: unboundDialect });
  // biome-ignore lint/suspicious/noExplicitAny: built for any table
  const db = kysely as Kysely<any>;
  function from(source: unknown, options?: unknown): unknown {
    if (isSchema(source)) return schemaQuery(source, fromPreload(options));
    if (
      source === null ||
      (typeof source !== "string" && typeof source !== "object")
    ) {
      throw new TypeError(
        `from expects a schema or a table, got: ${String(source)}`,
      );
    }
    return db.selectFrom(source as string);
  }
  return Object.freeze({ from: from as From<DB>, kysely });
}

/** The preload spec of `from(Schema, options)`, checked. */
function fromPreload(options: unknown): unknown {
  if (options === undefined) return undefined;
  if (typeof options !== "object" || options === null) {
    throw new TypeError(
      `from expects options as an object, got: ${String(options)}`,
    );
  }
  for (const key of Object.keys(options)) {
    if (key !== "preload") throw new TypeError(`unknown from option ${key}`);
  }
  const { preload } = options as { preload?: unknown };
  if (preload !== undefined) checkPreloadSpec(preload);
  return preload;
}

/** The Kysely instance without a database of the queries ekto builds itself. */
// biome-ignore lint/suspicious/noExplicitAny: built for any table
const unboundDb = new Kysely<any>({ dialect: unboundDialect });

/**
 * `from(schema)`: a query without a database of the schema's persisted
 * columns, qualified with its table, whose rows a Repo loads as records.
 */
export function schemaQuery(
  schema: AnySchema,
  preload?: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: a query of any table
): SelectQueryBuilder<any, any, any> {
  const table = schema.source;
  const builder = unboundDb
    .selectFrom(table)
    .select(schema.persistedFields.map((field) => `${table}.${field}`));
  const compiled = builder.compile() as unknown as UnboundQuery;
  schemaQueries.set(compiled.queryId, {
    schema,
    selections: (compiled.query as SelectQueryNode).selections ?? [],
    preload,
  });
  return builder;
}

// biome-ignore lint/suspicious/noExplicitAny: a query of any table
type AnySelect = SelectQueryBuilder<any, any, any>;

/** The schema of a `from(Schema)` query type, or never for another query. */
export type SchemaOfQuery<Q> =
  // biome-ignore lint/suspicious/noExplicitAny: any table
  Q extends SelectQueryBuilder<any, any, infer O>
    ? [O] extends [SchemaRow<infer S extends AnySchema, unknown>]
      ? S
      : never
    : never;

/** The tables a query type can refer to. */
type TablesOfQuery<Q> =
  // biome-ignore lint/suspicious/noExplicitAny: any database
  Q extends SelectQueryBuilder<any, infer TB, any> ? TB : never;

/** The database type of a query type. */
export type DatabaseOfQuery<Q> =
  // biome-ignore lint/suspicious/noExplicitAny: any table
  Q extends SelectQueryBuilder<infer DB, any, any> ? DB : never;

/**
 * The type of the `from(Schema)` query `Q` after `preload(spec)`: its
 * records have the associations of `P` loaded too, beside those of its
 * earlier preloads.
 */
export type WithPreload<Q, P> =
  // biome-ignore lint/suspicious/noExplicitAny: any table
  Q extends SelectQueryBuilder<infer DB, any, infer O>
    ? [O] extends [SchemaRow<infer S extends AnySchema, infer P0>]
      ? SelectQueryBuilder<
          DB,
          TablesOfQuery<Q> & keyof DB,
          Unmarked<O> &
            SchemaRow<S, [P0] extends [never] ? P : readonly [P0, P]>
        >
      : never
    : never;

/**
 * Adds associations to preload to a `from(Schema)` query (Ecto's `preload`
 * in a query pipeline), as `from(Schema, { preload })` gives them at its
 * start. Use it with Kysely's `$call`, or give it the query:
 *
 * ```ts
 * const posts = from(Post).where("status", "=", "published");
 * const withAuthors = posts.$call(preload("author"));
 * const withComments = preload(withAuthors, { comments: "author" });
 * ```
 *
 * It returns a new query and leaves the given one as it was. The specs of
 * several calls are merged as the entries of one spec are: an association
 * given twice is preloaded once, with the nested preloads of both, and
 * giving it two different query refinements throws.
 *
 * The query must be one of a schema's records: `from(Schema)`, or
 * `Repo.assoc`, refined or not, with its selection kept.
 */
export function preload<
  Q extends AnySelect,
  const P extends PreloadSpec<SchemaOfQuery<Q>, DatabaseOfQuery<Q>>,
>(query: Q, spec: P): WithPreload<Q, P>;
export function preload<
  Q extends AnySelect,
  const P extends PreloadSpec<SchemaOfQuery<Q>, DatabaseOfQuery<Q>>,
>(spec: P): (query: Q) => WithPreload<Q, P>;
export function preload(...args: [unknown, unknown] | [unknown]): unknown {
  if (args.length === 1) {
    const [spec] = args;
    checkPreloadSpec(spec);
    return (query: unknown) => addPreload(query, spec);
  }
  return addPreload(args[0], args[1]);
}

function addPreload(query: unknown, spec: unknown): AnySelect {
  const compiled =
    typeof query === "object" &&
    query !== null &&
    typeof (query as { compile?: unknown }).compile === "function"
      ? (query as AnySelect).compile()
      : undefined;
  // A query whose selection was cleared is no longer one of the schema, and
  // one that selects columns that are not fields throws here.
  const remembered =
    isUnboundQuery(compiled) && schemaOfQuery(compiled) !== undefined
      ? schemaQueries.get(compiled.queryId)
      : undefined;
  if (!isUnboundQuery(compiled) || remembered === undefined) {
    throw new TypeError(
      `preload expects a from(Schema) query, got: ${inspect(query, { depth: 0 })}`,
    );
  }
  const merged =
    remembered.preload === undefined ? spec : [remembered.preload, spec];
  checkPreloadSpec(merged);
  // Queries forked from one `from(Schema)` share its query id, so the
  // preload goes to a query with an id of its own: the given query and its
  // other forks keep theirs.
  const queryId = createQueryId();
  schemaQueries.set(queryId, { ...remembered, preload: merged });
  return createSelectQueryBuilder({
    queryId,
    queryNode: compiled.query as SelectQueryNode,
    executor: unboundDb.getExecutor(),
  });
}

/**
 * The schema of a `from(Schema)` query, when its selection still begins
 * with the schema's columns (not after `clearSelect()`). As with Ecto's
 * `select_merge` into a struct, the columns it selects besides must be
 * fields of the schema: a column of a field overrides it and a column of a
 * virtual field sets it. Any other column throws, and so does `*` or
 * `table.*`, whose columns are not known. Its `preload` is given with it;
 * clearing the selection of a query that preloads throws, as its rows are
 * no longer records to preload into.
 */
export function schemaOfQuery(
  query: UnboundQuery,
): { readonly schema: AnySchema; readonly preload: unknown } | undefined {
  const remembered = schemaQueries.get(query.queryId);
  if (remembered === undefined) return undefined;
  const selections = (query.query as SelectQueryNode).selections ?? [];
  const kept = remembered.selections.every((s, i) => selections[i] === s);
  const { schema, preload } = remembered;
  if (!kept) {
    if (preload === undefined) return undefined;
    throw new TypeError(
      `from(${schema.source}) preloads associations, but its selection was cleared: ` +
        "only a query of the schema's records can preload",
    );
  }
  for (const selection of selections.slice(remembered.selections.length)) {
    const name = selectedName(selection);
    if (name === undefined || !Object.hasOwn(schema.fields, name)) {
      throw new TypeError(
        `from(${schema.source}) selects ${name ?? selectedAll(selection)}, which is not a field of its schema: ` +
          "a query of a schema's records can select only its fields (Ecto's select_merge)",
      );
    }
  }
  return { schema, preload };
}

/**
 * The name of the column a selection gives, or undefined for `*` and
 * `table.*`.
 */
function selectedName(node: OperationNode): string | undefined {
  const selection = (node as SelectionNode).selection;
  switch (selection.kind) {
    case "AliasNode": {
      const alias = (selection as AliasNode).alias;
      return alias.kind === "IdentifierNode"
        ? (alias as IdentifierNode).name
        : undefined;
    }
    case "ColumnNode":
      return (selection as ColumnNode).column.name;
    case "ReferenceNode": {
      const column = (selection as ReferenceNode).column;
      return column.kind === "ColumnNode"
        ? (column as ColumnNode).column.name
        : undefined;
    }
    default:
      return undefined;
  }
}

/** `*` or `table.*`, for a selection of all columns. */
function selectedAll(node: OperationNode): string {
  const selection = (node as SelectionNode).selection;
  const table =
    selection.kind === "ReferenceNode"
      ? (selection as ReferenceNode).table?.table.identifier.name
      : undefined;
  return table === undefined ? "*" : `${table}.*`;
}

/**
 * Compiles a query of `queries()` with `db`, a Repo's Kysely instance, so
 * that its dialect and plugins apply.
 */
export function bindQuery(
  query: UnboundQuery,
  // biome-ignore lint/suspicious/noExplicitAny: any database
  db: Kysely<any>,
): CompiledQuery {
  const executor = db.getExecutor();
  return executor.compileQuery(
    executor.transformQuery(query.query, query.queryId),
    query.queryId,
  );
}
