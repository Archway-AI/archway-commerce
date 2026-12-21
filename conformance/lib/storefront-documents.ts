// Prints, as JSON, the exact GraphQL document the storefront sends for every operation it can send by default:
// its own operations (lib/shopify/operations) plus the Hydrogen predictive search and variant-link queries.
// Usage: node conformance/lib/storefront-documents.ts <storefront checkout>   (read-only: nothing is written there)
// The storefront modules are loaded as they are; a load hook only appends an export of each module's `gql` constants.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = process.argv[2];
if (!root || !existsSync(`${root}/lib/shopify/operations`)) throw new Error("Usage: node conformance/lib/storefront-documents.ts <storefront checkout>");

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only") return { url: "data:text/javascript,", shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const base = `${root}/${specifier.slice(2)}`;
      const file = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((f) => existsSync(f) && statSync(f).isFile());
      if (file) return { url: pathToFileURL(file).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (!/\/lib\/shopify\/operations\/\w+\/server\.ts$/.test(url)) return loaded;
    const source = String(loaded.source ?? readFileSync(fileURLToPath(url)));
    const names = [...source.matchAll(/^const ([A-Z0-9_]+) = gql\(/gm)].map((m) => m[1]);
    return { ...loaded, source: `${source}\nexport const __documents = { ${names.join(", ")} };\n` };
  },
});

const documents: Record<string, string> = {};
const nameOf = (document: string) => /\b(?:query|mutation)\s+(\w+)/.exec(document)?.[1];
for (const dir of readdirSync(`${root}/lib/shopify/operations`)) {
  if (dir === "customer") continue; // Customer Account API, off by default
  const file = `${root}/lib/shopify/operations/${dir}/server.ts`;
  if (!existsSync(file)) continue;
  const module = await import(file);
  for (const document of Object.values<string>(module.__documents ?? {})) documents[nameOf(document)!] = document;
}

// Hydrogen keeps its queries behind symbols and in module constants.
const search = (await import(`${root}/lib/search/request.ts`)).predictiveSearchHandlers;
const symbol = Object.getOwnPropertySymbols(search).find((s) => s.description === "hydrogen.predictiveSearchQuery");
documents.PredictiveSearch = search[symbol!];
const variantLink = readFileSync(`${root}/node_modules/@shopify/hydrogen/dist/core/product/accept-variant-id.mjs`, "utf8");
documents.VariantSelectedOptions = /VARIANT_SELECTED_OPTIONS_QUERY = gql\(`([^`]+)`/.exec(variantLink)![1];

console.log(JSON.stringify(documents, null, 1));
