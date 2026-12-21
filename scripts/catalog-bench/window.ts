// Prints the raw rows and the placed result of one product list window, for debugging the port's paging (src/catalog/port.ts, listWindow).
// Usage: DATABASE_URL=... node scripts/catalog-bench/window.ts '<ProductListQuery JSON>' '<ProductWindowRequest JSON>' [--org 1]
import { createDb } from "../../src/db/client.ts";
import { createCatalogPort } from "../../src/catalog/port.ts";
import { seededOrgId } from "./seed.ts";

const args = process.argv.slice(2);
const org = seededOrgId(Number(args.includes("--org") ? args[args.indexOf("--org") + 1] : 1));
const { pool, db } = createDb(process.env.DATABASE_URL!, 2);
const w = await createCatalogPort(db, org).listWindow(JSON.parse(args[0]), JSON.parse(args[1]));
console.log({ ...w, at: [...w.at.entries()].sort(([a], [b]) => a - b) });
await pool.end();
