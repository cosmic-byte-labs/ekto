/**
 * Join preloads (Ecto's `preload: [author: a]` of a joined binding): the
 * associations a query loads from its own rows, given in its preloads with
 * `joined(alias)` and `autoJoin()`.
 *
 * `planJoins` derives the query the Repo runs: the query as written, with
 * the joins of `autoJoin` added and, for each join preload, the columns of
 * the related schema's fields selected from its alias under a prefix of
 * their own (`_e0_id`, `_e0_name`, …), as the rows of a driver are flat.
 * `hydrate` builds the records from the rows. A join of a to-many
 * association gives a row per related record, so the rows of one record
 * are merged by primary key, as Ecto merges them.
 */

import type {
  AliasNode,
  IdentifierNode,
  JoinNode,
  OperationNode,
  SelectQueryBuilder,
  SelectQueryNode,
  TableNode,
} from "kysely";
import { assocJoin } from "./assoc-join.ts";
import { directAssociation, type Reflection } from "./association.ts";
import { keyOf, type Preloads } from "./preloader.ts";
import type { AnySchema } from "./schema.ts";

// biome-ignore lint/suspicious/noExplicitAny: any query
type AnyQuery = SelectQueryBuilder<any, any, any>;
type Row = Readonly<Record<string, unknown>>;
type Rec = Record<string, unknown>;

/** An association a query preloads from a join, with those nested in it. */
export interface JoinedAssociation {
  readonly reflection: Reflection;
  /** The prefix of the columns the query selects for it. */
  readonly prefix: string;
  /**
   * The fields that tell the related records apart, and that are all null
   * in a row without one (of a left join): the primary key, or every field
   * of a schema without one.
   */
  readonly key: readonly string[];
  /** Whether the association is a list (hasMany, manyToMany). */
  readonly many: boolean;
  readonly nested: readonly JoinedAssociation[];
}

/** Whether any association is preloaded from a join. */
function joins(preloads: Preloads): boolean {
  for (const { join } of preloads.values()) {
    if (join !== undefined) return true;
  }
  return false;
}

/**
 * The query of a `from(schema)` query with join preloads: `query`, which
 * is a builder of the query as written, with the joins and columns of its
 * join preloads. It is undefined when the query preloads nothing from a
 * join.
 */
export function planJoins(
  schema: AnySchema,
  preloads: Preloads,
  query: AnyQuery,
):
  | {
      readonly node: SelectQueryNode;
      readonly joined: readonly JoinedAssociation[];
    }
  | undefined {
  if (!joins(preloads)) return undefined;
  const written = query.toOperationNode() as SelectQueryNode;
  const first = [...preloads].find(([, { join }]) => join !== undefined);
  checkClauses(schema, first?.[0] as string, written);
  const aliases = aliasesOf(written);

  let builder = query;
  let columns = 0;
  let added = 0;
  const plan = (
    owner: AnySchema,
    parent: string,
    entries: Preloads,
  ): JoinedAssociation[] => {
    const result: JoinedAssociation[] = [];
    for (const [name, { join, nested }] of entries) {
      if (join === undefined) continue;
      const reflection = directAssociation(owner, name, "preload with a join");
      const { related } = reflection;
      const many =
        reflection.kind === "hasMany" || reflection.kind === "manyToMany";
      // The rows of a record are found by its primary key. A belongsTo
      // association adds no rows, so it alone needs no key.
      const keyless =
        reflection.kind === "belongsTo"
          ? undefined
          : schema.primaryKey.length === 0
            ? schema
            : many && related.primaryKey.length === 0
              ? related
              : undefined;
      if (keyless !== undefined) {
        throw new TypeError(
          `cannot preload ${name} of ${owner.source} with a join: ${keyless.source} has no primary key ` +
            "to merge the rows of a record by; preload it with a query of its own",
        );
      }
      let alias: string;
      if (join.kind === "joined") {
        alias = join.alias;
        if (aliases !== undefined && !aliases.has(alias)) {
          throw new TypeError(
            `from(${schema.source}) preloads ${name} from the join ${alias}, which it does not have: ` +
              `join it with joinAssoc("${name}", { as: "${alias}" }) or a join of your own, ` +
              "or preload with autoJoin()",
          );
        }
      } else {
        alias = `__ekto_j${added++}`;
        builder = assocJoin(builder, reflection, parent, alias, "left");
      }
      const prefix = `_e${columns++}_`;
      builder = builder.select(
        related.persistedFields.map(
          (field) => `${alias}.${field} as ${prefix}${field}`,
        ),
      );
      result.push({
        reflection,
        prefix,
        key:
          related.primaryKey.length > 0
            ? related.primaryKey
            : related.persistedFields,
        many,
        nested: plan(related, alias, nested),
      });
    }
    return result;
  };
  const joined = plan(schema, schema.source, preloads);
  return { node: builder.toOperationNode() as SelectQueryNode, joined };
}

/**
 * A query with join preloads cannot group, be distinct or combine queries:
 * the columns selected for the joins would fail or change its rows.
 */
function checkClauses(
  schema: AnySchema,
  name: string,
  node: SelectQueryNode,
): void {
  const clause =
    (node.groupBy?.items.length ?? 0) > 0
      ? "groupBy"
      : (node.distinctOn?.length ?? 0) > 0
        ? "distinctOn"
        : node.frontModifiers?.some((m) => m.modifier === "Distinct")
          ? "distinct"
          : (node.setOperations?.length ?? 0) > 0
            ? "a set operation (union, intersect, except)"
            : undefined;
  if (clause !== undefined) {
    throw new TypeError(
      `from(${schema.source}) preloads ${name} with a join and uses ${clause}: the columns of a ` +
        "join preload cannot be selected in such a query; preload with a query of its own instead",
    );
  }
}

/**
 * The names of the tables a query selects from and joins, or undefined
 * when one of them has a name that cannot be read from its node.
 */
function aliasesOf(node: SelectQueryNode): ReadonlySet<string> | undefined {
  const tables: OperationNode[] = [
    ...(node.from?.froms ?? []),
    ...(node.joins ?? []).map((join: JoinNode) => join.table),
  ];
  const names = new Set<string>();
  for (const table of tables) {
    const named =
      table.kind === "AliasNode" ? (table as AliasNode).alias : table;
    if (named.kind === "IdentifierNode") {
      names.add((named as IdentifierNode).name);
    } else if (named.kind === "TableNode") {
      names.add((named as TableNode).table.identifier.name);
    } else {
      return undefined;
    }
  }
  return names;
}

/** A record built from the rows, with the related records found so far. */
interface Node {
  readonly record: Rec;
  /** By the index of the association in the plan, then by key. */
  readonly children: (Map<unknown, Node> | undefined)[];
}

/** The key of a record in a row: the values of its key columns. */
function rowKey(row: Row, fields: readonly string[], prefix: string): unknown {
  if (fields.length === 1) return keyOf(row[prefix + fields[0]]);
  return fields.map((field) => String(keyOf(row[prefix + field]))).join("\0");
}

/**
 * The records of the rows of a query with join preloads, in the order of
 * their first rows. The rows with the same primary key are one record
 * (those of a schema without a primary key are a record each), whose
 * associations hold the related records of all of its rows, each once: a
 * list for hasMany and manyToMany, and for the others the record of the
 * last row, or null. `root` loads a record of the query's schema from a
 * row, and `load` one of a related schema from its columns of the row.
 */
export function hydrate(
  schema: AnySchema,
  joined: readonly JoinedAssociation[],
  rows: readonly Row[],
  root: (row: Row) => object,
  load: (schema: AnySchema, row: Row) => object,
): object[] {
  const key = schema.primaryKey;
  const roots = new Map<unknown, Node>();
  const records: object[] = [];
  for (const row of rows) {
    const id = key.length > 0 ? rowKey(row, key, "") : undefined;
    let node = id === undefined ? undefined : roots.get(id);
    if (node === undefined) {
      node = { record: root(row) as Rec, children: [] };
      records.push(node.record);
      if (id !== undefined) roots.set(id, node);
    }
    place(joined, node, row, load);
  }
  return records;
}

/** Adds the related records of a row to a record. */
function place(
  joined: readonly JoinedAssociation[],
  parent: Node,
  row: Row,
  load: (schema: AnySchema, row: Row) => object,
): void {
  joined.forEach(({ reflection, prefix, key, many, nested }, index) => {
    const { name, related } = reflection;
    const { record } = parent;
    if (key.every((field) => row[prefix + field] === null)) {
      if (!Object.hasOwn(record, name)) record[name] = many ? [] : null;
      return;
    }
    let found = parent.children[index];
    if (found === undefined) {
      found = new Map();
      parent.children[index] = found;
    }
    const id = rowKey(row, key, prefix);
    let node = found.get(id);
    if (node === undefined) {
      const columns: Rec = {};
      for (const field of related.persistedFields) {
        const column = prefix + field;
        if (Object.hasOwn(row, column)) columns[field] = row[column];
      }
      node = { record: load(related, columns) as Rec, children: [] };
      found.set(id, node);
      if (many) {
        const list = record[name];
        if (Array.isArray(list)) list.push(node.record);
        else record[name] = [node.record];
      }
    }
    if (!many) record[name] = node.record;
    place(nested, node, row, load);
  });
}
