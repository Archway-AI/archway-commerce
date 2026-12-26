import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSchema } from "graphql";
import { nestedGap } from "./shopify-nested.ts";

function check(reference: string, actual: string) {
  const upstream = buildSchema(reference);
  const local = buildSchema(actual);
  return nestedGap(upstream, local, upstream.getQueryType()!.getFields().read);
}

test("cycles terminate, deprecated fields and values are ignored, and local optional additions are allowed", () => {
  const reference = `
    type Query { read(filter: Filter): Item }
    type Item { next: Item, state(format: String): State!, old: String @deprecated }
    input Filter { next: Filter, state: State, old: String @deprecated }
    enum State { YES, NO @deprecated }
  `;
  const local = `
    type Query { read(filter: Filter): Item }
    type Item { next: Item, state(format: String, size: Int! = 1): State! }
    input Filter { next: Filter, state: State, extra: Int }
    enum State { YES }
  `;
  assert.equal(check(reference, local), undefined);
  assert.equal(check(reference, local.replace("extra: Int", "extra: Int!"))?.path, "read(filter).extra");
  assert.equal(check(reference, local.replace("size: Int! = 1", "size: Int!"))?.path, "read.state(size)");
  assert.equal(check(reference, local.replace("YES", "MAYBE"))?.path, "read.state [State.YES]");
});

test("an argument default, input field default, output nullability and newly deprecated field are observable", () => {
  const source = `
    type Query { read: Item }
    type Item { items(limit: Int = 1, where: Filter): [Item!]! }
    input Filter { code: String = null }
  `;
  assert.equal(check(source, source.replace("= 1", "= 2"))?.path, "read.items(limit)");
  assert.equal(check(source, source.replace("= null", ""))?.path, "read.items(where).code");
  assert.equal(check(source, source.replace("[Item!]!", "[Item!]"))?.path, "read.items");
  assert.equal(check(source, source.replace("[Item!]!", "[Item!]! @deprecated"))?.path, "read.items");
});

test("abstract results include all active implementations and fields reached only by fragments", () => {
  const source = `
    type Query { read: Result }
    union Result = Small | Large
    type Small { count: Int }
    type Large { count: Int, full: String }
  `;
  assert.equal(check(source, source.replace(" | Large", ""))?.path, "read ... on Large");
  assert.equal(check(source, source.replace(", full: String", ""))?.path, "read ... on Large.full");
  const node = "type Query { read: Node } interface Node { id: ID! } type Item implements Node { id: ID! }";
  assert.equal(check(node, node.replace(" implements Node", ""))?.path, "read ... on Item");
});

test("the shortest affected path wins even when the longer branch appears first", () => {
  const source = "type Query { read: Item } type Item { next: Item, count(size: Int): Int, title: String }";
  const local = "type Query { read: Item } type Item { next: Item, count: Int }";
  assert.deepEqual(check(source, local), { path: "read.title", reason: "missing active field" });
});

test("a mutation can return to the query root through a completed job", () => {
  const schema = `
    type Mutation { apply: Job }
    type Query { job: Job, status: String }
    type Job { done: Boolean!, query: Query }
  `;
  const upstream = buildSchema(schema);
  const apply = upstream.getMutationType()!.getFields().apply;
  assert.equal(nestedGap(upstream, buildSchema(schema), apply), undefined);
  assert.equal(nestedGap(upstream, buildSchema(schema.replace(", status: String", "")), apply)?.path, "apply.query.status");
});

test("arguments on fields with a shared return type and input object constraints are checked", () => {
  const source = "type Query { read: Item } type Item { id: ID, other(by: Selector): ID } input Selector { id: ID, sku: String }";
  assert.equal(check(source, source.replace("by: Selector", "by: Selector!"))?.path, "read.other(by)");
  assert.equal(check(source, source.replace("input Selector", "input Selector @oneOf"))?.path, "read.other(by)");
  assert.equal(check(source, source.replace("by: Selector", "by: Selector, mode: String"))?.path, undefined);
});
