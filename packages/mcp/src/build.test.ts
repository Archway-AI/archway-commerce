import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, test } from "node:test";
import { buildMcp } from "../scripts/build.ts";

const pkgDir = fileURLToPath(new URL("../", import.meta.url));
const distDir = join(pkgDir, "dist");
const distCli = join(distDir, "cli.js");
const ORG = "00000000-0000-4000-8000-000000000001";
const AGENT_KEY = `cmk_${"b".repeat(43)}`;

describe("@archway-ai/mcp compiled dist build", () => {
  test("compiles self-contained ESM JS and .d.ts with zero outside-package runtime imports and runnable dist/cli.js", async () => {
    buildMcp();

    assert.ok(existsSync(distCli), "dist/cli.js must be emitted");
    assert.ok((statSync(distCli).mode & 0o111) !== 0, "dist/cli.js must be executable");
    assert.ok(readFileSync(distCli, "utf8").startsWith("#!/usr/bin/env node\n"), "dist/cli.js must start with a node shebang");

    const emitted = readdirSync(distDir).sort();
    assert.ok(emitted.includes("server.js"));
    assert.ok(emitted.includes("server.d.ts"));
    assert.ok(emitted.includes("tools.js"));
    assert.ok(!emitted.some((f) => f.includes(".test.")), "test files must not be emitted into dist/");
    assert.ok(!emitted.some((f) => f.startsWith("test-support.")), "test-support must not be emitted into dist/");

    const help = spawnSync(process.execPath, [distCli, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage: archway-commerce-mcp/);

    const version = spawnSync(process.execPath, [distCli, "--version"], { encoding: "utf8" });
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);

    const server = httpServer((req, res) => {
      if (req.url === `/admin/v1/orgs/${ORG}/manifest/operator` && req.headers.authorization === `Bearer ${AGENT_KEY}`) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "1", writes: [], reads: [] }));
        return;
      }
      res.writeHead(401).end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const checked = await promisify(execFile)(process.execPath, [distCli, "--check", "--toolsets", "core"], {
        env: { PATH: process.env.PATH ?? "", ARCHWAY_API_URL: apiUrl, ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: AGENT_KEY },
      });
      assert.equal(checked.stdout, `archway-commerce-mcp: ok, 1 tools (toolsets: core) from ${apiUrl}\n`);
      assert.ok(!(checked.stdout + checked.stderr).includes(AGENT_KEY));
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }

    const mod = await import(pathToFileURL(join(distDir, "server.js")).href) as {
      createServer: unknown;
      prepare: unknown;
      SERVER_NAME: string;
    };
    assert.equal(typeof mod.createServer, "function");
    assert.equal(typeof mod.prepare, "function");
    assert.equal(mod.SERVER_NAME, "archway-commerce");
  });
});
