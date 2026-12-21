// The shops load/seed.ts makes, derived from their number so load/run.ts finds them without a manifest.
import { createHash } from "node:crypto";

/** A valid UUID (version 4, variant 8) derived from `name`. */
function uuidOf(name: string): string {
  const h = createHash("sha1").update(`archway-load:${name}`).digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export function shopFor(n: number) {
  return {
    n,
    orgId: uuidOf(`org:${n}`),
    name: `Load shop ${n}`,
    token: `load-token-${n}`,
    locationId: (l: number) => uuidOf(`location:${n}:${l}`),
  };
}
