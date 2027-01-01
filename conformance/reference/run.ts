// The public reference suite: conformance cases authored by Archway (conformance/reference/cases/*.json) that run against this repository's
// own code with no server, no database and no private recordings. Each case is a list of steps; a step names an operation, its input and
// the subset of the answer it expects.
//
// Usage: node conformance/reference/run.ts [--report <file.json>] [--json] [--case <text>] [--cases <dir>]
// Exit 0 when every case passes. A run that executes no case is SKIPPED, not PASS. Evidence: conformance/lib/evidence.ts.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { archwayV1Headers, buildArchwayV1Envelope } from "../../src/events/archway-v1.ts";
import { deliveryHeaders } from "../../src/events/webhooks.ts";
import { planReservation, type FreeAt } from "../../src/fulfillment/allocation.ts";
import { shareMinor } from "../../src/money/money.ts";
import { allocateRefund, priceRequest } from "../../src/pricing/engine.ts";
import { signBody } from "../../src/webhooks/outbox.ts";
import { conclude, makeEvidence, parseFlags } from "../lib/evidence.ts";

type Step = { op: string; note?: string; input: Record<string, unknown>; expect: unknown };
type Case = { name: string; source: string; needs: string; steps: Step[] };

function asString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string") throw new Error(`expected string for input.${key}`);
  return value;
}

function asNumber(input: Record<string, unknown>, key: string): number {
  const value = input[key];
  if (typeof value !== "number") throw new Error(`expected number for input.${key}`);
  return value;
}

function asBigInt(input: Record<string, unknown>, key: string): bigint {
  const value = input[key];
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return BigInt(value);
  throw new Error(`expected bigint-compatible value for input.${key}`);
}

function asRecord(input: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = input[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`expected object for input.${key}`);
  return value as Record<string, unknown>;
}

function asLevels(input: Record<string, unknown>, key: string): FreeAt[] {
  const value = input[key];
  if (!Array.isArray(value)) throw new Error(`expected array for input.${key}`);
  return value.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`expected object for input.${key}[${idx}]`);
    const row = item as Record<string, unknown>;
    return { locationId: asString(row, "locationId"), free: asNumber(row, "free") };
  });
}

/** Every string under a key ending in Minor is money: decimal string in the file, bigint for the engine. */
const toBigint = (v: unknown, key = ""): unknown => Array.isArray(v) ? v.map((x) => toBigint(x, key))
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toBigint(x, k)]))
    : typeof v === "string" && /Minor$/.test(key) ? BigInt(v) : v;
const toWire = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** The first place `want` asks for something `got` does not hold: objects by their listed keys, arrays whole. */
function firstMiss(want: unknown, got: unknown, path = "$"): string | undefined {
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return `${path}: expected ${want.length} items, got ${Array.isArray(got) ? got.length : JSON.stringify(got)}`;
    for (let i = 0; i < want.length; i++) { const m = firstMiss(want[i], got[i], `${path}[${i}]`); if (m) return m; }
    return undefined;
  }
  if (want && typeof want === "object") {
    if (!got || typeof got !== "object") return `${path}: expected an object, got ${JSON.stringify(got)}`;
    for (const [k, v] of Object.entries(want)) { const m = firstMiss(v, (got as Record<string, unknown>)[k], `${path}.${k}`); if (m) return m; }
    return undefined;
  }
  return want === got ? undefined : `${path}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`;
}

/** What a receiver does: recompute the HMAC over the exact body bytes and compare in constant time. Written here, not taken from src. */
const receiverAccepts = (body: string, secret: string, signature: string) => {
  const want = Buffer.from(createHmac("sha256", secret).update(body, "utf8").digest("base64"));
  const got = Buffer.from(signature);
  return got.length === want.length && timingSafeEqual(got, want);
};

const ops: Record<string, (input: Record<string, unknown>) => unknown> = {
  price: (i) => toWire(priceRequest(toBigint(i) as Parameters<typeof priceRequest>[0])),
  "refund-allocate": (i) => toWire(allocateRefund(toBigint(i) as Parameters<typeof allocateRefund>[0])),
  reserve: (i) => planReservation(asLevels(i, "levels"), asNumber(i, "quantity")),
  share: (i) => ({ minor: shareMinor(asBigInt(i, "minor"), asBigInt(i, "part"), asBigInt(i, "whole")).toString() }),
  "hmac-sign": (i) => ({ signature: signBody(asString(i, "body"), asString(i, "secret")) }),
  "hmac-verify": (i) => ({ valid: receiverAccepts(asString(i, "body"), asString(i, "secret"), asString(i, "signature")) }),
  "shopify-headers": (i) => {
    const body = asString(i, "body");
    const secret = asString(i, "secret");
    const name = i.name === undefined || i.name === null ? undefined : asString(i, "name");
    const headers = deliveryHeaders({
      topic: asString(i, "topic"),
      body,
      secret,
      shopDomain: asString(i, "shopDomain"),
      webhookId: asString(i, "webhookId"),
      eventId: asString(i, "eventId"),
      triggeredAt: new Date(asString(i, "triggeredAt")),
      ...(name !== undefined ? { name } : {}),
    });
    return { headers, hmacVerifies: receiverAccepts(body, secret, headers["x-shopify-hmac-sha256"]) };
  },
  "archway-v1": (i) => {
    const eventId = asString(i, "eventId");
    const orgId = asString(i, "orgId");
    const topic = asString(i, "topic");
    const secret = asString(i, "secret");
    const envelope = buildArchwayV1Envelope({
      eventId,
      orgId,
      topic,
      occurredAt: new Date(asString(i, "occurredAt")),
      snapshot: asRecord(i, "snapshot"),
      personalData: true,
    });
    const body = JSON.stringify(envelope);
    const headers = archwayV1Headers({ eventId, orgId, topic, body, secret, now: new Date(asString(i, "now")) });
    const [t, v1] = headers["x-archway-signature-v2"].split(",").map((p) => p.slice(p.indexOf("=") + 1));
    const hex = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
    return { envelope, headers, signatureVerifies: t === headers["x-archway-timestamp"] && v1 === hex };
  },
  "archway-v1-no-snapshot": (i) => {
    try {
      buildArchwayV1Envelope({
        eventId: asString(i, "eventId"),
        orgId: asString(i, "orgId"),
        topic: asString(i, "topic"),
        occurredAt: new Date(asString(i, "occurredAt")),
        snapshot: null,
        personalData: true,
      });
      return { throws: null };
    } catch (e) {
      return { throws: (e as Error).message };
    }
  },
};

/** `throws` is matched as a substring of the message, everything else as above. */
function check(step: Step): string | undefined {
  const run = ops[step.op];
  if (!run) return `unknown op ${step.op}`;
  const got = run(step.input) as Record<string, unknown>;
  const want = step.expect as Record<string, unknown>;
  if (typeof want?.throws === "string") return typeof got.throws === "string" && got.throws.includes(want.throws) ? undefined : `$.throws: expected a message with ${JSON.stringify(want.throws)}, got ${JSON.stringify(got.throws)}`;
  return firstMiss(step.expect, got);
}

const flags = parseFlags(process.argv.slice(2));
const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const only = arg("--case");
const dir = pathToFileURL(`${resolve(arg("--cases") ?? fileURLToPath(new URL("./cases", import.meta.url)))}/`);
const files = readdirSync(fileURLToPath(dir)).filter((f) => f.endsWith(".json") && (!only || f.includes(only))).sort();

let passed = 0;
let failed = 0;
for (const file of files) {
  const c = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as Case;
  let miss: string | undefined;
  let stepNo = 0;
  try {
    for (const step of c.steps) { stepNo++; miss = check(step); if (miss) break; }
  } catch (e) {
    miss = `threw ${(e as Error).message}`;
  }
  if (miss) failed++; else passed++;
  console.log(`${miss ? "FAIL" : "PASS"}  ${file.padEnd(44)} ${c.steps.length} steps${miss ? `  step ${stepNo}: ${miss}` : ""}`);
}
process.exit(conclude(makeEvidence("reference", { passed, failed }, files.length === 0 ? "no reference cases found" : null), flags));
