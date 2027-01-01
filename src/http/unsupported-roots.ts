// Fail-loud resolvers for unimplemented Shopify Query and Mutation root fields so callers get
// an explicit UNSUPPORTED_OPERATION error instead of silent `null` responses.
import { GraphQLError } from "graphql";
import type { GraphQLSchema } from "graphql";

/**
 * Attaches a resolver to every Query and Mutation root field in `schema` that does not yet have
 * `.resolve`, throwing a `GraphQLError` with `extensions.code = "UNSUPPORTED_OPERATION"`.
 */
export function rejectUnsupportedRoots(schema: GraphQLSchema): void {
  for (const root of [schema.getQueryType(), schema.getMutationType()]) {
    if (!root) continue;
    for (const field of Object.values(root.getFields())) {
      if (field.resolve) continue;
      const message = `The ${root.name}.${field.name} operation is not supported.`;
      field.resolve = () => {
        throw new GraphQLError(message, { extensions: { code: "UNSUPPORTED_OPERATION" } });
      };
    }
  }
}
