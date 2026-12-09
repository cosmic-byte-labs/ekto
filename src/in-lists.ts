/**
 * `in` and `not in` with an empty list, which PostgreSQL rejects as a syntax
 * error: Ecto's `in []` matches nothing, and `not in []` everything.
 */

import {
  type BinaryOperationNode,
  type KyselyPlugin,
  OperationNodeTransformer,
  type OperatorNode,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type PrimitiveValueListNode,
  type QueryResult,
  RawNode,
  type UnknownRow,
} from "kysely";

class EmptyInLists extends OperationNodeTransformer {
  protected override transformBinaryOperation(
    node: BinaryOperationNode,
  ): BinaryOperationNode {
    const result = super.transformBinaryOperation(node);
    const { operator, rightOperand } = result;
    if (
      operator.kind !== "OperatorNode" ||
      (rightOperand.kind !== "PrimitiveValueListNode" &&
        rightOperand.kind !== "ValueListNode") ||
      (rightOperand as PrimitiveValueListNode).values.length !== 0
    )
      return result;
    const op = (operator as OperatorNode).operator;
    if (op === "in") return RawNode.createWithSql("(1 = 0)") as never;
    if (op === "not in") return RawNode.createWithSql("(1 = 1)") as never;
    return result;
  }
}

const transformer = new EmptyInLists();

export const emptyInListsPlugin: KyselyPlugin = {
  transformQuery: ({ node }: PluginTransformQueryArgs) =>
    transformer.transformNode(node),
  transformResult: async ({
    result,
  }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> => result,
};
