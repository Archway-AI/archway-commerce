import { isDeepStrictEqual } from "node:util";
import {
  getNamedType, isAbstractType, isEnumType, isInputObjectType, isInterfaceType, isNonNullType,
  isObjectType, valueFromASTUntyped, type GraphQLArgument, type GraphQLField,
  type GraphQLInputField, type GraphQLNamedType, type GraphQLSchema,
} from "graphql";

type Input = GraphQLArgument | GraphQLInputField;
type Gap = { path: string; reason: string };
type Visit = Gap
  | { path: string; type: GraphQLNamedType }
  | { path: string; args: readonly GraphQLArgument[]; actual: readonly GraphQLArgument[] };

function defaultValue(input: Input) {
  return input.default?.literal ? valueFromASTUntyped(input.default.literal) : input.default?.value;
}

// One breadth-first walk per matched operation. Type references can lead back to
// the query root. Check each field's arguments even when its return type repeats.
export function nestedGap(upstream: GraphQLSchema, local: GraphQLSchema, root: GraphQLField): Gap | undefined {
  const queue: Visit[] = [];
  const seen = new Set<string>();
  function visit(type: GraphQLNamedType, path: string) {
    if (seen.has(type.name)) return;
    seen.add(type.name);
    queue.push({ path, type });
  }

  function inputs(expected: readonly Input[], actual: readonly Input[], path: string, args: boolean) {
    const location = (name: string) => args ? `${path}(${name})` : `${path}.${name}`;
    const active = expected.filter(item => item.deprecationReason == null);
    for (const field of active) {
      const item = actual.find(a => a.name === field.name);
      const at = location(field.name);
      if (!item || item.deprecationReason != null) queue.push({ path: at, reason: args ? "missing active argument" : "missing active input" });
      else if (String(field.type) !== String(item.type)) queue.push({ path: at, reason: `expected ${field.type}, found ${item.type}` });
      else if (!isDeepStrictEqual(defaultValue(field), defaultValue(item))) queue.push({ path: at, reason: "changed default" });
      else visit(getNamedType(field.type), at);
    }
    for (const item of actual) {
      if (isNonNullType(item.type) && !item.default && !active.some(field => field.name === item.name)) {
        queue.push({ path: location(item.name), reason: args ? "additional required argument" : "additional required input" });
      }
    }
  }

  function output(field: GraphQLField, actual: GraphQLField | undefined, path: string) {
    if (!actual || actual.deprecationReason != null) queue.push({ path, reason: "missing active field" });
    else if (String(field.type) !== String(actual.type)) queue.push({ path, reason: `expected ${field.type}, found ${actual.type}` });
    else {
      visit(getNamedType(field.type), path);
      if (field.args.length || actual.args.length) queue.push({ path, args: field.args, actual: actual.args });
    }
  }

  const parent = root.parentType === upstream.getQueryType() ? local.getQueryType() : local.getMutationType();
  output(root, parent?.getFields()[root.name], root.name);
  for (const step of queue) {
    if ("reason" in step) return step;
    if ("args" in step) {
      inputs(step.args, step.actual, step.path, true);
      continue;
    }
    const { type, path } = step;
    const actual = local.getType(type.name);
    if (!actual || actual.constructor !== type.constructor) return { path, reason: `missing or incompatible type ${type.name}` };
    if (isInputObjectType(type) && isInputObjectType(actual)) {
      if (type.isOneOf !== actual.isOneOf) return { path, reason: "changed oneOf constraint" };
      inputs(Object.values(type.getFields()), Object.values(actual.getFields()), path, false);
    }
    if (isEnumType(type) && isEnumType(actual)) {
      for (const value of type.getValues()) {
        if (value.deprecationReason != null) continue;
        const candidate = actual.getValue(value.name);
        if (!candidate || candidate.deprecationReason != null) {
          queue.push({ path: `${path} [${type.name}.${value.name}]`, reason: "missing active enum value" });
        }
      }
    }
    if (isAbstractType(type) && isAbstractType(actual)) {
      const options = new Set(local.getPossibleTypes(actual).map(member => member.name));
      for (const option of upstream.getPossibleTypes(type)) {
        const fragment = `${path} ... on ${option.name}`;
        if (options.has(option.name)) visit(option, fragment);
        else queue.push({ path: fragment, reason: "missing possible type" });
      }
    }
    if ((isObjectType(type) || isInterfaceType(type)) && (isObjectType(actual) || isInterfaceType(actual))) {
      for (const field of Object.values(type.getFields())) {
        if (field.deprecationReason == null) output(field, actual.getFields()[field.name], `${path}.${field.name}`);
      }
    }
  }
}
