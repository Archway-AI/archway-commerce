// Parsed and validated GraphQL documents, remembered by exact text and the schema they were validated against, so a client that sends the same
// operation again is not parsed and validated again. Only a document that parsed and validated is kept: a parse or validation failure is worked out
// again on each request, so its answer is the one the uncached path gives and junk text never takes a place. What depends on the request (variables,
// operationName, the query budget, authorisation, the response size) is not here and runs on every request.
// Bounded by entries and by characters of text, least recently used first out. A parsed document holds about 38 bytes of heap per character for the
// recorded Storefront queries and at most about 210 for 5,000 one-character tokens (MAX_TOKENS), so the text bound keeps the heap under about 28 MB.
import { validate } from "graphql";
import type { DocumentNode, GraphQLError, GraphQLSchema } from "graphql";
import { parseBounded } from "./query-budget.ts";

export const MAX_CACHED_DOCUMENTS = 500;
export const MAX_CACHED_CHARS = 128 * 1024;

export type Checked = { document: DocumentNode; invalid: readonly GraphQLError[] };

/** A least-recently-used map from text to document, bounded by entry count and by the summed text length. */
export class DocumentLru {
  readonly #entries = new Map<string, DocumentNode>();
  #chars = 0;
  readonly maxEntries: number;
  readonly maxChars: number;
  constructor(maxEntries: number, maxChars: number) {
    this.maxEntries = maxEntries;
    this.maxChars = maxChars;
  }

  get size() { return this.#entries.size; }
  get chars() { return this.#chars; }

  get(key: string): DocumentNode | undefined {
    const document = this.#entries.get(key);
    if (document === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, document);
    return document;
  }

  set(key: string, document: DocumentNode) {
    if (key.length > this.maxChars || this.maxEntries < 1) return;
    if (this.#entries.delete(key)) this.#chars -= key.length;
    this.#entries.set(key, document);
    this.#chars += key.length;
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.maxEntries && this.#chars <= this.maxChars) break;
      this.#entries.delete(oldest);
      this.#chars -= oldest.length;
    }
  }

  clear() { this.#entries.clear(); this.#chars = 0; }
}

// One cache per schema object: the Storefront, Admin and Customer Account schemas are different objects, so no entry of one is found from another.
// A schema that is no longer used takes its cache with it.
const caches = new WeakMap<GraphQLSchema, DocumentLru>();

/**
 * The document for `query`, and its validation errors against `schema`. Throws the GraphQLError of parseBounded when the text does not parse.
 * The document may be shared by concurrent requests: callers read it and never change it.
 */
export function checkedDocument(schema: GraphQLSchema, query: string): Checked {
  let cache = caches.get(schema);
  if (!cache) caches.set(schema, (cache = new DocumentLru(MAX_CACHED_DOCUMENTS, MAX_CACHED_CHARS)));
  const known = cache.get(query);
  if (known) return { document: known, invalid: [] };
  const document = parseBounded(query);
  const invalid = validate(schema, document);
  if (!invalid.length) cache.set(query, document);
  return { document, invalid };
}

/** The cache of `schema`, once a request has used it. Tests read its size and clear it, which makes the next request of each text run as with no cache. */
export const documentCacheOf = (schema: GraphQLSchema): DocumentLru | undefined => caches.get(schema);
