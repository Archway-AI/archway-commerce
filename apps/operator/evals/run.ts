import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ids = process.argv.slice(2);
if (ids.some((id) => !/^(briefing|discount|low-stock|price|refund)$/.test(id))) {
  throw new Error("Pass case names only: briefing, discount, low-stock, price, refund.");
}
const database = new URL(process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/commerce_operator_eval");
// commerce_d2 and commerce_d2_eval are older names that existing local setups still use.
const family = /^\/commerce_(operator|d2)(?:_eval[a-z0-9_]*)?$/.exec(database.pathname)?.[1];
if (database.hostname !== "127.0.0.1" || !["", "5432"].includes(database.port) || !family) {
  throw new Error("The evals require the local commerce_operator_eval database.");
}
database.pathname = `/commerce_${family}_eval`;
const app = fileURLToPath(new URL("../", import.meta.url));
// Eve discovers its model from agent/agent.ts. Use the shipped agent files in a
// temporary project, with only the model replaced by the deterministic fixture.
const output = join(app, ".eve");
mkdirSync(output, { recursive: true });
const target = mkdtempSync(join(output, "eval-target-"));
try {
  // The workspace root owns the lockfile and the pnpm settings, so the target needs only its package.json.
  copyFileSync(join(app, "package.json"), join(target, "package.json"));
  symlinkSync(join(app, "node_modules"), join(target, "node_modules"), "dir");
  symlinkSync(join(app, "evals"), join(target, "evals"), "dir");
  cpSync(join(app, "agent"), join(target, "agent"), { recursive: true });
  writeFileSync(join(target, "agent/agent.ts"), 'export { default } from "../evals/agent.ts";\n');
  const child = spawnSync(process.execPath, [
    join(app, "node_modules/eve/bin/eve.js"), "eval", "--strict", "--skip-report", ...ids,
  ], {
    cwd: target,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PGPASSWORD: process.env.PGPASSWORD,
      DATABASE_URL: database.href,
      ARCHWAY_OPERATOR_EVAL: "1",
      ARCHWAY_MCP_URL: "http://127.0.0.1:4740/mcp",
      ARCHWAY_MCP_TOKEN: randomBytes(32).toString("hex"),
      DO_NOT_TRACK: "1",
    },
    stdio: "inherit",
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} finally {
  rmSync(target, { recursive: true, force: true });
}
