// Admin routes for Shopify-compatible Wasm functions under /admin/v1/orgs/:orgId/functions:
// reads for installed functions and execution run logs, and governed writes to install, enable,
// or disable a function.
import type { Hono } from "hono";
import { userError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { credentialOf } from "../governance/auth.ts";
import { requirePerson } from "../governance/person-only.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { installFunctionInput } from "./admin-input.ts";
import { getFunction, listFunctionRuns, listFunctions, deploymentInstallation } from "./store.ts";

function parseRunsLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw userError(400, ["limit"], "limit must be a positive integer", "INVALID");
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw userError(400, ["limit"], "limit must be a positive integer", "INVALID");
  }
  return n;
}

export function registerFunctionRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id, version } = kit;

  app.get(`${org}/functions`, read((db, orgId) => listFunctions(db, orgId)));
  app.get(`${org}/functions/:functionId`, read((db, orgId, c) => getFunction(db, orgId, id(c, "functionId"))));
  app.get(`${org}/functions/:functionId/runs`, read((db, orgId, c) =>
    listFunctionRuns(db, orgId, id(c, "functionId"), parseRunsLimit(c.req.query("limit")), mayReadPersonalData(credentialOf(c))),
  ));

  app.post(`${org}/functions`, write("cm.function.install", async (orgId, body, c) => {
    requirePerson(credentialOf(c).actor, "install a function");
    const input = installFunctionInput(body);
    return input.appId ? { body, installationId: await deploymentInstallation(kit.db, orgId, input.appId, input.target) } : { body };
  }));
  app.post(`${org}/functions/:functionId/enable`, write("cm.function.enable", async (_o, body, c) => ({
    id: id(c, "functionId"), expectedVersion: version(c, body),
  })));
  app.post(`${org}/functions/:functionId/disable`, write("cm.function.disable", async (_o, body, c) => ({
    id: id(c, "functionId"), expectedVersion: version(c, body),
  })));
  app.delete(`${org}/functions/:functionId`, write("cm.function.delete", async (_o, body, c) => {
    const rawVersion = c.req.query("expectedVersion") ?? body.expectedVersion;
    return {
      id: id(c, "functionId"),
      ...(rawVersion !== undefined ? { expectedVersion: version(c, body) } : {}),
    };
  }));
}
