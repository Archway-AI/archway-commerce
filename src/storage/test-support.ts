// The smallest files that carry each type's signature.
const ascii = (text: string) => new TextEncoder().encode(text);
const join = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

/** A zip's first local file header, stored without compression. */
export const zipEntry = (name: string) => join([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 0, 0], new Uint8Array(16), [name.length, 0, 0, 0], ascii(name));

export const PNG = join([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]);
export const MP4 = join([0, 0, 0, 20], ascii("ftypisom"), [0, 0, 2, 0], ascii("mp42"));
export const WEBM = join([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84], ascii("webm"));
export const GLB = join(ascii("glTF"), [2, 0, 0, 0, 12, 0, 0, 0]);
export const USDZ = zipEntry("chair.usdc");
