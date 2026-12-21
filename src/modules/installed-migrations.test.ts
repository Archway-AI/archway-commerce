import assert from "node:assert/strict";
import { test } from "node:test";
import { installedModuleMigrations } from "./installed-migrations.ts";
import { installedModules } from "./installed.ts";

test("the code-free migrations list names every installed module's migrations folder, and nothing else", () => {
  const fromModules = installedModules.flatMap(module => module.migrations ? [{ name: module.name, dir: module.migrations.href }] : []);
  assert.deepEqual(installedModuleMigrations.map(({ name, dir }) => ({ name, dir: dir.href })), fromModules);
});
