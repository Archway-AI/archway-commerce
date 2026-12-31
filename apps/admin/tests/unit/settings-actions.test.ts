import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";

it("uses registered engine names for settings actions", () => {
  const { actionFlags } = JSON.parse(readFileSync("../../src/capabilities/golden/tables.json", "utf8"));
  const root = "src/app/(admin)/settings";
  const actions = new Set<string>();
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".tsx")) continue;
    const source = readFileSync(root + "/" + file, "utf8");
    for (const [, name] of source.matchAll(/(?:data-archway-action|action)="([\w.]+)"/g)) actions.add(name!);
  }
  expect([...actions].filter(name => !(name in actionFlags))).toEqual([]);
  for (const name of ["cm.return_policy.set", "cm.tax.set_origin", "cm.privacy.settings_update", "cm.app.install_source"]) {
    expect(actions.has(name)).toBe(true);
  }
});
