// Deployment jobs enumerate shop IDs. Each unit of work claims rows and loads credentials for one active shop.
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";

export async function activeShopIds(db: Db): Promise<string[]> {
  const { rows } = await db.execute<{ org_id: string }>(sql`
    select org_id from base.cm__shops where disabled_at is null order by org_id`);
  return rows.map(row => row.org_id);
}
