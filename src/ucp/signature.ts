// HTTP Message Signatures (RFC 9421) for UCP requests, as UCP 2026-08-25 "Message Signatures" specifies them.
//
// Two layers. `verifySignature` is plain RFC 9421: it rebuilds the signature base from the components the signer covered and checks the signature against
// one public key (ES256, ES384 or Ed25519; the algorithm comes from the key, and an `alg` parameter, when sent, must agree with it). `verifyUcpRequest` adds
// what UCP requires on top: the covered components a request must carry (method, authority, path, query, body digest and type, and every integrity header
// that is present), and the body digest itself, computed over the raw bytes. The key comes from the shop's registry of approved platforms, never from the
// network, so verifying never makes an outbound request.
//
// The verifier trusts nothing the signer says about itself except which key it used (`keyid`): the covered list and parameters are read from the
// request, but a signature that leaves out a required component is refused, and the base is built from this server's own view of the request
// (its method, host and path), so a signature made for another host or path does not verify here.
import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { PlatformKey } from "../db/schema.ts";

export type SignatureCode = "signature_missing" | "signature_invalid" | "key_not_found" | "digest_mismatch" | "algorithm_unsupported";
export type Failure = { ok: false; code: SignatureCode; message: string };
export type Verified = { ok: true; label: string; keyid: string; components: string[]; params: Record<string, string | number | boolean> };

/** What the verifier knows about the request. `headers` answers a field's combined value (lower-case name), or undefined. */
export type SignedMessage = {
  method?: string; authority?: string; path?: string; query?: string; status?: number;
  header: (name: string) => string | undefined;
};

const fail = (code: SignatureCode, message: string): Failure => ({ ok: false, code, message });

// ---- RFC 8941 structured fields: only what Signature-Input and Signature use ------------------------------

type Param = string | number | boolean;
type Member = { label: string; components: string[]; params: Record<string, Param>; raw: string };

/** Splits a dictionary at the commas that are not inside quotes or parentheses. */
function splitMembers(text: string): string[] {
  const out: string[] = [];
  let depth = 0, quoted = false, start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === "\\") i++; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out.map((m) => m.trim()).filter(Boolean);
}

function readString(text: string, at: number): { value: string; end: number } | null {
  if (text[at] !== '"') return null;
  let value = "";
  for (let i = at + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { const next = text[++i]; if (next !== '"' && next !== "\\") return null; value += next; }
    else if (ch === '"') return { value, end: i + 1 };
    else if (ch < " " || ch > "~") return null;
    else value += ch;
  }
  return null;
}

/** `sig1=("@method" "@path");keyid="k";created=1`, any number of members. A malformed header yields null: it carries no signature. */
export function parseSignatureInput(header: string): Member[] | null {
  const members: Member[] = [];
  for (const raw of splitMembers(header)) {
    const eq = raw.indexOf("=");
    if (eq < 1) return null;
    const label = raw.slice(0, eq);
    if (!/^[a-z*][a-z0-9_\-.*]*$/.test(label)) return null;
    const rest = raw.slice(eq + 1).trim();
    if (rest[0] !== "(") return null;
    const components: string[] = [];
    let i = 1;
    for (;;) {
      while (rest[i] === " ") i++;
      if (rest[i] === ")") { i++; break; }
      const s = readString(rest, i);
      if (!s) return null;
      components.push(s.value);
      i = s.end;
      if (rest[i] === ";") return null; // a component with parameters (;sf, ;key=, ;req) is not one this verifier evaluates
      if (rest[i] !== " " && rest[i] !== ")") return null;
    }
    const params: Record<string, Param> = {};
    while (i < rest.length) {
      if (rest[i] !== ";") return null;
      i++;
      const key = /^[a-z*][a-z0-9_\-.*]*/.exec(rest.slice(i))?.[0];
      if (!key) return null;
      i += key.length;
      if (rest[i] !== "=") { params[key] = true; continue; }
      i++;
      if (rest[i] === '"') { const s = readString(rest, i); if (!s) return null; params[key] = s.value; i = s.end; continue; }
      const num = /^-?\d{1,15}/.exec(rest.slice(i))?.[0];
      if (!num) return null;
      params[key] = Number(num);
      i += num.length;
    }
    if (members.some((m) => m.label === label)) return null;
    members.push({ label, components, params, raw: rest });
  }
  return members.length ? members : null;
}

/** `sig1=:base64:`, any number of members: label to bytes. */
export function parseSignatureValues(header: string): Map<string, Buffer> | null {
  const out = new Map<string, Buffer>();
  for (const member of splitMembers(header)) {
    const m = /^([a-z*][a-z0-9_\-.*]*)=:([A-Za-z0-9+/]*={0,2}):$/.exec(member);
    if (!m) return null;
    out.set(m[1], Buffer.from(m[2], "base64"));
  }
  return out.size ? out : null;
}

// ---- the signature base (RFC 9421 section 2.5) ------------------------------------------------------------

const DERIVED = new Set(["@method", "@authority", "@path", "@query", "@status"]);

function componentValue(name: string, msg: SignedMessage): string | null {
  switch (name) {
    case "@method": return msg.method ?? null;
    case "@authority": return msg.authority ?? null;
    case "@path": return msg.path ?? null;
    case "@query": return msg.query === undefined ? null : msg.query.startsWith("?") ? msg.query : `?${msg.query}`;
    case "@status": return msg.status === undefined ? null : String(msg.status);
    default: return name.startsWith("@") ? null : msg.header(name) ?? null;
  }
}

function signatureBase(member: Member, msg: SignedMessage): string | Failure {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const name of member.components) {
    if (name !== name.toLowerCase()) return fail("signature_invalid", `covered component ${name} must be lower-case`);
    if (seen.has(name)) return fail("signature_invalid", `covered component ${name} appears twice`);
    seen.add(name);
    if (name.startsWith("@") && !DERIVED.has(name)) return fail("signature_invalid", `covered component ${name} is not supported`);
    const value = componentValue(name, msg);
    if (value === null) return fail("signature_invalid", `covered component ${name} is not in the request`);
    if (/[\r\n]/.test(value)) return fail("signature_invalid", `covered component ${name} holds a line break`);
    lines.push(`"${name}": ${value}`);
  }
  lines.push(`"@signature-params": ${member.raw}`);
  return lines.join("\n");
}

// ---- keys -----------------------------------------------------------------------------------------------

const ALG_OF: Record<string, string> = { "ecdsa-p256-sha256": "P-256", "ecdsa-p384-sha384": "P-384", ed25519: "Ed25519" };
const CURVES: Record<string, { kty: "EC" | "OKP"; hash: string | null; size: number }> = {
  "P-256": { kty: "EC", hash: "sha256", size: 64 }, "P-384": { kty: "EC", hash: "sha384", size: 96 }, Ed25519: { kty: "OKP", hash: null, size: 64 },
};

/** A key object from a stored public JWK, or null when it is not a key this verifier can use. Only the public members are passed on. */
export function publicKeyOf(jwk: PlatformKey): { key: KeyObject; crv: string } | null {
  const spec = CURVES[jwk.crv];
  if (!spec || spec.kty !== jwk.kty) return null;
  try {
    const key = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, ...(jwk.y ? { y: jwk.y } : {}) }, format: "jwk" });
    return { key, crv: jwk.crv };
  } catch { return null; }
}

// ---- verification -----------------------------------------------------------------------------------------

/**
 * One signature, plain RFC 9421: the first member of `Signature-Input` whose `keyid` names one of `keys` and whose covered components can be evaluated,
 * checked against that key. A request that names the right key but carries a bad signature fails; one that names no key of the signer's fails with key_not_found.
 */
export function verifySignature(msg: SignedMessage, keys: PlatformKey[]): Verified | Failure {
  const inputHeader = msg.header("signature-input");
  const valueHeader = msg.header("signature");
  if (!inputHeader || !valueHeader) return fail("signature_missing", "Signature-Input and Signature are both required");
  const members = parseSignatureInput(inputHeader);
  const values = parseSignatureValues(valueHeader);
  if (!members || !values) return fail("signature_invalid", "Signature-Input or Signature is not well formed");
  let first: Failure | null = null;
  for (const member of members) {
    const keyid = member.params.keyid;
    const signature = values.get(member.label);
    if (typeof keyid !== "string" || !signature) { first ??= fail("signature_invalid", `signature ${member.label} has no keyid or no value`); continue; }
    const jwk = keys.find((k) => k.kid === keyid);
    if (!jwk) { first ??= fail("key_not_found", `key ${keyid} is not one of this platform's registered keys`); continue; }
    const usable = publicKeyOf(jwk);
    if (!usable) { first ??= fail("algorithm_unsupported", `key ${keyid} is not a P-256, P-384 or Ed25519 public key`); continue; }
    const alg = member.params.alg;
    if (alg !== undefined && (typeof alg !== "string" || !(alg in ALG_OF))) { first ??= fail("algorithm_unsupported", "the signature names an algorithm this server does not verify"); continue; }
    if (typeof alg === "string" && ALG_OF[alg] !== usable.crv) { first ??= fail("signature_invalid", `the signature's algorithm does not match key ${keyid}`); continue; }
    const expires = member.params.expires;
    if (expires !== undefined && typeof expires !== "number") { first ??= fail("signature_invalid", "expires must be a number of seconds"); continue; }
    if (member.params.created !== undefined && typeof member.params.created !== "number") { first ??= fail("signature_invalid", "created must be a number of seconds"); continue; }
    if (typeof expires === "number" && expires * 1000 < Date.now()) { first ??= fail("signature_invalid", "the signature has expired"); continue; }
    const base = signatureBase(member, msg);
    if (typeof base !== "string") { first ??= base; continue; }
    const spec = CURVES[usable.crv];
    if (signature.length !== spec.size) { first ??= fail("signature_invalid", "the signature has the wrong length for its key"); continue; }
    let good = false;
    try { good = verify(spec.hash, Buffer.from(base, "utf8"), spec.kty === "EC" ? { key: usable.key, dsaEncoding: "ieee-p1363" } : usable.key, signature); } catch { good = false; }
    if (!good) { first ??= fail("signature_invalid", `signature verification failed for key ${keyid}`); continue; }
    return { ok: true, label: member.label, keyid, components: member.components, params: member.params };
  }
  return first ?? fail("signature_invalid", "no signature could be verified");
}

/** The digest header's sha-256 value for these bytes, as RFC 9530 writes it. */
export const contentDigestOf = (body: Uint8Array) => `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;

/** The sha-256 member of a Content-Digest header, or null. Other algorithms in the same field are ignored: UCP requires sha-256. */
function sha256Member(header: string): Buffer | null {
  for (const member of splitMembers(header)) {
    const m = /^sha-256=:([A-Za-z0-9+/]*={0,2}):$/.exec(member);
    if (m) return Buffer.from(m[1], "base64");
  }
  return null;
}

export type UcpRequest = SignedMessage & { body: Uint8Array };

/**
 * A UCP request's signature: the RFC 9421 check, the covered components UCP requires, and the body digest over the raw bytes. `keys` are the registered
 * platform's keys. Never run this on a request that carries no `Signature` header: an unsigned request is simply unsigned (the caller decides whether
 * its tool needs a signature).
 */
export function verifyUcpRequest(req: UcpRequest, keys: PlatformKey[]): Verified | Failure {
  const result = verifySignature(req, keys);
  if (!result.ok) return result;
  const covered = new Set(result.components);
  const required = ["@method", "@authority", "@path"];
  if (req.query) required.push("@query");
  if (req.body.length) required.push("content-digest", "content-type");
  // The headers that select the shop (a storefront token) or name the caller must be covered when sent, or a captured signature could be replayed at another shop by swapping them.
  for (const h of ["idempotency-key", "ucp-agent", "signature-agent", "x-shopify-storefront-access-token", "shopify-storefront-private-token"]) if (req.header(h) !== undefined) required.push(h);
  for (const name of required) {
    // A signature that leaves out what binds the target, the body or a header the request carries does not authenticate the request.
    if (!covered.has(name)) return fail("signature_invalid", `the signature does not cover ${name}`);
  }
  if (covered.has("content-digest")) {
    const header = req.header("content-digest");
    const sent = header ? sha256Member(header) : null;
    const actual = createHash("sha256").update(req.body).digest();
    if (!sent || sent.length !== actual.length || !timingSafeEqual(sent, actual)) return fail("digest_mismatch", "Content-Digest does not match the body");
  }
  return result;
}
