import assert from "node:assert/strict";
import { test } from "node:test";
import { clean, cleanText, describeError } from "./log.ts";

test("Postgres errors keep constraint metadata without row details, including in causes", () => {
  const metadata = { code: "23514", table: "cm__shops", constraint: "valid_shop" };
  const cause = Object.assign(new Error("constraint violated"), metadata, {
    detail: "Failing row contains (key_sha256_secret, 123 Main St, +15551234567)",
  });
  const result = describeError(new Error("write failed", { cause }));
  const { code, table, constraint } = result.cause as typeof metadata;
  assert.deepEqual({ code, table, constraint }, metadata);
  assert.doesNotMatch(JSON.stringify(result), /"detail"|key_sha256_secret|123 Main St|15551234567/);
});

test("canonical UUIDs whose trailing segments pass Luhn are preserved while real card numbers are redacted", () => {
  const luhnUuid = "01a2a026-f52d-7a16-8244-123456789014";
  const upperUuid = luhnUuid.toUpperCase();
  assert.equal(cleanText(luhnUuid), luhnUuid);
  assert.equal(cleanText(upperUuid), upperUuid);
  assert.deepEqual(clean({ outboxId: luhnUuid, requestId: upperUuid }), { outboxId: luhnUuid, requestId: upperUuid });
  assert.equal(
    cleanText(`outbox=${luhnUuid} pan=4111-1111-1111-1111`),
    `outbox=${luhnUuid} pan=[redacted]`,
  );
  assert.equal(cleanText("card 4111 1111 1111 1111 declined"), "card [redacted] declined");
  assert.equal(cleanText("card 4111111111111111 declined"), "card [redacted] declined");
  assert.equal(cleanText("amex 3782-822463-10005 declined"), "amex [redacted] declined");
});
