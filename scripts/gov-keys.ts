// Makes, lists and revokes the keys that identify who calls the admin API (see src/governance/keys.ts and RUNBOOK "Governance modes").
// A new key is printed once, here, and never again: the database keeps only its hash.
// Usage (DATABASE_URL required; set it in the environment or your secret store):
//   node scripts/gov-keys.ts create --org <orgId> --kind person --role owner|staff --display "Name" [--expires-in-days N]
//   node scripts/gov-keys.ts create --org <orgId> --kind person --role owner|staff --principal-of <person key id> --display "Name (new key)"   (a rotation: same person, so four-eyes rules see one person)
//   node scripts/gov-keys.ts create --org <orgId> --kind agent --on-behalf-of <person key id> --display "Name" [--expires-in-days N]
//   node scripts/gov-keys.ts list   --org <orgId>
//   node scripts/gov-keys.ts revoke --org <orgId> --id <key id>      (also revokes the agent keys that act for it)
import { parseArgs } from "node:util";
import { createDb } from "../src/db/client.ts";
import { createKey, KeyError, listKeys, revokeKey } from "../src/governance/keys.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const { values, positionals } = parseArgs({
  options: {
    org: { type: "string" }, kind: { type: "string" }, role: { type: "string" }, display: { type: "string" }, "on-behalf-of": { type: "string" }, "principal-of": { type: "string" },
    "expires-in-days": { type: "string" }, id: { type: "string" },
  },
  allowPositionals: true,
});
const [command] = positionals;
const usage = (why: string): never => { throw new Error(`${why}\nUsage: gov-keys.ts create|list|revoke --org <orgId> ... (see the header of this file)`); };

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const orgId = values.org?.toLowerCase();
if (!orgId || !UUID.test(orgId)) usage("--org must be the org's UUID");

const { pool, db } = createDb(url, 2);
try {
  if (command === "create") {
    if (values.kind !== "person" && values.kind !== "agent") usage("--kind is person or agent");
    if (values.role !== undefined && values.role !== "owner" && values.role !== "staff") usage("--role is owner or staff (an agent's role is agent, set for it)");
    const days = values["expires-in-days"] === undefined ? undefined : Number(values["expires-in-days"]);
    if (days !== undefined && !(days > 0 && Number.isFinite(days))) usage("--expires-in-days must be a number above 0");
    try {
      const made = await createKey(db, {
        orgId: orgId!, kind: values.kind as "person" | "agent", role: values.role as "owner" | "staff" | undefined, display: values.display ?? "",
        onBehalfOf: values["on-behalf-of"]?.toLowerCase(), principalOf: values["principal-of"]?.toLowerCase(), expiresAt: days === undefined ? undefined : new Date(Date.now() + days * 86_400_000),
      });
      console.log(`id   ${made.id}`);
      console.log(`key  ${made.key}`);
      console.log("Keep the key now: it is not shown again. Send it as  Authorization: Bearer <key>");
    } catch (error) {
      if (!(error instanceof KeyError)) throw error;
      console.error(`REFUSED  ${error.message}`);
      process.exitCode = 1;
    }
  } else if (command === "list") {
    for (const k of await listKeys(db, orgId!)) {
      const state = k.revokedAt ? "REVOKED" : k.expiresAt && k.expiresAt <= new Date() ? "EXPIRED" : "active ";
      console.log(`${state}  ${k.id}  ${k.kind.padEnd(6)} ${k.role.padEnd(5)} ${k.display}  [person ${k.principalId}]${k.onBehalfOf ? `  (acts for ${k.onBehalfOf})` : ""}${k.expiresAt ? `  expires ${k.expiresAt.toISOString()}` : ""}`);
    }
  } else if (command === "revoke") {
    const id = values.id?.toLowerCase();
    if (!id || !UUID.test(id)) usage("--id must be a key id");
    const n = await revokeKey(db, orgId!, id!);
    console.log(n ? `revoked ${n} key(s)` : "no such key in this org");
    if (!n) process.exitCode = 1;
  } else usage("the command is create, list or revoke");
} finally {
  await pool.end();
}
