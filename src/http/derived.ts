// What the per-request checks (src/http/query-budget.ts, query-errors.ts) work out from a document alone: which fields take arguments, what the
// budget is where no variable changes it. It depends only on the schema, the document and the operation name, so it is worked out on a
// document's first request and kept with the document (a WeakMap: it goes when the document does; document-cache.ts bounds the documents).
// Each request then reads only its variables.
// Nothing a request sends is kept. The checks run before execution refuses an operation name the document does not have, and a client may send
// any name, as long as its body allows (100 KB on the Storefront, 10 MiB on Admin), a new one each time. So a plan is kept only for a name the
// document defines, under the document's own copy of that name, or for a value that is not a string (a few kinds: its type and truthiness).
// A kept plan is built from the document only, never from variables. What is kept is therefore bounded by the documents' own text.
import { Kind } from "graphql";
import type { DocumentNode, GraphQLSchema } from "graphql";

/** Kept per document: at most this many plans (a few kinds, for the names it defines and the non-string values). */
const MAX_PER_DOCUMENT = 16;
const kept = new WeakMap<GraphQLSchema, WeakMap<DocumentNode, Map<string, unknown>>>();

/** The document's own copy of `name` when one of its operations has that name; undefined otherwise. */
function ownName(document: DocumentNode, name: string): string | undefined {
  for (const def of document.definitions) if (def.kind === Kind.OPERATION_DEFINITION && def.name?.value === name) return def.name.value;
  return undefined;
}

/**
 * `build()` for this schema, document, kind and operation name, worked out once when the name is one the document defines or not a string.
 * Any other string (an unknown name, or "") is worked out for this request and not kept. `null` and every other name are told apart (the checks
 * read them differently).
 */
export function derived<T>(schema: GraphQLSchema, document: DocumentNode, kind: string, operationName: unknown, build: () => T): T {
  // Only a string can name an operation. Any other value names none, and the checks tell those apart only by type and truthiness (null, or a
  // falsy value, means the first or only operation).
  let name: string;
  if (typeof operationName === "string") {
    const own = ownName(document, operationName);
    if (own === undefined) return build();
    name = `=${own}`;
  } else {
    name = `${typeof operationName}:${Boolean(operationName)}`;
  }
  let documents = kept.get(schema);
  if (!documents) kept.set(schema, (documents = new WeakMap()));
  let entries = documents.get(document);
  if (!entries) documents.set(document, (entries = new Map()));
  const key = `${kind}\0${name}`;
  if (entries.has(key)) return entries.get(key) as T;
  const value = build();
  if (entries.size < MAX_PER_DOCUMENT) entries.set(key, value);
  return value;
}
