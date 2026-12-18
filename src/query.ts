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
  type SelectQueryBuilderWithInnerJoin,
  type SelectQueryBuilderWithLeftJoin,
  type SelectQueryNode,
  type TableExpression,
} from "kysely";
import { assocJoin, type DumpParam, resolveParams } from "./assoc-join.ts";
import {
  type AssociationName,
  directAssociation,
  type PreloadedFields,
  type QueryPreloadSpec,
  type RelatedSchema,
} from "./association.ts";
import { checkPreloadSpec } from "./preloader.ts";
import { type AnySchema, type Infer, isSchemaOfTable } from "./schema.ts";
import { dumpSchemaParams } from "./schema-params.ts";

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
    const P extends QueryPreloadSpec<S, DB>,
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
    if (isSchemaOfTable(source, "query"))
      return schemaQuery(source, fromPreload(options));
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
 * A preload spec whose query is not known yet: that of a `preload(spec)`
 * kept in a variable. It is checked when it is given a query.
 */
export type UncheckedPreloadSpec =
  | string
  | readonly UncheckedPreloadSpec[]
  | { readonly [name: string]: unknown };

/**
 * What `preload(spec)` returns where no query is in sight, as when it is
 * kept in a variable: a function for any `from(Schema)` query whose schema
 * has the associations of `P`. The spec is checked against each query it
 * is given, and the records are typed as by `preload(query, spec)`.
 */
export type StoredPreload<P> = <Q extends AnySelect>(
  query: Q &
    ([P] extends [
      QueryPreloadSpec<
        SchemaOfQuery<Q>,
        DatabaseOfQuery<Q>,
        TablesOfQuery<Q> & string
      >,
    ]
      ? unknown
      : PreloadDoesNotFit<P>),
) => WithPreload<Q, P>;

/** Why a query was not accepted by a stored `preload(spec)`. */
export interface PreloadDoesNotFit<P> {
  readonly "the schema of this query does not have the associations of the preload": P;
}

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
 *
 * `preload(spec)` can be kept and given to several queries. Its spec is
 * then checked against each query it is given:
 *
 * ```ts
 * const withAuthor = preload("author");
 * const posts = await repo.all(from(Post).$call(withAuthor));
 * const comments = await repo.all(from(Comment).$call(withAuthor));
 * ```
 *
 * A function in such a spec has no query to take the type of its
 * parameter from: write the type, or write the `preload` where it is used.
 */
export function preload<
  Q extends AnySelect,
  const P extends QueryPreloadSpec<
    SchemaOfQuery<Q>,
    DatabaseOfQuery<Q>,
    TablesOfQuery<Q> & string
  >,
>(query: Q, spec: P): WithPreload<Q, P>;
export function preload<
  const P extends [Q] extends [never]
    ? UncheckedPreloadSpec
    : QueryPreloadSpec<
        SchemaOfQuery<Q>,
        DatabaseOfQuery<Q>,
        TablesOfQuery<Q> & string
      >,
  Q extends AnySelect = never,
>(
  spec: P,
): [Q] extends [never] ? StoredPreload<P> : (query: Q) => WithPreload<Q, P>;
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

/** The options of `joinAssoc`. */
export interface JoinAssocOptions<
  T extends "inner" | "left" = "inner" | "left",
  A extends string = string,
> {
  /** The kind of join. Defaults to `"inner"`. */
  readonly type?: T;
  /**
   * The alias of the related table in the query. Defaults to the table's
   * name; an association of a schema with itself needs one.
   */
  readonly as?: A;
}

/** The table expression of the join of `joinAssoc`. */
type AssocTable<DB, R, A> = R extends AnySchema
  ? [A] extends [never]
    ? R["source"] & keyof DB & string
    : `${R["source"] & keyof DB & string} as ${A & string}`
  : never;

/**
 * The type of the `from(Schema)` query `Q` after `joinAssoc`: Kysely's
 * type of the query with the related table joined, under its alias when
 * one is given. A left join makes its columns nullable.
 */
export type WithAssocJoin<Q, N, T, A> =
  // biome-ignore lint/suspicious/noExplicitAny: any table
  Q extends SelectQueryBuilder<infer DB, any, infer O>
    ? AssocTable<
        DB,
        RelatedSchema<SchemaOfQuery<Q>, N>,
        A
      > extends infer TE extends TableExpression<
        DB,
        TablesOfQuery<Q> & keyof DB
      >
      ? [T] extends ["inner"]
        ? SelectQueryBuilderWithInnerJoin<
            DB,
            TablesOfQuery<Q> & keyof DB,
            O,
            TE
          >
        : SelectQueryBuilderWithLeftJoin<DB, TablesOfQuery<Q> & keyof DB, O, TE>
      : never
    : never;

/**
 * The names of the associations `joinAssoc` can join to the query `Q`:
 * those of its schema, or any name when the query is untyped.
 */
export type AssociationOfQuery<Q> =
  // biome-ignore lint/suspicious/noExplicitAny: any table
  Q extends SelectQueryBuilder<any, any, infer O>
    ? 0 extends 1 & O
      ? string
      : [SchemaOfQuery<Q>] extends [never]
        ? never
        : AssociationName<SchemaOfQuery<Q>>
    : never;

/**
 * Joins an association of a `from(Schema)` query's schema (Ecto's
 * `join: c in assoc(p, :comments)`): the related table, on the
 * association's keys. Use it with Kysely's `$call`, or give it the query:
 *
 * ```ts
 * const posts = from(Post)
 *   .$call(joinAssoc("author", { as: "a" }))
 *   .where("a.name", "=", "José");
 * const commented = joinAssoc(from(Post), "comments").where("comments.approved", "=", true);
 * ```
 *
 * The conditions of the association's `where` are part of the join's `ON`,
 * so a left join keeps the records without a match. The join is inner
 * unless `type` is `"left"`.
 *
 * A many-to-many association joins its join table too, under an alias of
 * its own, with the same kind of join (as Ecto does). A left join thus
 * gives a row without a related record for each row of the join table
 * whose record the association's `where` excludes.
 *
 * It joins and nothing more: the records of the query have no association
 * loaded. As with any join to many rows, each record comes once per
 * matching row.
 */
export function joinAssoc<
  Q extends AnySelect,
  N extends AssociationOfQuery<Q>,
  T extends "inner" | "left" = "inner",
  const A extends string = never,
>(
  query: Q,
  name: N,
  options?: JoinAssocOptions<T, A>,
): WithAssocJoin<Q, N, T, A>;
export function joinAssoc<
  Q extends AnySelect,
  N extends AssociationOfQuery<Q>,
  T extends "inner" | "left" = "inner",
  const A extends string = never,
>(
  name: N,
  options?: JoinAssocOptions<T, A>,
): (query: Q) => WithAssocJoin<Q, N, T, A>;
export function joinAssoc(...args: unknown[]): unknown {
  if (typeof args[0] === "string") {
    const [name, options] = args;
    const checked = joinAssocOptions(options);
    return (query: unknown) => addAssocJoin(query, name as string, checked);
  }
  const [query, name, options] = args;
  if (typeof name !== "string") {
    throw new TypeError(
      `joinAssoc expects the name of an association, got: ${inspect(name)}`,
    );
  }
  return addAssocJoin(query, name, joinAssocOptions(options));
}

function joinAssocOptions(options: unknown): JoinAssocOptions {
  if (options === undefined) return {};
  if (typeof options !== "object" || options === null) {
    throw new TypeError(
      `joinAssoc expects options as an object, got: ${inspect(options)}`,
    );
  }
  for (const key of Object.keys(options)) {
    if (key !== "type" && key !== "as") {
      throw new TypeError(`unknown joinAssoc option ${key}`);
    }
  }
  const { type, as } = options as { type?: unknown; as?: unknown };
  if (type !== undefined && type !== "inner" && type !== "left") {
    throw new TypeError(
      `joinAssoc expects type to be "inner" or "left", got: ${inspect(type)}`,
    );
  }
  if (as !== undefined && (typeof as !== "string" || as === "")) {
    throw new TypeError(
      `joinAssoc expects as to be an alias, got: ${inspect(as)}`,
    );
  }
  return options;
}

function addAssocJoin(
  query: unknown,
  name: string,
  options: JoinAssocOptions,
): AnySelect {
  const compiled =
    typeof query === "object" &&
    query !== null &&
    typeof (query as { compile?: unknown }).compile === "function"
      ? (query as AnySelect).compile()
      : undefined;
  const remembered = isUnboundQuery(compiled)
    ? schemaQueries.get(compiled.queryId)
    : undefined;
  if (remembered === undefined) {
    throw new TypeError(
      `joinAssoc expects a from(Schema) query, got: ${inspect(query, { depth: 0 })}`,
    );
  }
  const { schema } = remembered;
  const reflection = directAssociation(schema, name, "join");
  const alias = options.as ?? reflection.related.source;
  if (alias === schema.source) {
    throw new TypeError(
      `joinAssoc joins ${name} to its own table ${schema.source}: give the join an alias with the as option`,
    );
  }
  return assocJoin(
    query as AnySelect,
    reflection,
    schema.source,
    alias,
    options.type ?? "inner",
  );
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
 * A builder of an unbound query's node, to derive the query a Repo runs
 * from it.
 */
export function builderOf(query: UnboundQuery): AnySelect {
  return createSelectQueryBuilder({
    queryId: query.queryId,
    queryNode: query.query as SelectQueryNode,
    executor: unboundDb.getExecutor(),
  });
}

/**
 * Compiles a query of `queries()` with `db`, a Repo's Kysely instance, so
 * that its dialect and plugins apply. The values of association joins
 * (`joinAssoc`), and those a `from(Schema)` query compares with its
 * columns, are cast and dumped with `dump`. `node` is compiled in
 * place of the query's own node when given.
 */
export function bindQuery(
  query: UnboundQuery,
  // biome-ignore lint/suspicious/noExplicitAny: any database
  db: Kysely<any>,
  dump: DumpParam,
  node: RootOperationNode = query.query,
): CompiledQuery {
  const executor = db.getExecutor();
  const schema = schemaQueries.get(query.queryId)?.schema;
  const dumped =
    schema === undefined ? node : dumpSchemaParams(node, schema, dump);
  return executor.compileQuery(
    executor.transformQuery(resolveParams(dumped, dump), query.queryId),
    query.queryId,
  );
}
