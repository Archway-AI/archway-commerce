// A signer for tests and the conformance harness: what a platform does to sign a UCP request (RFC 9421, UCP 2026-08-25 "REST Request Signing" applied to MCP).
// Keys are made at run time; nothing here holds a private key, and nothing under src/ imports this file except tests.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { PlatformKey } from "../db/schema.ts";

export type TestPlatformKey = { kid: string; publicJwk: PlatformKey; privateKey: KeyObject; crv: "P-256" | "P-384" | "Ed25519" };

export function makeKey(kid: string, crv: "P-256" | "P-384" | "Ed25519" = "P-256"): TestPlatformKey {
  const pair = crv === "Ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("ec", { namedCurve: crv });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { kty: "EC" | "OKP"; crv: PlatformKey["crv"]; x: string; y?: string };
  return { kid, crv, privateKey: pair.privateKey, publicJwk: { kid, kty: jwk.kty, crv: jwk.crv, x: jwk.x, ...(jwk.y ? { y: jwk.y } : {}) } };
}

export type SignInput = {
  url: string; method?: string; body?: string; contentType?: string; headers?: Record<string, string>;
  key: TestPlatformKey; label?: string;
  /** The covered components. Default: everything UCP requires for this request. */
  components?: string[]; params?: Record<string, string | number>;
  /** Leave out `created` (it is added by default). */
  omitCreated?: boolean;
};

/** The headers to add to a request: Content-Digest, Signature-Input and Signature (and Content-Type, which the signature covers). */
export function signRequest(input: SignInput): Record<string, string> {
  const url = new URL(input.url);
  const method = (input.method ?? "POST").toUpperCase();
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  const body = input.body;
  if (body !== undefined) {
    headers["content-type"] = input.contentType ?? "application/json";
    headers["content-digest"] = `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
  }
  const components = input.components ?? [
    "@method", "@authority", "@path", ...(url.search ? ["@query"] : []),
    ...(headers["ucp-agent"] ? ["ucp-agent"] : []), ...(headers["idempotency-key"] ? ["idempotency-key"] : []),
    ...(body !== undefined ? ["content-digest", "content-type"] : []),
  ];
  const value = (name: string) => {
    switch (name) {
      case "@method": return method;
      case "@authority": return url.host.toLowerCase();
      case "@path": return url.pathname;
      case "@query": return url.search || "?";
      default: return headers[name];
    }
  };
  const params = { keyid: input.key.kid, ...(input.omitCreated ? {} : { created: Math.floor(Date.now() / 1000) }), ...(input.params ?? {}) };
  const serialised = `(${components.map((c) => `"${c}"`).join(" ")})${Object.entries(params).map(([k, v]) => `;${k}=${typeof v === "number" ? v : `"${v}"`}`).join("")}`;
  const base = [...components.map((c) => `"${c}": ${value(c)}`), `"@signature-params": ${serialised}`].join("\n");
  const key = input.key;
  const signature = key.crv === "Ed25519" ? sign(null, Buffer.from(base), key.privateKey)
    : sign(key.crv === "P-256" ? "sha256" : "sha384", Buffer.from(base), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  const label = input.label ?? "sig1";
  return { ...headers, "signature-input": `${label}=${serialised}`, signature: `${label}=:${signature.toString("base64")}:` };
}
