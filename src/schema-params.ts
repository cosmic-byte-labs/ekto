/**
 * The values a query compares with its schema's columns, cast and dumped
 * with the fields' types (Ecto's casting of `^value` in a query).
 *
 * In `where("published_at", ">", date)` of a `from(Post)` query, `date` is
 * dumped as `published_at`'s type is, as `Repo.insert` would store it, so
 * the comparison holds on every driver. Only the query's own table is
 * known: columns of joined tables and of subqueries are left as written.
 */

import {
  type BinaryOperationNode,
  type DeleteQueryNode,
  type KyselyPlugin,
  type OperationNode,
  OperationNodeTransformer,
  type OperatorNode,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type PrimitiveValueListNode,
  type QueryResult,
  type ReferenceNode,
  type RootOperationNode,
  type SelectQueryNode,
  type UnknownRow,
  type UpdateQueryNode,
  type ValueListNode,
  type ValueNode,
} from "kysely";
import { DeferredParam, type DumpParam } from "./assoc-join.ts";
import type { AnyField, AnySchema } from "./schema.ts";
import { CastError } from "./type.ts";

const comparisons: ReadonlySet<string> = new Set([
  "=",
  "==",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  "in",
  "not in",
  "is distinct from",
  "is not distinct from",
]);

class SchemaParams extends OperationNodeTransformer {
  readonly #schema: AnySchema;
  readonly #dump: DumpParam;
  readonly #fields: ReadonlySet<string>;
  /** How deep in subqueries the transform is: 1 in the query itself. */
  #depth = 0;

  constructor(schema: AnySchema, dump: DumpParam) {
    super();
    this.#schema = schema;
    this.#dump = dump;
    this.#fields = new Set(schema.persistedFields);
  }

  #nested<N>(transform: () => N): N {
    this.#depth++;
    try {
      return transform();
    } finally {
      this.#depth--;
    }
  }

  protected override transformSelectQuery(node: SelectQueryNode) {
    return this.#nested(() => super.transformSelectQuery(node));
  }

  protected override transformUpdateQuery(node: UpdateQueryNode) {
    return this.#nested(() => super.transformUpdateQuery(node));
  }

  protected override transformDeleteQuery(node: DeleteQueryNode) {
    return this.#nested(() => super.transformDeleteQuery(node));
  }

  protected override transformBinaryOperation(
    node: BinaryOperationNode,
  ): BinaryOperationNode {
    const result = super.transformBinaryOperation(node);
    const field = this.#field(result.leftOperand);
    const { operator, rightOperand } = result;
    if (
      field === undefined ||
      operator.kind !== "OperatorNode" ||
      !comparisons.has((operator as OperatorNode).operator)
    ) {
      return result;
    }
    const op = (operator as OperatorNode).operator;
    if (
      (op === "in" || op === "not in") &&
      rightOperand.kind === "ValueNode" &&
      (rightOperand as ValueNode).value === null
    ) {
      const { type } = this.#schema.fields[field] as AnyField;
      throw new CastError(["array", type.type], null);
    }
    const value = this.#dumpValues(field, rightOperand);
    return value === rightOperand ? result : { ...result, rightOperand: value };
  }

  /** The field of the schema a column reference names, if any. */
  #field(node: OperationNode): string | undefined {
    if (this.#depth !== 1 || node.kind !== "ReferenceNode") return undefined;
    const { column, table } = node as ReferenceNode;
    if (column.kind !== "ColumnNode") return undefined;
    if (table !== undefined) {
      const { schema, identifier } = table.table;
      if (schema !== undefined || identifier.name !== this.#schema.source)
        return undefined;
    }
    const name = column.column.name;
    return this.#fields.has(name) ? name : undefined;
  }

  #dumpValue(field: string, value: unknown): unknown {
    return value === null || value instanceof DeferredParam
      ? value
      : this.#dump(this.#schema, field, value);
  }

  #dumpValues(field: string, node: OperationNode): OperationNode {
    switch (node.kind) {
      case "ValueNode": {
        const value = node as ValueNode;
        const dumped: ValueNode = {
          ...value,
          value: this.#dumpValue(field, value.value),
        };
        return dumped;
      }
      case "PrimitiveValueListNode": {
        const list = node as PrimitiveValueListNode;
        const dumped: PrimitiveValueListNode = {
          ...list,
          values: list.values.map((item) => this.#dumpValue(field, item)),
        };
        return dumped;
      }
      case "ValueListNode": {
        const list = node as ValueListNode;
        const dumped: ValueListNode = {
          ...list,
          values: list.values.map((item) => this.#dumpValues(field, item)),
        };
        return dumped;
      }
      default:
        return node;
    }
  }
}

/** The query node with the values compared with `schema`'s columns dumped. */
export function dumpSchemaParams<N extends RootOperationNode>(
  node: N,
  schema: AnySchema,
  dump: DumpParam,
): N {
  return new SchemaParams(schema, dump).transformNode(node);
}

/** `dumpSchemaParams` as a plugin, for a query built by a Repo. */
export function schemaParamsPlugin(
  schema: AnySchema,
  dump: DumpParam,
): KyselyPlugin {
  return {
    transformQuery: ({ node }: PluginTransformQueryArgs) =>
      dumpSchemaParams(node, schema, dump),
    transformResult: async ({
      result,
    }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> => result,
  };
}
