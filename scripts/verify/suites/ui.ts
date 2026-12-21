// ui: the admin app's typecheck and unit tests, then each admin e2e family on its own engine script, fresh database and ports, with Chromium.
import { join } from "node:path";
import type { Step, Suite } from "../run.ts";
import { FAMILIES } from "../ui-family.ts";

export const ui: Suite = {
  name: "ui",
  summary: `apps/admin install, typecheck and unit tests (vitest), then the Playwright families ${FAMILIES.map((f) => f.name).join(", ")} (node scripts/verify/ui-family.ts --list shows each family's engine and specs)`,
  estimate: "about 75-90 min (main family about 60 min)",
  needs: ["database", "browser", "network"], // pnpm install of apps/admin
  async plan(ctx) {
    const families: Step[] = [];
    for (const family of FAMILIES) {
      families.push({
        kind: "run", name: `family ${family.name}`, command: ["node", "scripts/verify/ui-family.ts", family.name], timeoutMs: 120 * 60_000,
        env: {
          DATABASE_URL: ctx.db(family.name).url, ENGINE_PORT: String(await ctx.port()), ADMIN_PORT: String(await ctx.port()),
          CHROMIUM_PATH: ctx.options.chromium, E2E_WORK_DIR: join(ctx.out, "ui", family.name),
        },
      });
    }
    return [
      { kind: "run", name: "admin install (frozen lockfile)", command: ["pnpm", "install", "--frozen-lockfile"], cwd: "apps/admin", gate: true, timeoutMs: 15 * 60_000 },
      { kind: "run", name: "admin typecheck", command: ["pnpm", "run", "typecheck"], cwd: "apps/admin", timeoutMs: 15 * 60_000 },
      { kind: "run", name: "admin unit tests", command: ["pnpm", "test"], cwd: "apps/admin", timeoutMs: 15 * 60_000 },
      ...families,
    ];
  },
};
