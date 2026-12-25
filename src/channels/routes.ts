// Admin routes of sales channels, under /admin/v1/orgs/:orgId. Writes are governed actions: the route checks the body with the parsers the executor uses.
import type { Hono } from "hono";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { channelRef, parseChannelCreate, parseChannelUpdate, parseProductChannels, parsePublicationInput, readChannel, readChannels, readProductChannels, readPublications } from "./channels.ts";

export function registerChannelRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write, id } = kit;
  const ref = (c: Parameters<typeof id>[0]) => channelRef(c.req.param("channelId"), "id");

  app.get(`${org}/channels`, read(async (db, orgId) => ({ channels: await readChannels(db, orgId) })));
  app.get(`${org}/channels/:channelId`, read(async (db, orgId, c) => ({ channel: await readChannel(db, orgId, ref(c)) })));
  app.post(`${org}/channels`, write("cm.channel.create", async (_orgId, body) => {
    parseChannelCreate(body);
    return { body };
  }));
  app.patch(`${org}/channels/:channelId`, write("cm.channel.update", async (_orgId, body, c) => {
    parseChannelUpdate(body);
    return { id: ref(c), body };
  }));
  app.get(`${org}/channels/:channelId/publications`, read(async (db, orgId, c) => {
    const type = c.req.query("resourceType") ?? "product";
    if (type !== "product" && type !== "collection") throw new UserError(400, "resourceType is product or collection", { field: "resourceType" });
    return readPublications(db, orgId, ref(c), type);
  }));
  app.put(`${org}/channels/:channelId/publications`, write("cm.channel.publish", async (_orgId, body, c) => {
    parsePublicationInput(body);
    return { id: ref(c), body };
  }));

  app.get(`${org}/products/:productId/channels`, read((db, orgId, c) => readProductChannels(db, orgId, id(c, "productId"))));
  app.put(`${org}/products/:productId/channels`, write("cm.channel.publish", async (_orgId, body, c) => {
    parseProductChannels(body);
    return { productId: id(c, "productId"), body };
  }));
}
