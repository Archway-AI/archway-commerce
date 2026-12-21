// Runs one admin e2e family (apps/admin/tests/e2e) the way its own runner script does, on a database and ports the caller chose:
// reset the database (scripts/db-reset.sh with the name the guard validated), start the family's engine script (real createApp + Postgres +
// FakeStripe), start `next dev` against it, run Playwright with the family's config and specs on Chromium, and stop both servers.
//   DATABASE_URL=<loopback commerce_t_ database> ENGINE_PORT=<n> ADMIN_PORT=<n> CHROMIUM_PATH=/usr/bin/chromium E2E_WORK_DIR=<dir> \
//     node scripts/verify/ui-family.ts <main|setx|set2|ful|inv> [--list]
// --list prints the families and their specs and exits.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, globSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertE2eDatabase } from "../../apps/admin/scripts/e2e-database-guard.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const ADMIN = join(REPO, "apps/admin");

export type Family = { name: string; engine: string; config: string; specs: (all: string[]) => string[] };

const own = {
  setx: (f: string) => f === "setx.spec.ts" || /^setd/.test(f) || f === "settings-nav.spec.ts",
  set2: (f: string) => f === "set2.spec.ts",
  ful: (f: string) => f === "fulfillment.spec.ts",
  inv: (f: string) => /^inv-.*\.spec\.ts$/.test(f),
};
/** The five families VAL2 and VAL3 established; each runs on its own engine script and a fresh database. */
export const FAMILIES: Family[] = [
  { name: "main", engine: "e2e-engine.mjs", config: "playwright.config.ts", specs: (all) => all.filter((f) => !Object.values(own).some((is) => is(f))) },
  { name: "setx", engine: "e2e-setx-engine.mjs", config: "playwright.config.ts", specs: (all) => all.filter(own.setx) },
  { name: "set2", engine: "e2e-set2-engine.mjs", config: "playwright.config.ts", specs: (all) => all.filter(own.set2) },
  { name: "ful", engine: "e2e-ful-engine.mjs", config: "playwright.config.ts", specs: (all) => all.filter(own.ful) },
  { name: "inv", engine: "inv-engine.mjs", config: "playwright.inv.config.ts", specs: (all) => all.filter(own.inv) },
];

/** The family's spec files; throws when there are none, because Playwright given no file runs EVERY spec of the config. */
export function familySpecs(family: Family, all: string[]): string[] {
  const specs = family.specs(all);
  if (!specs.length) throw new Error(`family ${family.name} has no spec files (Playwright would run every spec)`);
  return specs;
}

export const specFiles = () => globSync("*.spec.{ts,mjs}", { cwd: join(ADMIN, "tests/e2e") }).sort();

async function waitFor(check: () => Promise<boolean>, ms: number, alive: () => boolean): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive()) return false;
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
const ok = (url: string) => fetch(url, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);

async function main() {
  const name = process.argv[2];
  if (!name || name === "--list") {
    for (const f of FAMILIES) console.log(`${f.name.padEnd(5)} engine ${f.engine}, config ${f.config}: ${f.specs(specFiles()).join(" ")}`);
    return 0;
  }
  const family = FAMILIES.find((f) => f.name === name);
  if (!family) { console.error(`unknown family ${name}; families: ${FAMILIES.map((f) => f.name).join(", ")}`); return 2; }
  let specs: string[];
  try { specs = familySpecs(family, specFiles()); } catch (error) { console.error(`[ui-family] ${(error as Error).message}`); return 1; }
  const dbName = assertE2eDatabase(process.env.DATABASE_URL);
  const enginePort = process.env.ENGINE_PORT;
  const adminPort = process.env.ADMIN_PORT;
  const work = process.env.E2E_WORK_DIR;
  if (!enginePort || !adminPort || !work) { console.error("set ENGINE_PORT, ADMIN_PORT and E2E_WORK_DIR"); return 2; }
  mkdirSync(join(work, "shots"), { recursive: true });
  const engineUrl = `http://127.0.0.1:${enginePort}`;
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  const env = {
    ...process.env, COMMERCE_ENGINE_URL: engineUrl, ADMIN_BASE_URL: adminUrl, E2E_FIXTURE_FILE: join(work, "fixture.json"),
    E2E_SHOTS_DIR: join(work, "shots"), NEXT_TELEMETRY_DISABLED: "1", PG_DIRECT: "1",
  };

  console.log(`[ui-family] ${family.name}: reset ${dbName}`);
  const reset = spawnSync("sh", ["scripts/db-reset.sh", dbName], { cwd: REPO, env, stdio: "inherit" });
  if (reset.status !== 0) return reset.status ?? 1;

  const agentsFile = join(ADMIN, "AGENTS.md");
  const hadAgentsFile = existsSync(agentsFile);
  const children: ChildProcess[] = [];
  const start = (cmd: string, args: string[], cwd: string, log: string) => {
    const fd = openSync(join(work, log), "w");
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", fd, fd], detached: true });
    children.push(child);
    return child;
  };
  const signalAll = (signal: NodeJS.Signals) => { for (const c of children) if (c.pid) { try { process.kill(-c.pid, signal); } catch { /* gone */ } } };
  const stop = () => signalAll("SIGTERM");
  const removeFiles = () => {
    if (!hadAgentsFile) rmSync(agentsFile, { force: true }); // next dev writes it
    rmSync(env.E2E_FIXTURE_FILE, { force: true }); // it holds the engine's throwaway owner and agent keys
  };
  // process.exit skips the finally below, so an interrupt cleans up here: files first, then the engine's and next dev's groups (SIGKILL after 5 s).
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
    removeFiles();
    stop();
    setTimeout(() => { signalAll("SIGKILL"); process.exit(130); }, 5000);
  });
  try {
    const engine = start("node", [join(ADMIN, "scripts", family.engine)], REPO, "engine.log");
    const engineUp = await waitFor(async () => (await ok(`${engineUrl}/health`)) && existsSync(env.E2E_FIXTURE_FILE), 120_000, () => engine.exitCode === null);
    if (!engineUp) { console.error(`[ui-family] the engine did not start; see ${join(work, "engine.log")}`); return 1; }
    const next = start("pnpm", ["exec", "next", "dev", "--port", adminPort], ADMIN, "next.log");
    const adminUp = await waitFor(() => ok(`${adminUrl}/sign-in`), 180_000, () => next.exitCode === null);
    if (!adminUp) { console.error(`[ui-family] next dev did not start; see ${join(work, "next.log")}`); return 1; }
    console.log(`[ui-family] ${family.name}: ${specs.length} spec files on ${family.engine}`);
    const pw = spawnSync("pnpm", ["exec", "playwright", "test", "--config", family.config, "--output", join(work, "test-results"), ...specs.map((s) => `tests/e2e/${s}`)], { cwd: ADMIN, env, stdio: "inherit" });
    return pw.status ?? 1;
  } finally {
    stop();
    removeFiles();
  }
}

if (import.meta.main) process.exit(await main());
