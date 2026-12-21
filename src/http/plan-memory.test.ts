// The per-request checks keep a plan per document (src/http/derived.ts), and src/server.ts runs them before execution refuses an operation name
// the document does not have. A client may send any operationName (up to the body limit: 100 KB on the Storefront, 10 MiB on Admin), a new one on
// every request. None of it may be kept: the heap a cached document holds must not grow with the names clients send.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { adminGraphqlSchema } from "../admin-graphql/schema.ts";
import { buildSchema } from "../schema.ts";
import { checkedDocument } from "./document-cache.ts";
import { argumentLimitError, budgetError, budgetOf } from "./query-budget.ts";
import { variableErrors } from "./query-errors.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };

// 20 documents x 16 names x 100,000 characters: 32 MB of names if any were kept.
const DOCUMENTS = 20, NAMES = 16, CHARS = 100_000;
const MAX_RETAINED = 4 * 1024 * 1024;

test("operation names the document does not have keep nothing on the Storefront", async () => {
  const schema = await buildSchema();
  const before = heap();
  for (let d = 0; d < DOCUMENTS; d++) {
    for (let n = 0; n < NAMES; n++) {
      const { document } = checkedDocument(schema, `query PlanMemory${d} { shop { name } }`);
      const operationName = `${d}-${n}-`.padEnd(CHARS, "x");
      variableErrors(schema, document, operationName, {});
      argumentLimitError(schema, document, operationName, {});
      budgetError(budgetOf(schema, document, operationName, {}), "storefront");
    }
  }
  const retained = heap() - before;
  assert.ok(retained < MAX_RETAINED, `${(retained / 2 ** 20).toFixed(1)} MiB kept for names no document has`);
});

test("operation names the document does not have keep nothing on Admin", async () => {
  const schema = await adminGraphqlSchema();
  const before = heap();
  for (let d = 0; d < DOCUMENTS; d++) {
    for (let n = 0; n < NAMES; n++) {
      const { document } = checkedDocument(schema, `query PlanMemoryAdmin${d} { shop { name } }`);
      const operationName = `${d}-${n}-`.padEnd(CHARS, "x");
      variableErrors(schema, document, operationName, {});
      budgetOf(schema, document, operationName, {});
    }
  }
  const retained = heap() - before;
  assert.ok(retained < MAX_RETAINED, `${(retained / 2 ** 20).toFixed(1)} MiB kept for names no document has`);
});
