import { and, eq } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { channelDirectory } from "../channels/channels.ts";
import type { Queryable } from "../db/client.ts";
import { channelPublications } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";

// Publication assignments do not bump the parent version. Fingerprint the exact visibility
// to be copied, including built-in channels that have never needed a database row.
export async function duplicatePublications(db: Queryable, orgId: string, type: "product" | "collection", id: string, expected?: string) {
  const rows = await db.select({ id: channelPublications.channelId, published: channelPublications.published }).from(channelPublications)
    .where(and(eq(channelPublications.orgId, orgId), eq(channelPublications.resourceType, type), eq(channelPublications.resourceId, id)));
  const overrides = new Map(rows.map(row => [row.id, row.published]));
  const directory = await channelDirectory(db, orgId);
  const states = directory.map(row => ({
    channel: row.handle, autoPublish: row.autoPublish, override: row.id ? overrides.get(row.id) : undefined,
  })).sort((a, b) => a.channel.localeCompare(b.channel));
  const digest = paramsDigest({ states });
  if (expected !== undefined && expected !== digest) throw new WriteError(409, "Channel publications changed. Review the source before copying it.");
  // A product copy keeps exclusions but never inherits explicit grants to opt-in channels.
  const entries = states.flatMap(row => row.override === undefined || (type === "product" && row.override)
    ? [] : [{ channel: row.channel, published: row.override }]);
  return { digest, entries };
}
