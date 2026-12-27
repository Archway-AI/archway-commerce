import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import {
  appInstallations, apps, cartTransforms, cartValidations, deliveryCustomizations, paymentCustomizations,
  platformApps, shopFunctions,
} from "../db/schema.ts";
import { deploymentScope } from "../functions/store.ts";
import { CART_TRANSFORM_TARGET } from "../functions/targets.ts";
import { functionUi } from "../functions/ui.ts";
import { checkRedirectUrl, type AppRow } from "./store.ts";

type Setting = {
  id: string;
  title: string;
  apiType: string;
  description: string | null;
  createUrl: string | null;
  owners: { id: string; title: string; detailsUrl: string }[];
};

// Only a direct deployment has a registration lifecycle in the Admin. A source
// app's ordinary functions are managed by upgrading its manifest.
export async function functionSettings(db: Db, app: AppRow, installationId: string): Promise<Setting[]> {
  let base: URL;
  try {
    base = new URL(checkRedirectUrl(app.appUrl));
  } catch {
    return [];
  }
  base.search = "";
  if (!base.pathname.endsWith("/")) base.pathname += "/";

  const live = appInstallations;
  const fn = shopFunctions;
  const registration = (table: typeof cartValidations | typeof paymentCustomizations | typeof deliveryCustomizations | typeof cartTransforms) => and(
    eq(table.orgId, fn.orgId), eq(table.appId, fn.appId), eq(table.installationId, live.id), eq(table.functionId, fn.id),
    "deletedAt" in table ? isNull(table.deletedAt) : undefined,
  );
  // Get links, owners and current grants from one snapshot. Each function has
  // exactly one target, so only one registration table can contribute rows.
  const rows = await withOrg(app.orgId, () => db.select({
    id: fn.id, title: fn.title, apiType: fn.apiType, description: fn.description, ui: fn.ui,
    target: fn.target, scopes: live.grantedScopes, platformScopes: platformApps.requestedScopes,
    delivery: { id: deliveryCustomizations.id, title: deliveryCustomizations.title },
    payment: { id: paymentCustomizations.id, title: paymentCustomizations.title },
    validation: { id: cartValidations.id, title: cartValidations.title },
    transformId: cartTransforms.id,
  }).from(fn).innerJoin(live, and(
    eq(live.orgId, fn.orgId), eq(live.appId, fn.appId), eq(live.id, installationId), isNull(live.uninstalledAt),
  )).innerJoin(apps, and(eq(apps.orgId, live.orgId), eq(apps.id, live.appId), eq(apps.version, app.version)))
    .leftJoin(platformApps, eq(platformApps.id, apps.platformAppId))
    .leftJoin(deliveryCustomizations, registration(deliveryCustomizations))
    .leftJoin(paymentCustomizations, registration(paymentCustomizations))
    .leftJoin(cartValidations, registration(cartValidations))
    .leftJoin(cartTransforms, registration(cartTransforms))
    .where(and(
      eq(fn.orgId, app.orgId), eq(fn.appId, app.id), isNull(platformApps.disabledAt),
      or(isNull(apps.platformAppId), eq(platformApps.appUrl, apps.appUrl)),
      or(eq(fn.deliveryInstallationId, live.id), eq(fn.paymentInstallationId, live.id),
        eq(fn.validationInstallationId, live.id), eq(fn.target, CART_TRANSFORM_TARGET)),
    )).orderBy(asc(fn.createdAt), asc(fn.id), asc(deliveryCustomizations.id), asc(paymentCustomizations.id), asc(cartValidations.id)));

  const settings = new Map<string, Setting>();
  const hasTransform = rows.some(row => row.transformId);
  for (const row of rows) {
    const scope = deploymentScope(row.target);
    if (!scope || !row.scopes.includes(scope) || (row.platformScopes && !row.platformScopes.includes(scope))) continue;
    let ui;
    try {
      ui = functionUi(row.ui);
    } catch {
      continue;
    }
    const { id, title, apiType, description } = row;
    const owner = row.delivery ?? row.payment ?? row.validation ?? (row.transformId ? { id: row.transformId, title } : null);
    // A cart transform consumes the single registration slot for this installation.
    const canCreate = ui.enableCreate && !(row.target === CART_TRANSFORM_TARGET && hasTransform);
    if (!owner && !canCreate) continue;
    const createUrl = canCreate ? new URL("." + ui.paths.create, base).href : null;
    const setting: Setting = settings.get(id) ?? { id, title, apiType, description, createUrl, owners: [] };
    if (owner) {
      const path = ui.paths.details.replaceAll(":id", owner.id);
      setting.owners.push({ ...owner, detailsUrl: new URL("." + path, base).href });
    }
    settings.set(id, setting);
  }
  return Array.from(settings.values());
}
