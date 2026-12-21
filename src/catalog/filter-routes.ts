// Admin routes for the storefront filter settings: which filters show on collection and search pages, in what order, under what label.
// Both writes are the governed action `cm.filter.configure`; the writes themselves are in filters.ts.
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { expectedDigestOf, filterRows, filtersDigest, listFilters } from "./filters.ts";

export function registerFilterRoutes(app: Hono, kit: AdminKit): void {
  const { org } = kit;

  // `digest` stands for the list as shown: send it back as `expectedDigest` to write only if the list is still this one.
  app.get(`${org}/filters/settings`, kit.read(async (db, orgId) => {
    const filters = await listFilters(db, orgId);
    return { filters, digest: filtersDigest(filters) };
  }));

  // Replaces the whole list; the array order is the display order. `expectedDigest` (optional) is the digest the caller read: the executor refuses the
  // write with a 409 when the list is not that one any more, also when the request was held and is approved later.
  app.put(`${org}/filters/settings`, kit.write("cm.filter.configure", async (orgId, body) => {
    await filterRows(kit.db, orgId, body);
    const { expectedDigest, ...rest } = body;
    const digest = expectedDigestOf(expectedDigest);
    return { body: rest, ...(digest === undefined ? {} : { expectedDigest: digest }) };
  }));

  // Adds the usual filters that are not set yet: availability, price, type, vendor, tag, and the shop's most used option names.
  app.post(`${org}/filters/defaults`, kit.write("cm.filter.configure", async (_orgId, body) => {
    const digest = expectedDigestOf(body.expectedDigest);
    return { defaults: true, ...(digest === undefined ? {} : { expectedDigest: digest }) };
  }));
}
