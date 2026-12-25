// ARCHWAY_SECRETS_KEY accepts one 32-byte base64 key, or {"active":"v2","keys":{"v1":"…","v2":"…"}}.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";

function readKeyring(): { active: string; keys: Record<string, string> } {
  const raw = process.env.ARCHWAY_SECRETS_KEY?.trim();
  try {
    if (!raw) throw new Error();
    if (raw.startsWith("{")) {
      const ring = JSON.parse(raw);
      if (typeof ring.active !== "string" || !ring.keys || !Object.hasOwn(ring.keys, ring.active)) throw new Error();
      return ring;
    }
    const active = createHash("sha256").update(Buffer.from(raw, "base64")).digest("hex").slice(0, 16);
    return { active, keys: { [active]: raw } };
  } catch {
    throw new Error("Shop secrets encryption key unavailable");
  }
}

function keyFor(id?: string, ring = readKeyring()) {
  const keyId = id ?? ring.active;
  if (!/^[\w.-]{1,64}$/.test(keyId) || !Object.hasOwn(ring.keys, keyId) || typeof ring.keys[keyId] !== "string") {
    throw new Error("Shop secrets encryption key unavailable");
  }
  const key = Buffer.from(ring.keys[keyId], "base64");
  if (key.length !== 32 || key.toString("base64") !== ring.keys[keyId]) throw new Error("Shop secrets encryption key unavailable");
  return { key, keyId };
}

export const activeKekId = () => keyFor().keyId;

function reference(key: Buffer, orgId: string, name: string, idempotencyKey: string, value: string) {
  return createHmac("sha256", key).update(JSON.stringify(["proposal", orgId, name, idempotencyKey, value])).digest("hex");
}

/**
 * A 32-byte key for one purpose, HKDF-SHA256 from the deployment's active key (ARCHWAY_SECRETS_KEY) with `info` as the context. Unlike keyedDigest it
 * fails closed: it throws "Shop secrets encryption key unavailable" when no valid key is configured, so a caller never keys a stored value with a guessable fallback.
 */
export function deriveKey(info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", keyFor().key, Buffer.alloc(0), info, 32));
}

let processKey: Buffer | undefined;

/**
 * A keyed digest of `value` for one shop and one purpose: HMAC-SHA256 under the deployment's active key (ARCHWAY_SECRETS_KEY), never the bare hash.
 * A bare hash of a short low-entropy value can be recomputed for every guess and compared, so a digest that is handed to a reader who may not see the
 * value must be keyed. The shop and the purpose are in the message, so one shop's digest says nothing about another's. A key rotation changes the
 * digest once: a caller that sends back an old one is refused as stale and reads again. With no key configured (a local or test engine without secrets)
 * the key is random for this process, so the digest is still unguessable, and stable until the process restarts. Never throws: a read must not fail on it.
 */
export function keyedDigest(orgId: string, purpose: string, value: unknown): string {
  let key: Buffer;
  try { key = keyFor().key; } catch { key = processKey ??= randomBytes(32); }
  return createHmac("sha256", key).update(JSON.stringify(["digest", purpose, orgId, value])).digest("hex");
}

/** Retry verification survives a change of active key. Low-entropy credentials never have an unkeyed digest in the ledger. */
export function proposalReferences(orgId: string, name: string, idempotencyKey: string, value: string) {
  const ring = readKeyring();
  return Object.keys(ring.keys).map(id => reference(keyFor(id, ring).key, orgId, name, idempotencyKey, value));
}

/** AES-256-GCM under `key`, bound to `aad`: base64 of the 12-byte IV, the 16-byte tag and the ciphertext. */
function seal(key: Buffer, aad: string, plaintext: string | Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

/** Opens what `seal` made under the same key and AAD. Throws on any fault: a wrong key, AAD or tag, or damaged bytes. */
function unseal(key: Buffer, aad: string, sealed: string): Buffer {
  const bytes = Buffer.from(sealed, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}

export function sealSecret(orgId: string, name: string, value: string, idempotencyKey: string) {
  const { key, keyId } = keyFor();
  const ciphertext = seal(key, JSON.stringify([orgId, name, keyId]), value);
  // A retry can refer to the same encrypted proposal without putting a hash of a low-entropy secret in the ledger.
  const ref = reference(key, orgId, name, idempotencyKey, value);
  return { name, ref, keyId, ciphertext };
}

/** A stored secret that cannot be opened: its ciphertext is damaged, or it was sealed under a key the keyring does not have. A fault of the row, not the deployment. */
export class UnreadableSecret extends Error {
  constructor(message = "Stored shop secret could not be opened") { super(message); this.name = "UnreadableSecret"; }
}

// Per-shop data encryption keys (db/0850, src/shop/shop-keys.ts). A secret sealed under one names it in key_id as `dek:<id>`; the deployment's
// own key ids never hold a colon (keyFor), so the two never collide. A DEK is 32 random bytes kept only wrapped under the deployment's active key,
// bound to its shop, its id and the wrapping key's id, so a wrapped DEK copied to another shop or row does not open.
export const isDekKeyId = (keyId: string): boolean => keyId.startsWith("dek:");
const dekWrapAad = (orgId: string, dekKeyId: string, kekId: string) => JSON.stringify(["shop-dek", orgId, dekKeyId, kekId]);

export function wrapShopDek(orgId: string, dekKeyId: string, rawDek: Buffer) {
  if (!isDekKeyId(dekKeyId) || rawDek.length !== 32) throw new Error("Invalid shop data encryption key");
  const { key, keyId: kekId } = keyFor();
  return { keyId: dekKeyId, kekId, wrappedDek: seal(key, dekWrapAad(orgId, dekKeyId, kekId), rawDek) };
}

/** The 32-byte DEK of a cm__shop_keys row. Throws UnreadableSecret for a destroyed row or any fault of the row, a plain Error with no keyring. */
export function unwrapShopDek(orgId: string, row: { keyId: string; kekId: string; wrappedDek: string; destroyedAt?: Date | null }): Buffer {
  const ring = readKeyring();
  if (row.destroyedAt || !row.wrappedDek || !isDekKeyId(row.keyId)) throw new UnreadableSecret("Shop data encryption key destroyed or invalid");
  let kek: Buffer;
  try { kek = keyFor(row.kekId, ring).key; } catch { throw new UnreadableSecret("Shop secrets encryption key unavailable"); }
  let dek: Buffer;
  try { dek = unseal(kek, dekWrapAad(orgId, row.keyId, row.kekId), row.wrappedDek); } catch { throw new UnreadableSecret("Shop data encryption key could not be opened"); }
  if (dek.length !== 32) throw new UnreadableSecret("Shop data encryption key could not be opened");
  return dek;
}

export function sealShopValue(orgId: string, name: string, value: string, dek: { keyId: string; key: Buffer }) {
  if (!isDekKeyId(dek.keyId) || dek.key.length !== 32) throw new Error("Invalid shop data encryption key");
  return seal(dek.key, JSON.stringify([orgId, name, dek.keyId]), value);
}

/** sealSecret under a shop's DEK instead of the deployment key. `ref` is the same keyed reference, so proposalReferences still finds a retry. */
export function sealSecretWithDek(orgId: string, name: string, value: string, idempotencyKey: string, dek: { keyId: string; key: Buffer }) {
  const ciphertext = sealShopValue(orgId, name, value, dek);
  const ref = reference(keyFor().key, orgId, name, idempotencyKey, value);
  return { name, ref, keyId: dek.keyId, ciphertext };
}

/**
 * Throws UnreadableSecret for a fault of the row, and a plain Error when the deployment has no usable keyring at all. A secret sealed under a shop
 * DEK opens with that DEK from `deks` (loadShopDeks); a DEK that is missing (never loaded, destroyed) leaves it unreadable.
 */
export function openSecret(orgId: string, sealed: { name: string; keyId: string; ciphertext: string }, deks?: ReadonlyMap<string, Buffer>): string {
  const aad = JSON.stringify([orgId, sealed.name, sealed.keyId]);
  if (isDekKeyId(sealed.keyId)) {
    const dek = deks?.get(sealed.keyId);
    if (!dek) throw new UnreadableSecret("Shop data encryption key unavailable");
    try { return unseal(dek, aad, sealed.ciphertext).toString("utf8"); } catch { throw new UnreadableSecret(); }
  }
  const ring = readKeyring();
  let key: Buffer;
  try { key = keyFor(sealed.keyId, ring).key; } catch { throw new UnreadableSecret("Shop secrets encryption key unavailable"); }
  try {
    return unseal(key, aad, sealed.ciphertext).toString("utf8");
  } catch {
    throw new UnreadableSecret();
  }
}
