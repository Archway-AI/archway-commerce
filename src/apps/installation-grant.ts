import { and, eq, isNull } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { appInstallations } from "../db/schema.ts";

export async function installationGrant(db: Queryable, orgId: string, appId: string, lock = false) {
  const t = appInstallations;
  const query = db.select({ id: t.id, scopes: t.grantedScopes }).from(t)
    .where(and(eq(t.orgId, orgId), eq(t.appId, appId), isNull(t.uninstalledAt)));
  const [grant] = await (lock ? query.for("share") : query);
  return grant;
}
