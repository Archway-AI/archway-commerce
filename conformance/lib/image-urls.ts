// The one normalisation the conformance harnesses apply to a response before comparing it with a recording.
//
// A recording holds the image URLs of the shop it was made on. Archway stores its own URL for each of those images, and the image mapping
// (scripts/lib/cloudinary-map.ts) says which source URL each stored one stands for.
// A string that equals a stored URL, exactly and as a whole, is replaced by the source URL it maps back to.
// Nothing else changes: a URL that is not in the mapping, a different transformation of a stored one, or a stored URL
// embedded inside longer text stays as it is and fails the comparison.
import { loadMapping, sourceUrlIndex } from "../../scripts/lib/cloudinary-map.ts";
import type { CloudinaryMapping } from "../../scripts/lib/cloudinary-map.ts";

let defaultIndex: Map<string, string> | undefined;

export type Restored<T> = { value: T; replaced: number };

/** `mapping` defaults to loadMapping(), read once. */
export function restoreSourceImageUrls<T>(input: T, mapping?: CloudinaryMapping): Restored<T> {
  const stored = mapping ? sourceUrlIndex(mapping) : (defaultIndex ??= sourceUrlIndex(loadMapping()));
  let replaced = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const source = stored.get(v);
      if (source === undefined) return v;
      replaced++;
      return source;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, child]) => [k, walk(child)]));
    return v;
  };
  return { value: walk(input) as T, replaced };
}
