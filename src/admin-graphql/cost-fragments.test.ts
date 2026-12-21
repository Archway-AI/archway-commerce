// The Admin cost walkers read each fragment once per context, however many times it is spread. Fragments that each spread the next one twice
// name 2^N spreads in a few hundred bytes, and `first: 0` keeps the requested cost at 2, so the walk itself has to stay linear.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Kind, parse, validate } from "graphql";
import type { DocumentNode } from "graphql";
import { actualCostOf, requestedCostOf } from "./cost.ts";
import { loadAdminGraphqlSchema } from "./schema.ts";

const schema = loadAdminGraphqlSchema();
const DEPTH = 16;

/** `F0 { ...F1 ...F1 }`, ..., `F16 { leaf }`, all on `type`. */
const diamond = (name: string, type: string, leaf: string) =>
  [...Array.from({ length: DEPTH }, (_, i) => `fragment ${name}${i} on ${type} { ...${name}${i + 1} ...${name}${i + 1} }`), `fragment ${name}${DEPTH} on ${type} { ${leaf} }`].join("\n");

/** The document, and how often a walker has read the selections of one of its fragments. */
function counted(query: string) {
  const document: DocumentNode = parse(query);
  assert.deepEqual(validate(schema, document), []);
  let reads = 0;
  let fragments = 0;
  for (const def of document.definitions) {
    if (def.kind !== Kind.FRAGMENT_DEFINITION) continue;
    fragments++;
    const { selections } = def.selectionSet;
    Object.defineProperty(def.selectionSet, "selections", { get: () => { reads++; return selections; } });
  }
  return { document, within: () => assert.ok(reads <= 2 * fragments, `${reads} reads of ${fragments} fragments`) };
}

describe("Admin cost walkers and repeated fragment spreads", () => {
  test("requested cost on a connection", () => {
    const q = counted(`{ products(first: 0) { ...C0 } }\n${diamond("C", "ProductConnection", "nodes { id }")}`);
    assert.equal(requestedCostOf(schema, q.document, null, {}), 2);
    q.within();
  });

  test("requested cost on an edge", () => {
    const q = counted(`{ products(first: 0) { edges { ...E0 } } }\n${diamond("E", "ProductEdge", "node { id }")}`);
    assert.equal(requestedCostOf(schema, q.document, null, {}), 2);
    q.within();
  });

  test("requested cost on the mutation root still charges every spread", () => {
    const q = counted(`mutation { ...M0 }\n${diamond("M", "Mutation", "productUpdate(product: {}) { userErrors { message } }")}`);
    assert.equal(requestedCostOf(schema, q.document, null, {}), 11 * 2 ** DEPTH);
    q.within();
  });

  test("actual cost on a connection, its edges and its nodes", () => {
    const q = counted(`{ products(first: 2) { ...C0 edges { ...E0 } nodes { ...P0 } } }
${diamond("C", "ProductConnection", "pageInfo { hasNextPage }")}
${diamond("E", "ProductEdge", "node { id }")}
${diamond("P", "Product", "seo { title }")}`);
    const data = { products: { pageInfo: { hasNextPage: false }, edges: [{ node: { id: "1" } }], nodes: [{ seo: { title: "a" } }] } };
    // 2 for the connection (pageInfo adds nothing), 1 per spread for the edge's node, and 1 for the node plus 1 per spread for its seo object.
    assert.equal(actualCostOf(schema, q.document, null, data, 10 * 2 ** DEPTH), 2 + 2 ** DEPTH + (1 + 2 ** DEPTH));
    q.within();
  });
});
