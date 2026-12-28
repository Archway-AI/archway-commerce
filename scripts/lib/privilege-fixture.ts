import { randomBytes } from "node:crypto";
import pg from "pg";
import { bootstrapRuntimeDatabase, requirePostgres18, type BootstrapReport } from "../db-bootstrap-runtime.ts";

export async function withFixture<T>(
  url: string,
  run: (client: pg.Client, url: string, role: string, password: string, first: BootstrapReport) => Promise<T>,
): Promise<T> {
  const suffix = randomBytes(12).toString("hex");
  const database = `priv_${suffix}`;
  const appUser = `priv_app_${suffix}`;
  const appPassword = randomBytes(24).toString("hex");
  const target = new URL(url);
  target.searchParams.delete("database");
  target.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: target.href });
  const failures: unknown[] = [];
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    await admin.connect();
    await requirePostgres18(admin);
    // Only a successful CREATE authorizes the corresponding DROP.
    await admin.query(`CREATE DATABASE "${database}"`);
    cleanup.push(() => admin.query(`DROP DATABASE "${database}"`));
    await admin.query(`CREATE ROLE "${appUser}" NOLOGIN`);
    cleanup.push(() => admin.query(`DROP ROLE "${appUser}"`));

    target.pathname = `/${database}`;
    const catalog = new pg.Client({ connectionString: target.href });
    cleanup.unshift(() => catalog.end());
    if (catalog.database !== database) throw new Error("Fixture URL does not select the reserved database");
    await catalog.connect();
    await requirePostgres18(catalog);
    const first = await bootstrapRuntimeDatabase({ url: target.href, appUser, appPassword });
    return await run(catalog, target.href, appUser, appPassword, first);
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    const originalFailures = failures.length;
    cleanup.push(() => admin.end());
    for (const release of cleanup) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Privilege fixture failed during cleanup");
    if (failures.length > originalFailures) throw failures[0];
  }
}
