import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSchema, graphqlSync } from "graphql";
import { catalogResolvers } from "./resolvers.ts";

test("Article.content converts HTML once per row across 128 aliases and truncates each result separately", () => {
  const schema = buildSchema("type Query { articles: [Article!]! } type Article { content(truncateAt: Int): String! }");
  const reads = [0, 0];
  const articles = reads.map((_, i) => {
    const html = `<p>Article ${i} &amp; ${"body ".repeat(50_000)}</p>`;
    return {
      get contentHtml() { reads[i]++; return html; },
      content(args: unknown, ctx: any, info: unknown) { return catalogResolvers.Article.content(this, args, ctx, info); },
    };
  });
  const aliases = Array.from({ length: 128 }, (_, i) => `a${i}: content(truncateAt: ${20 + i})`).join(" ");
  const result = graphqlSync({ schema, source: `{ articles { ${aliases} full: content } }`, rootValue: { articles }, contextValue: { language: null } });
  assert.equal(result.errors, undefined);
  assert.deepEqual(reads, [1, 1]);
  const rows = result.data!.articles as Record<string, string>[];
  for (const [i, row] of rows.entries()) {
    assert.equal(row.full, `Article ${i} & ${"body ".repeat(50_000).trim()}`);
    assert.equal(row.a0, row.full.slice(0, 17) + "...");
    assert.equal(row.a127, row.full.slice(0, 144) + "...");
  }
});
