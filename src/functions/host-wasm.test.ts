import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hasCargo = spawnSync("cargo", ["--version"], { cwd: join(root, "crates/function-host") }).status === 0;

test("the committed host.wasm is what the crate builds to", { skip: hasCargo || process.env.CI ? false : "cargo is not installed here; CI runs this check", timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "function-host-wasm-"));
  try {
    execFileSync("sh", [join(root, "scripts/build-function-host-wasm.sh"), join(dir, "host.wasm")], {
      cwd: root, env: { ...process.env, FUNCTION_HOST_TARGET_DIR: join(dir, "target") }, stdio: ["ignore", "inherit", "inherit"],
    });
    const fresh = readFileSync(join(dir, "host.wasm"));
    const committed = readFileSync(new URL("./host.wasm", import.meta.url));
    assert.ok(fresh.equals(committed), "src/functions/host.wasm is stale: run `sh scripts/build-function-host-wasm.sh` and commit the result");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
