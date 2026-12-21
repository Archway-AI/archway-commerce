// RFC 9421 verification: the RFC's own Appendix B test messages (Ed25519 and ECDSA P-256), then UCP's rules on a request signed with keys made here.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PlatformKey } from "../db/schema.ts";
import { contentDigestOf, parseSignatureInput, verifySignature, verifyUcpRequest } from "./signature.ts";
import { makeKey, signRequest } from "./signing-support.ts";
import type { SignedMessage } from "./signature.ts";

const headersOf = (h: Record<string, string>) => (name: string) => h[name.toLowerCase()];

describe("RFC 9421 Appendix B vectors", () => {
  // B.1.4 test-key-ed25519 (public half only) and B.2.6, a request signed with it.
  const ed: PlatformKey = { kid: "test-key-ed25519", kty: "OKP", crv: "Ed25519", x: "JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs" };
  const b26: SignedMessage = {
    method: "POST", authority: "example.com", path: "/foo", query: "?param=Value&Pet=dog",
    header: headersOf({
      date: "Tue, 20 Apr 2021 02:07:55 GMT", "content-type": "application/json", "content-length": "18",
      "signature-input": `sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"`,
      signature: "sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:",
    }),
  };

  test("B.2.6, a request signed with Ed25519, verifies", () => {
    const r = verifySignature(b26, [ed]);
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("a changed covered value, host or method breaks it", () => {
    for (const change of [{ authority: "evil.example" }, { method: "PUT" }, { path: "/bar" }] as Partial<SignedMessage>[]) {
      const r = verifySignature({ ...b26, ...change }, [ed]);
      assert.equal(r.ok, false);
      assert.equal(r.ok ? "" : r.code, "signature_invalid");
    }
    const swapped = { ...b26, header: (n: string) => (n === "content-length" ? "19" : b26.header(n)) };
    assert.equal(verifySignature(swapped, [ed]).ok, false);
  });

  // B.1.3 test-key-ecc-p256 (public half) and B.2.4, a response signed with it (the base uses @status).
  const p256: PlatformKey = { kid: "test-key-ecc-p256", kty: "EC", crv: "P-256", x: "qIVYZVLCrPZHGHjP17CTW0_-D9Lfw0EkjqF7xB4FivA", y: "Mc4nN9LTDOBhfoUeg8Ye9WedFRhnZXZJA12Qp0zZ6F0" };
  const b24: SignedMessage = {
    status: 200,
    header: headersOf({
      "content-type": "application/json", "content-length": "23",
      "content-digest": "sha-512=:mEWXIS7MaLRuGgxOBdODa3xqM1XdEvxoYhvlCFJ41QJgJc4GTsPp29l5oGX69wWdXymyU0rjJuahq4l5aGgfLQ==:",
      "signature-input": `sig-b24=("@status" "content-type" "content-digest" "content-length");created=1618884473;keyid="test-key-ecc-p256"`,
      signature: "sig-b24=:wNmSUAhwb5LxtOtOpNa6W5xj067m5hFrj0XQ4fvpaCLx0NKocgPquLgyahnzDnDAUy5eCdlYUEkLIj+32oiasw==:",
    }),
  };

  test("B.2.4, a message signed with ECDSA P-256 (raw r||s), verifies", () => {
    const r = verifySignature(b24, [p256]);
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  test("the wrong key does not verify, and an unknown key id is key_not_found", () => {
    const other = makeKey("test-key-ecc-p256");
    assert.equal(verifySignature(b24, [other.publicJwk]).ok, false);
    const r = verifySignature(b24, [{ ...p256, kid: "another" }]);
    assert.equal(r.ok ? "" : r.code, "key_not_found");
  });

  test("an Ed25519 key cannot be used for an ECDSA signature, nor the reverse", () => {
    assert.equal(verifySignature(b24, [{ ...ed, kid: "test-key-ecc-p256" }]).ok, false);
  });
});

describe("Signature-Input parsing", () => {
  test("members, parameters, and rejects of what it will not evaluate", () => {
    const m = parseSignatureInput(`a=("@method" "x-y");keyid="k, 1";created=5, b=("@path");keyid="k2"`);
    assert.equal(m?.length, 2);
    assert.deepEqual(m?.[0].components, ["@method", "x-y"]);
    assert.equal(m?.[0].params.keyid, "k, 1");
    assert.equal(m?.[0].params.created, 5);
    assert.equal(parseSignatureInput(`a=("@query-param";name="x")`), null);
    assert.equal(parseSignatureInput(`a=("@method"`), null);
    assert.equal(parseSignatureInput(`nonsense`), null);
    assert.equal(parseSignatureInput(`a=("@path"),a=("@path")`), null, "a label twice");
  });
});

describe("UCP's rules on top of RFC 9421", () => {
  const key = makeKey("platform-2026");
  const url = "https://shop.example/api/ucp/mcp";
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_order", arguments: {} } });
  const request = (headers: Record<string, string>, over: Partial<{ method: string; authority: string; path: string; query: string; body: string }> = {}) => ({
    method: over.method ?? "POST", authority: over.authority ?? "shop.example", path: over.path ?? "/api/ucp/mcp", query: over.query,
    body: Buffer.from(over.body ?? body), header: headersOf(headers),
  });
  const signed = (extra: Partial<Parameters<typeof signRequest>[0]> = {}) => signRequest({ url, body, key, ...extra });

  test("a request signed over everything UCP requires verifies, for each algorithm", () => {
    for (const crv of ["P-256", "P-384", "Ed25519"] as const) {
      const k = makeKey(`k-${crv}`, crv);
      const r = verifyUcpRequest(request(signRequest({ url, body, key: k })), [k.publicJwk]);
      assert.equal(r.ok, true, `${crv}: ${JSON.stringify(r)}`);
    }
  });

  test("the body is bound: a changed body is a digest mismatch, a replaced digest header breaks the signature", () => {
    const h = signed();
    const r = verifyUcpRequest(request(h, { body: body.replace("get_order", "get_cart") }), [key.publicJwk]);
    assert.equal(r.ok ? "" : r.code, "digest_mismatch");
    const forged = { ...h, "content-digest": contentDigestOf(Buffer.from("x")) };
    assert.equal(verifyUcpRequest(request(forged, { body: "x" }), [key.publicJwk]).ok, false);
  });

  test("the target is bound: another host, path, method or query is refused", () => {
    const h = signed();
    for (const over of [{ authority: "other.example" }, { path: "/api/ucp/other" }, { method: "PUT" }]) {
      assert.equal(verifyUcpRequest(request(h, over), [key.publicJwk]).ok, false, JSON.stringify(over));
    }
    const withQuery = verifyUcpRequest({ ...request(h), query: "?x=1" }, [key.publicJwk]);
    assert.match(withQuery.ok ? "" : withQuery.message, /does not cover @query/, "a query the signature does not cover");
  });

  test("a signature that leaves out a component UCP requires does not authenticate the request", () => {
    for (const drop of ["@method", "@authority", "@path", "content-digest", "content-type"]) {
      const comps = ["@method", "@authority", "@path", "content-digest", "content-type"].filter((c) => c !== drop);
      const r = verifyUcpRequest(request(signed({ components: comps })), [key.publicJwk]);
      assert.equal(r.ok, false, drop);
      assert.match(r.ok ? "" : r.message, new RegExp(`does not cover ${drop}`));
    }
  });

  test("headers the request carries must be covered: ucp-agent, idempotency-key", () => {
    const base = { "ucp-agent": 'profile="https://platform.example/.well-known/ucp"', "idempotency-key": "11111111-1111-4111-8111-111111111111" };
    assert.equal(verifyUcpRequest(request(signed({ headers: base })), [key.publicJwk]).ok, true);
    const uncovered = signed({ headers: base, components: ["@method", "@authority", "@path", "content-digest", "content-type", "ucp-agent"] });
    const r = verifyUcpRequest(request(uncovered), [key.publicJwk]);
    assert.match(r.ok ? "" : r.message, /does not cover idempotency-key/);
  });

  test("a storefront token header that picks the shop must be covered, so a captured request cannot be moved to another shop", () => {
    const token = { "x-shopify-storefront-access-token": "shop-a-token" };
    assert.equal(verifyUcpRequest(request(signed({ headers: token, components: ["@method", "@authority", "@path", "content-digest", "content-type", "x-shopify-storefront-access-token"] })), [key.publicJwk]).ok, true);
    const r = verifyUcpRequest(request(signed({ headers: token })), [key.publicJwk]);
    assert.match(r.ok ? "" : r.message, /does not cover x-shopify-storefront-access-token/);
  });

  test("created and expires must be numbers when sent", () => {
    const bad = signed({ params: { expires: "soon" } });
    const r = verifyUcpRequest(request(bad), [key.publicJwk]);
    assert.equal(r.ok, false);
  });

  test("a DER-encoded ECDSA signature is refused: UCP's encoding is raw r||s", () => {
    const h = signed();
    const raw = Buffer.from(h.signature.split(":")[1], "base64");
    const der = Buffer.concat([Buffer.from([0x30, 0x44, 0x02, 0x20]), raw.subarray(0, 32), Buffer.from([0x02, 0x20]), raw.subarray(32)]);
    const r = verifyUcpRequest(request({ ...h, signature: `sig1=:${der.toString("base64")}:` }), [key.publicJwk]);
    assert.equal(r.ok, false);
  });

  test("missing headers, an expired signature and an alg that disagrees with the key are refused", () => {
    const h = signed();
    const none = verifyUcpRequest(request({ ...h, signature: "" }), [key.publicJwk]);
    assert.equal(none.ok ? "" : none.code, "signature_missing");
    assert.equal(verifyUcpRequest(request(signed({ params: { expires: 1 } })), [key.publicJwk]).ok, false);
    const alg = verifyUcpRequest(request(signed({ params: { alg: "ed25519" } })), [key.publicJwk]);
    assert.equal(alg.ok, false);
    assert.equal(verifyUcpRequest(request(signed({ params: { alg: "ecdsa-p256-sha256" } })), [key.publicJwk]).ok, true);
    assert.equal(verifyUcpRequest(request(signed({ params: { alg: "rsa-pss-sha512" } })), [key.publicJwk]).ok ? "ok" : "refused", "refused");
  });

  test("a key of another type than a JWK this verifier knows is unusable, not a crash", () => {
    const bad = { kid: "platform-2026", kty: "RSA", crv: "P-256", x: "AA" } as unknown as PlatformKey;
    const r = verifyUcpRequest(request(signed()), [bad]);
    assert.equal(r.ok ? "" : r.code, "algorithm_unsupported");
  });
});
