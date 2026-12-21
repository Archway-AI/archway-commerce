import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { splitStatements } from "./migration-sql.ts";

const activation = new URL("../../db/activation/", import.meta.url);
type Activation = [file: "grant_app_role.sql", role?: string]
  | [file: "tenant_rls.sql" | "revoke_public_lookups.sql" | "rollback_tenant_rls.sql"];

export function appRoleGrant(role: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error("appRoleGrant: a plain lower-case role name is expected");
  return readFileSync(new URL("grant_app_role.sql", activation), "utf8").replaceAll(':"app_role"', `"${role}"`);
}

/** Run the operator's command and return its notices. Keep the password out of the argument list. */
export async function runActivation(url: string, ...[file, role]: Activation): Promise<string> {
  const path = fileURLToPath(new URL(file, activation));
  const target = new URL(url);
  const env = target.password ? { ...process.env, PGPASSWORD: decodeURIComponent(target.password) } : process.env;
  target.password = "";
  const args = ["-X", target.href, "-v", "ON_ERROR_STOP=1"];
  if (file === "tenant_rls.sql") args.push("-v", "VERBOSITY=verbose");
  if (role !== undefined) args.push("-v", `app_role=${role}`);
  const result = spawnSync("psql", [...args, "-f", path], { env, encoding: "utf8", timeout: 30_000 });
  if (!result.error) {
    if (result.status !== 0) throw Object.assign(new Error(result.stderr), { status: result.status });
    return result.stderr;
  }
  if (!("code" in result.error) || result.error.code !== "ENOENT") throw result.error;

  // Without psql, each statement must still commit independently unless the file opens a transaction.
  const sql = role === undefined ? readFileSync(path, "utf8") : appRoleGrant(role);
  const client = new pg.Client({ connectionString: url });
  const notices: string[] = [];
  client.on("notice", (n) => notices.push(n.message ?? ""));
  await client.connect();
  try {
    for (const statement of splitStatements(sql)) await client.query(statement);
    return notices.join("\n");
  } catch (error) {
    if (!(error instanceof pg.DatabaseError)) throw error;
    throw Object.assign(new Error(`${error.code} ${error.message}`), { status: 3 });
  } finally {
    await client.end();
  }
}
