import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { diagnoseDomain, type DomainProbeDeps } from "./domains-admin.ts";

const NOW = new Date("2026-12-21T12:00:00Z");

function makeDeps(over: Partial<DomainProbeDeps> = {}): DomainProbeDeps {
  return {
    resolveCname: async () => [],
    resolve4: async () => [],
    resolve6: async () => [],
    inspectTls: async () => null,
    now: () => NOW,
    ...over,
  };
}

describe("domain DNS and TLS diagnostics", () => {
  test("reports propagated CNAME and valid wildcard TLS certificate", async () => {
    const out = await diagnoseDomain(
      "shop.example.com",
      "edge.myarchway.shop",
      makeDeps({
        resolveCname: async () => ["edge.myarchway.shop."],
        inspectTls: async () => ({
          validFrom: "2026-11-01T00:00:00Z",
          validTo: "2027-03-01T00:00:00Z",
          issuer: "Let's Encrypt",
          subjectAltNames: ["DNS:*.example.com"],
          authorized: true,
        }),
      }),
    );
    assert.equal(out.dns.status, "propagated");
    assert.equal(out.dns.matchesTarget, true);
    assert.equal(out.tls.status, "valid");
    assert.equal(out.tls.matchesHost, true);
    assert.equal(out.tls.issuer, "Let's Encrypt");
  });

  test("reports missing DNS and defers TLS until propagated", async () => {
    const out = await diagnoseDomain("shop.example.com", "edge.myarchway.shop", makeDeps());
    assert.equal(out.dns.status, "missing");
    assert.equal(out.dns.matchesTarget, false);
    assert.equal(out.tls.status, "unavailable");
  });

  test("reports mismatch when CNAME points elsewhere and flags TLS SAN mismatch", async () => {
    const out = await diagnoseDomain(
      "shop.example.com",
      "edge.myarchway.shop",
      makeDeps({
        resolveCname: async () => ["other-host.example.net"],
        inspectTls: async () => ({
          validFrom: "2026-11-01T00:00:00Z",
          validTo: "2027-03-01T00:00:00Z",
          issuer: "Other CA",
          subjectAltNames: ["DNS:unrelated.example.net"],
          authorized: false,
        }),
      }),
    );
    assert.equal(out.dns.status, "mismatch");
    assert.equal(out.dns.matchesTarget, false);
    assert.equal(out.tls.status, "mismatch");
    assert.equal(out.tls.matchesHost, false);
  });

  test("matches bare apex ALIAS record via target IP overlap and flags expiring TLS", async () => {
    const out = await diagnoseDomain(
      "example.com",
      "edge.myarchway.shop",
      makeDeps({
        resolve4: async (h) => (h === "example.com" || h === "edge.myarchway.shop" ? ["203.0.113.10"] : []),
        inspectTls: async () => ({
          validFrom: "2026-10-01T00:00:00Z",
          validTo: "2026-12-28T00:00:00Z",
          issuer: "Let's Encrypt",
          subjectAltNames: ["DNS:example.com"],
          authorized: true,
        }),
      }),
    );
    assert.equal(out.expectedRecord.type, "ALIAS");
    assert.equal(out.dns.status, "propagated");
    assert.equal(out.tls.status, "expiring_soon");
  });
});
