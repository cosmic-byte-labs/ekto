/**
 * Join preloads (Ecto's `preload: [author: a]` of a joined binding): the
 * associations a query loads from its own rows, given in its preloads with
 * `joined(alias)` and `autoJoin()`.
 *
 * `planJoins` derives the query the Repo runs: the query as written, with
 * the joins of `autoJoin` added and, for each join preload, the columns of
 * the related schema's fields selected from its alias under a prefix of
 * their own (`_e0_id`, `_e0_name`, …), as the rows of a driver are flat.
 * `hydrate` takes the records of the associations out of each row.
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
import { association, type Reflection } from "./association.ts";
import type { Preloads } from "./preloader.ts";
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
   * The columns that are all null in a row without a related record (of a
   * left join): the primary key, or every column of a schema without one.
   */
  readonly absent: readonly string[];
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
      const reflection = association(owner, name);
      const { related } = reflection;
      if (reflection.kind !== "belongsTo") {
        throw new TypeError(
          `cannot preload ${name} of ${owner.source} with a join: only belongsTo ` +
            "associations are preloaded from a join; preload it with a query of its own",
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
        absent:
          related.primaryKey.length > 0
            ? related.primaryKey
            : related.persistedFields,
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

/**
 * Sets the associations a row has joined on its record: the related
 * record, loaded with `load` from its columns of the row, or null when the
 * row has none.
 */
export function hydrate(
  joined: readonly JoinedAssociation[],
  record: Rec,
  row: Row,
  load: (schema: AnySchema, row: Row) => object,
): void {
  for (const { reflection, prefix, absent, nested } of joined) {
    const { name, related } = reflection;
    if (absent.every((field) => row[prefix + field] === null)) {
      record[name] = null;
      continue;
    }
    const columns: Rec = {};
    for (const field of related.persistedFields) {
      const column = prefix + field;
      if (Object.hasOwn(row, column)) columns[field] = row[column];
    }
    const child = load(related, columns) as Rec;
    hydrate(nested, child, row, load);
    record[name] = child;
  }
}
