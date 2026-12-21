// Install section definitions and the demo landing page for one explicit shop.
import { createDb } from "../src/db/client.ts";
import { uuid } from "../src/admin/input.ts";
import { seedSections } from "../src/content/sections/seed.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const orgId = uuid(process.argv[2], "shop org ID (first argument)");
const { pool, db } = createDb(url);
try {
  console.log(JSON.stringify(await seedSections(db, orgId)));
} finally {
  await pool.end();
}
