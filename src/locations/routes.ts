import type { Hono } from "hono";
import { userError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { optionalPageArgs, pageOf } from "../admin/paging.ts";
import { parseDeactivate, parseLocation } from "./input.ts";
import { readLocations } from "./manage.ts";

export function registerLocationRoutes(app: Hono, kit: AdminKit) {
  const { org, read, write, id } = kit;
  app.get(`${org}/locations`, read(async (db, orgId, c) => {
    const page = optionalPageArgs(c);
    const rows = await readLocations(db, orgId, undefined, page);
    if (!page) return { locations: rows };
    const { items, pageInfo } = pageOf(rows, page.limit);
    return { locations: items, pageInfo };
  }));
  app.get(`${org}/locations/:locationId`, read(async (db, orgId, c) => {
    const [location] = await readLocations(db, orgId, id(c, "locationId"));
    if (!location) throw userError(404, ["id"], "Location not found.", "NOT_FOUND");
    return { location };
  }));
  app.post(`${org}/locations`, write("cm.location.create", async (_orgId, body) => {
    parseLocation(body, true);
    return { body };
  }));
  app.patch(`${org}/locations/:locationId`, write("cm.location.update", async (_orgId, body, c) => {
    parseLocation(body, false);
    return { id: id(c, "locationId"), body };
  }));
  app.post(`${org}/locations/:locationId/activate`, write("cm.location.activate", async (_orgId, _body, c) => ({ id: id(c, "locationId") })));
  app.post(`${org}/locations/:locationId/make-default`, write("cm.location.set_default", async (_orgId, _body, c) => ({ id: id(c, "locationId") })));
  // locationDeactivate: `destinationLocationId` is where the stock goes; without it a location that holds stock is refused.
  app.post(`${org}/locations/:locationId/deactivate`, write("cm.location.deactivate", async (_orgId, body, c) => {
    parseDeactivate(body);
    return { id: id(c, "locationId"), body };
  }));
}
