// Compiles @archway/commerce-cli into standalone ESM JavaScript in packages/cli/dist/
// with bundled internal repo helpers and the versioned Admin GraphQL SDL so the package
// runs cleanly when installed inside node_modules on Node 22.18+ LTS, 24+, and 26+.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import type { Plugin } from "rolldown";
import { CARRIED_BY, EVENT_CATALOGUE, TOPICS, topicEnum } from "../../../src/events/catalogue.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(scriptDir, "..");
const repoDir = resolve(pkgDir, "../..");
const distDir = join(pkgDir, "dist");
const schemasDir = join(distDir, "schemas");
const cataloguePath = resolve(repoDir, "src/events/catalogue.ts");
const adminSchemaSource = resolve(repoDir, "src/admin-graphql/schema.graphql");
const adminSchemaDest = join(schemasDir, "admin.graphql");

const RUNTIME_DEPENDENCIES = new Set(["@babel/parser", "graphql", "liquidjs", "smol-toml"]);
const ENTRY_POINTS = {
  cli: join(pkgDir, "src/cli.ts"),
  doctor: join(pkgDir, "src/doctor.ts"),
  "mcp-config": join(pkgDir, "src/mcp-config.ts"),
  reconciliation: join(pkgDir, "src/reconciliation.ts"),
} as const;

function isExternalDependency(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  for (const dep of RUNTIME_DEPENDENCIES) {
    if (specifier === dep || specifier.startsWith(`${dep}/`)) return true;
  }
  return false;
}

function buildCatalogueStub(): string {
  const statuses = Object.fromEntries(
    TOPICS.map((topic) => [topic, { status: EVENT_CATALOGUE[topic].status }]),
  );
  const byEnum = Object.fromEntries(TOPICS.map((topic) => [topicEnum(topic), topic]));
  return [
    `export const CARRIED_BY = ${JSON.stringify(CARRIED_BY)};`,
    `export const EVENT_CATALOGUE = ${JSON.stringify(statuses)};`,
    `const BY_ENUM = new Map(${JSON.stringify(Object.entries(byEnum))});`,
    `export const isTopic = (value) => Object.hasOwn(EVENT_CATALOGUE, value);`,
    `export const topicFrom = (value) => typeof value === "string" ? (isTopic(value.toLowerCase()) ? value.toLowerCase() : BY_ENUM.get(value.toUpperCase())) : undefined;`,
    "",
  ].join("\n");
}

// Replaces src/events/catalogue.ts with a pure topic-status map so the CLI bundle stays free of
// engine database/module runtime dependencies (such as drizzle-orm in examples/loyalty/module.ts).
function catalogueStatusPlugin(): Plugin {
  const virtualId = "\0archway-cli-event-catalogue";
  return {
    name: "archway-cli-event-catalogue",
    resolveId(source, importer) {
      if (!importer || !source.startsWith(".")) return null;
      const resolved = resolve(dirname(importer), source);
      return resolved === cataloguePath ? virtualId : null;
    },
    load(id) {
      return id === virtualId ? buildCatalogueStub() : null;
    },
  };
}

function packageNameOf(specifier: string): string {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    return `${scope}/${name}`;
  }
  return specifier.split("/")[0]!;
}

async function buildCli(): Promise<void> {
  assert.ok(existsSync(adminSchemaSource), `Admin GraphQL schema not found at ${adminSchemaSource}`);
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(schemasDir, { recursive: true });

  const bundle = await rolldown({
    input: ENTRY_POINTS,
    platform: "node",
    external: (id) => isExternalDependency(id),
    plugins: [catalogueStatusPlugin()],
  });
  try {
    const { output } = await bundle.write({
      dir: distDir,
      format: "esm",
      entryFileNames: "[name].js",
      chunkFileNames: "chunk-[name]-[hash].js",
      minify: false,
    });

    const emittedChunks = new Map(
      output.flatMap((item) => (item.type === "chunk" ? [[item.fileName, item]] : [])),
    );
    const startupChunk = emittedChunks.get("cli.js");
    assert.ok(startupChunk, "cli.js entry chunk was not emitted");

    for (const item of emittedChunks.values()) {
      for (const imp of [...item.imports, ...item.dynamicImports]) {
        if (emittedChunks.has(imp) || imp.startsWith("node:")) continue;
        const pkg = packageNameOf(imp);
        assert.ok(
          RUNTIME_DEPENDENCIES.has(pkg),
          `dist/${item.fileName} imports undeclared external package ${JSON.stringify(imp)}`,
        );
      }
    }

    const visited = new Set<string>();
    const checkStartupClosure = (fileName: string) => {
      if (visited.has(fileName)) return;
      visited.add(fileName);
      const chunk = emittedChunks.get(fileName);
      if (!chunk) return;
      for (const imp of chunk.imports) {
        if (emittedChunks.has(imp)) checkStartupClosure(imp);
        else if (!imp.startsWith("node:")) {
          assert.fail(`dist/${fileName} in cli.js startup closure statically imports npm package ${JSON.stringify(imp)}`);
        }
      }
    };
    checkStartupClosure("cli.js");
  } finally {
    await bundle.close();
  }

  const cliPath = join(distDir, "cli.js");
  const cliSource = readFileSync(cliPath, "utf8");
  const withoutShebang = cliSource.replace(/^#!.*\r?\n/, "");
  writeFileSync(cliPath, `#!/usr/bin/env node\n${withoutShebang}`);
  chmodSync(cliPath, 0o755);

  copyFileSync(adminSchemaSource, adminSchemaDest);
}

if (import.meta.main) {
  await buildCli();
}
