// Admin routes for Stripe Tax registrations and head-office origin settings, under /admin/v1/orgs/:orgId/tax.
// Reads talk to the TaxRegistrationPort directly (or report configured: false when omitted).
// Writes are governed actions (cm.tax.add_registration, cm.tax.expire_registration, cm.tax.set_origin).
import type { Hono } from "hono";
import { refusalBody, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { addRegistrationInput, expireRegistrationInput, registrationIdParam, registrationStatusQuery, setOriginInput } from "./input.ts";
import { createTaxOverrideInput, listTaxOverrides, readUsNexusThresholds, updateTaxOverrideInput } from "./nexus-overrides.ts";
import { TaxRegistrationError } from "./registrations.ts";
import type { TaxRegistrationPort } from "./registrations.ts";

export function registerTaxRegistrationRoutes(app: Hono, kit: AdminKit, deps: { taxRegistrations?: TaxRegistrationPort }): void {
  const { org, read, write, id, version } = kit;

  app.get(`${org}/tax/registrations`, async (c) => {
    try {
      id(c, "orgId");
      const status = registrationStatusQuery(c.req.query("status"));
      const { taxRegistrations } = deps;
      if (!taxRegistrations) return c.json({ configured: false, registrations: [], hasMore: false });
      const result = await taxRegistrations.listRegistrations({ status });
      return c.json({ configured: true, registrations: result.registrations, hasMore: result.hasMore });
    } catch (error) {
      if (error instanceof TaxRegistrationError) return c.json({ error: `Stripe: ${error.message}` }, error.status);
      if (error instanceof WriteError) return c.json(refusalBody(error), error.status);
      throw error;
    }
  });

  app.get(`${org}/tax/origin`, async (c) => {
    try {
      id(c, "orgId");
      const { taxRegistrations } = deps;
      if (!taxRegistrations) return c.json({ configured: false, origin: null });
      const settings = await taxRegistrations.getOrigin();
      return c.json({ configured: true, ...settings });
    } catch (error) {
      if (error instanceof TaxRegistrationError) return c.json({ error: `Stripe: ${error.message}` }, error.status);
      if (error instanceof WriteError) return c.json(refusalBody(error), error.status);
      throw error;
    }
  });

  app.post(`${org}/tax/registrations`, write("cm.tax.add_registration", async (_o, body) => {
    addRegistrationInput(body);
    return { body };
  }));

  app.post(`${org}/tax/registrations/:registrationId/expire`, write("cm.tax.expire_registration", async (_o, body, c) => {
    const registrationId = registrationIdParam(c.req.param("registrationId"));
    expireRegistrationInput(body);
    return { registrationId, body };
  }));

  app.put(`${org}/tax/origin`, write("cm.tax.set_origin", async (_o, body) => {
    setOriginInput(body);
    return { body };
  }));

  app.get(`${org}/tax/nexus`, read((db, orgId) => readUsNexusThresholds(db, orgId)));
  app.get(`${org}/tax/overrides`, read((db, orgId) => listTaxOverrides(db, orgId)));
  app.post(`${org}/tax/overrides`, write("cm.tax.create_override", async (_o, body) => {
    createTaxOverrideInput(body);
    return { body };
  }));
  app.patch(`${org}/tax/overrides/:overrideId`, write("cm.tax.update_override", async (_o, body, c) => {
    updateTaxOverrideInput(body);
    return { id: id(c, "overrideId"), expectedVersion: version(c, body), body };
  }));
  app.delete(`${org}/tax/overrides/:overrideId`, write("cm.tax.delete_override", async (_o, body, c) => ({
    id: id(c, "overrideId"),
    expectedVersion: version(c, body),
  })));
}
