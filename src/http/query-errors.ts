// What the Storefront API answers when a request's own text or variables are wrong, in Shopify's words and shape (captured: conformance/events
// fixtures 109 to 111). A client that reads `extensions.code` or `extensions.problems` (Hydrogen does) finds what it finds on Shopify.
//   * a variable that is missing or of the wrong type: `Variable $x of type T! was provided invalid value`, extensions { value, problems[] }, HTTP 200;
//   * an unknown field or argument, or a missing required argument: Shopify's message, `path` through the document, and its extension codes.
// Anything else keeps the engine's own wording (graphql-js) with the code GRAPHQL_VALIDATION_FAILED.
import { GraphQLError, Kind, getNamedType, getOperationAST, isEnumType, isInputObjectType, isInputType, isListType, isNonNullType, print, typeFromAST, validateInputValue } from "graphql";
import type { ASTNode, DocumentNode, GraphQLInputType, GraphQLSchema, SelectionSetNode } from "graphql";
import { clientQueryError } from "../ops/http.ts";
import { derived } from "./derived.ts";

type Json = Record<string, unknown>;
type Problem = { path: (string | number)[]; explanation: string };

/** The input type a path of field names and list indexes leads to, or null when the path leaves the type. */
function typeAt(type: GraphQLInputType, path: readonly (string | number)[]): GraphQLInputType | null {
  let at: GraphQLInputType | null = type;
  for (const step of path) {
    while (at && isNonNullType(at)) at = at.ofType;
    if (!at) return null;
    if (isListType(at)) at = at.ofType as GraphQLInputType;
    else if (isInputObjectType(at) && typeof step === "string") at = at.getFields()[step]?.type ?? null;
    else return null;
  }
  return at;
}

/** The value a path of field names and list indexes leads to inside what the client sent. */
const valueAt = (value: unknown, path: readonly (string | number)[]): unknown =>
  path.reduce<unknown>((at, step) => (at !== null && typeof at === "object" ? (at as Record<string | number, unknown>)[step] : undefined), value);

/** One graphql-js complaint about a variable's value as Shopify's problem: where, and what is wrong there. */
function problemOf(root: GraphQLInputType, given: unknown, error: GraphQLError, at: readonly (string | number)[]): Problem {
  const unknown = /not to include unknown field "([^"]+)"/.exec(error.message);
  if (unknown) {
    const parent = typeAt(root, at);
    return { path: [...at, unknown[1]], explanation: `Field is not defined on ${parent ? getNamedType(parent).name : "the input type"}` };
  }
  const required = /to include required field "([^"]+)"/.exec(error.message);
  if (required) return { path: [...at, required[1]], explanation: "Expected value to not be null" };
  const invalid = valueAt(given, at);
  if (/not to be null/.test(error.message) || invalid === null) return { path: [...at], explanation: "Expected value to not be null" };
  const leaf = typeAt(root, at);
  const named = leaf ? getNamedType(leaf) : null;
  if (named && isEnumType(named)) return { path: [...at], explanation: `Expected ${JSON.stringify(invalid)} to be one of: ${named.getValues().map((v) => v.name).join(", ")}` };
  if (named && isInputObjectType(named)) return { path: [...at], explanation: `Expected ${JSON.stringify(invalid)} to be an input object` };
  return { path: [...at], explanation: `Could not coerce value ${JSON.stringify(invalid)} to ${named ? named.name : "the expected type"}` };
}

/** The errors for the variables of the operation the request runs: one per variable that is missing or wrong. Empty when all are fine. */
export function variableErrors(schema: GraphQLSchema, document: DocumentNode, operationName: string | null, variables: Json): GraphQLError[] {
  // The operation's variables and their types depend only on the document: read once (derived.ts).
  const declared = derived(schema, document, "variables", operationName, () => {
    const operation = getOperationAST(document, operationName);
    return (operation?.variableDefinitions ?? []).flatMap((def) => {
      const type = typeFromAST(schema, def.type);
      return type && isInputType(type) ? [{ def, name: def.variable.name.value, type }] : [];
    });
  });
  const out: GraphQLError[] = [];
  for (const { def, name, type } of declared) {
    const given = Object.hasOwn(variables, name) ? variables[name] : undefined;
    const problems: Problem[] = [];
    if (given === undefined) {
      if (def.defaultValue || !isNonNullType(type)) continue;
      problems.push({ path: [], explanation: "Expected value to not be null" });
    } else {
      validateInputValue(given, type, (error, path) => { problems.push(problemOf(type, given, error, path)); });
    }
    if (!problems.length) continue;
    const first = problems[0];
    const where = first.path.length ? ` for ${first.path.join(".")} (${first.explanation})` : "";
    out.push(new GraphQLError(`Variable $${name} of type ${print(def.type)} was provided invalid value${where}`, {
      nodes: def, extensions: { value: given === undefined ? null : given, problems },
    }));
  }
  return out;
}

/** Shopify's body for a variable error: no `code`, the value and the problems under `extensions`. */
export function variableErrorBody(error: GraphQLError) {
  return { message: error.message, ...(error.locations ? { locations: error.locations } : {}), extensions: { ...error.extensions } };
}

/** Field names from the operation (or fragment) down to the node, as Shopify's `path`: ["query", "shop", "noSuchField"]. */
function pathTo(document: DocumentNode, target: ASTNode): string[] | undefined {
  const walk = (set: SelectionSetNode | undefined, trail: string[]): string[] | undefined => {
    for (const selection of set?.selections ?? []) {
      if (selection === target) return [...trail, selection.kind === Kind.FIELD ? selection.name.value : "..."];
      if (selection.kind === Kind.FIELD) {
        const deeper = walk(selection.selectionSet, [...trail, selection.name.value]);
        if (deeper) return deeper;
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        const deeper = walk(selection.selectionSet, trail);
        if (deeper) return deeper;
      }
    }
    return undefined;
  };
  for (const def of document.definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION) {
      const found = walk(def.selectionSet, [def.operation, ...(def.name ? [def.name.value] : [])]);
      if (found) return found;
    } else if (def.kind === Kind.FRAGMENT_DEFINITION) {
      const found = walk(def.selectionSet, ["fragment", def.name.value]);
      if (found) return found;
    }
  }
  return undefined;
}

/** One validation error, worded and coded the way Shopify's own validator does it where the engine knows how; the engine's wording otherwise. */
export function validationError(error: GraphQLError, document: DocumentNode) {
  const shaped = (message: string, extensions: Json) => {
    const path = error.nodes?.[0] ? pathTo(document, error.nodes[0]) : undefined;
    return { message, ...(error.locations ? { locations: error.locations } : {}), ...(path ? { path } : {}), extensions };
  };
  let m = /^Cannot query field "(.+)" on type "(.+)"\./.exec(error.message);
  if (m) return shaped(`Field '${m[1]}' doesn't exist on type '${m[2]}'`, { code: "undefinedField", typeName: m[2], fieldName: m[1] });
  m = /^Unknown argument "(.+)" on field "(.+)\.(.+)"\.$/.exec(error.message);
  if (m) return shaped(`Field '${m[3]}' doesn't accept argument '${m[1]}'`, { code: "argumentNotAccepted", name: m[3], typeName: m[2], argumentName: m[1] });
  m = /^Field "(.+)" argument "(.+)" of type ".+" is required, but it was not provided\.$/.exec(error.message);
  if (m) return shaped(`Field '${m[1]}' is missing required arguments: ${m[2]}`, { code: "missingRequiredArguments", className: "Field", name: m[1], arguments: m[2] });
  return clientQueryError(error, "GRAPHQL_VALIDATION_FAILED");
}
