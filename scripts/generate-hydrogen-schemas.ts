// Converts a Shopify Storefront or Customer Account GraphQL introspection JSON (e.g. from @shopify/hydrogen)
// into a zero-description, zero-deprecation-prose GraphQL SDL file.
//
// Usage:
//   node scripts/generate-hydrogen-schemas.ts --input /path/to/storefront.schema.json --output src/storefront.schema.graphql
//   node scripts/generate-hydrogen-schemas.ts --input /path/to/storefront.schema.json --output src/storefront.schema.graphql --check
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { buildClientSchema, buildSchema, DEFAULT_DEPRECATION_REASON, printSchema } from "graphql";
import type { IntrospectionQuery } from "graphql";

export function stripIntrospectionProse(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripIntrospectionProse);
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (key === "description") out[key] = null;
      else if (key === "deprecationReason") out[key] = obj.isDeprecated === true ? DEFAULT_DEPRECATION_REASON : null;
      else out[key] = stripIntrospectionProse(value);
    }
    return out;
  }
  return node;
}

export function introspectionToZeroProseSdl(raw: IntrospectionQuery | { data: IntrospectionQuery }): string {
  const data = "data" in raw ? raw.data : raw;
  const cleaned = stripIntrospectionProse(data) as IntrospectionQuery;
  const schema = buildClientSchema(cleaned, { assumeValid: true });
  const sdl = `${printSchema(schema)}\n`;
  // Verify the printed SDL parses back cleanly with identical schema structure.
  const rebuilt = buildSchema(sdl, { assumeValid: true, assumeValidSDL: true });
  const roundTripped = `${printSchema(rebuilt)}\n`;
  if (roundTripped !== sdl) {
    throw new Error("Generated GraphQL SDL failed round-trip parity check");
  }
  return sdl;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const inputPath = flag("--input");
  const outputPath = flag("--output");
  const check = args.includes("--check");
  if (!inputPath || !outputPath) {
    console.error("Usage: node scripts/generate-hydrogen-schemas.ts --input <schema.json> --output <schema.graphql> [--check]");
    process.exit(1);
  }
  const raw = JSON.parse(readFileSync(inputPath, "utf8")) as IntrospectionQuery | { data: IntrospectionQuery };
  const sdl = introspectionToZeroProseSdl(raw);
  if (check) {
    const existing = readFileSync(outputPath, "utf8");
    if (existing !== sdl) {
      console.error(`${outputPath} is out of date; rerun scripts/generate-hydrogen-schemas.ts`);
      process.exit(1);
    }
    console.log(`${outputPath} matches generated output (${sdl.length} bytes)`);
  } else {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, sdl, "utf8");
    console.log(`wrote ${outputPath} (${sdl.length} bytes)`);
  }
}
