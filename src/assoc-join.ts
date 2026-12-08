/**
 * Joins of associations (Ecto's `join: c in assoc(p, :comments)`): the
 * join of `joinAssoc` and of an `autoJoin` preload, built from the
 * association's keys and `where`.
 *
 * A join is built without a Repo, but the values of the association's
 * `where` are dumped by the Repo's adapter. They go into the query as
 * `DeferredParam`s, which the Repo resolves when it compiles the query.
 */

import {
  type JoinBuilder,
  type OperationNode,
  OperationNodeTransformer,
  type SelectQueryBuilder,
  sql,
  type ValueNode,
} from "kysely";
import type { Reflection } from "./association.ts";
import type { AnySchema } from "./schema.ts";

// biome-ignore lint/suspicious/noExplicitAny: any query
type AnyQuery = SelectQueryBuilder<any, any, any>;

/**
 * A value compared with a schema's field in a query built without a Repo.
 * The Repo that runs the query casts it to the field's type and dumps it.
 */
export class DeferredParam {
  readonly schema: AnySchema;
  readonly field: string;
  readonly value: unknown;

  constructor(schema: AnySchema, field: string, value: unknown) {
    this.schema = schema;
    this.field = field;
    this.value = value;
  }
}

/** Whether any query was built with a deferred parameter. */
let deferred = false;

/** Casts and dumps a value compared with a schema's field in a query. */
export type DumpParam = (
  schema: AnySchema,
  field: string,
  value: unknown,
) => unknown;

class Resolver extends OperationNodeTransformer {
  readonly #dump: DumpParam;

  constructor(dump: DumpParam) {
    super();
    this.#dump = dump;
  }

  protected override transformValue(node: ValueNode): ValueNode {
    const { value } = node;
    return value instanceof DeferredParam
      ? { ...node, value: this.#dump(value.schema, value.field, value.value) }
      : node;
  }
}

/**
 * The query node with its deferred parameters cast and dumped. The node is
 * returned as it is until a query with a deferred parameter has been built.
 */
export function resolveParams<N extends OperationNode>(
  node: N,
  dump: DumpParam,
): N {
  return deferred ? new Resolver(dump).transformNode(node) : node;
}

/**
 * Joins the related schema of an association as `alias` to a query in
 * which the owner's table is `parent`. The association's `where` goes into
 * the join's `ON`, so that a left join keeps the owners without a match.
 * A many-to-many association joins its join table first, as `through`.
 */
export function assocJoin(
  query: AnyQuery,
  reflection: Reflection,
  parent: string,
  alias: string,
  type: "inner" | "left",
  through = `${alias}__through`,
): AnyQuery {
  const { related, relatedKey, ownerKey, join } = reflection;
  const left = type === "left";
  let result = query;
  let key = `${parent}.${ownerKey}`;
  if (join !== undefined) {
    const table = `${join.source} as ${through}`;
    const column = `${through}.${join.ownerKey}`;
    result = left
      ? result.leftJoin(table, column, key)
      : result.innerJoin(table, column, key);
    key = `${through}.${join.relatedKey}`;
  }
  const table =
    alias === related.source ? alias : `${related.source} as ${alias}`;
  // biome-ignore lint/suspicious/noExplicitAny: a join of any tables
  const on = (builder: JoinBuilder<any, any>) => {
    let result = builder.onRef(`${alias}.${relatedKey}`, "=", key);
    for (const { field, op, value } of reflection.where) {
      const column = sql.ref(`${alias}.${field}`);
      const param = (item: unknown) => {
        deferred = true;
        return sql.val(new DeferredParam(related, field, item));
      };
      if (op === "=") {
        result = result.on(column, "=", param(value));
      } else if (op === "in") {
        result = result.on(
          sql<boolean>`${column} in (${sql.join(value.map(param))})`,
        );
      } else {
        result = result.on(column, op, null);
      }
    }
    return result;
  };
  return left ? result.leftJoin(table, on) : result.innerJoin(table, on);
}
