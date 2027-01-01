// Signature verification and provider security tests for checkout block providers (src/checkout/block-provider.ts).
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { clientSecretOf } from "../apps/secrets.ts";
import { appInstallations, apps, orders } from "../db/schema.ts";
import { postProvider, resolveProviders } from "./block-provider.ts";
import { parseCheckoutBlocks, type Provider } from "./blocks.ts";
import { beginCheckout, deliver, fakeDeps, FakeStripe, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

const KEY = "local-block-provider-test-signing-key";

function signReply(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return {
    "X-Archway-Timestamp": String(timestamp),
    "X-Archway-Signature": `v1=${mac}`,
  };
}

test("postProvider enforces HMAC + timestamp verification when requireSignature is true", async () => {
  const orgId = randomUUID();
  const appId = randomUUID();
  const app = { id: appId, clientId: "signed-client", secretVersion: 1 };
  const secret = clientSecretOf(KEY, orgId, appId, 1);
  const payload = { type: "quote_card", quote: "Verified reply", attribution: "Alex" };
  const raw = JSON.stringify(payload);
  const now = Math.floor(Date.now() / 1000);

  const send = (headers: Record<string, string>, body: string | null = raw, status = 200) =>
    postProvider(
      app,
      orgId,
      { key: KEY },
      "https://provider.example/render",
      {},
      800,
      async () => new Response(body, { status, headers: { "content-type": "application/json", ...headers } }),
      { requireSignature: true },
    );

  // Unsigned 200 and unsigned 204 are both rejected under requireSignature: true
  await assert.rejects(() => send({}), /Invalid provider signature/);
  await assert.rejects(() => send({}, null, 204), /Invalid provider signature/);
  // Stale timestamp (>300s), future timestamp (>300s), wrong secret, tampered body, and partial headers are rejected
  await assert.rejects(() => send(signReply(secret, raw, now - 301)), /Invalid provider signature/);
  await assert.rejects(() => send(signReply(secret, raw, now + 301)), /Invalid provider signature/);
  await assert.rejects(() => send(signReply("wrong-secret", raw, now)), /Invalid provider signature/);
  await assert.rejects(() => send(signReply(secret, `${raw} `, now)), /Invalid provider signature/);
  await assert.rejects(() => send({ "X-Archway-Timestamp": String(now) }), /Invalid provider signature/);
  await assert.rejects(() => send({ "X-Archway-Signature": signReply(secret, raw, now)["X-Archway-Signature"] }), /Invalid provider signature/);

  // Valid signed 200 and valid signed 204 succeed
  assert.deepEqual(await send(signReply(secret, raw, now)), payload);
  assert.equal(await send(signReply(secret, "", now), null, 204), undefined);
});

test("resolveProviders enforces signed responses for archway.app.v1 source apps and survey_card renders", async (t) => {
  const fixture = await testDatabase("block_provider_sig");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: KEY }));
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id,
    orgId,
    sessionId,
    amountTotal: Number(checkout.totalMinor),
    paymentIntent: "pi_block_sig",
  }));
  assert.equal((await deliver(app, orgId, event)).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));

  // 1. archway.app.v1 source app (`sourceKind: "github"`) MUST sign its response
  const sourceAppId = randomUUID();
  await db.insert(apps).values({
    orgId,
    id: sourceAppId,
    legacyId: 500n,
    kind: "oauth",
    title: "Source Reviews",
    handle: "source-reviews",
    clientId: "source-reviews-client",
    appUrl: "https://source-reviews.example",
    createdBy: "owner",
    sourceKind: "github",
    sourceSpec: "github:northwind/source-reviews@main",
  });
  await db.insert(appInstallations).values({
    orgId,
    id: randomUUID(),
    appId: sourceAppId,
    legacyId: 501n,
    grantedScopes: ["read_orders"],
    installedBy: "owner",
  });

  const sourceBlock: Provider = {
    id: "source-quote",
    slot: "after_order_summary",
    enabled: true,
    order: 0,
    source: "app",
    appId: sourceAppId,
    endpointUrl: "https://source-reviews.example/render",
    timeoutMs: 800,
    fallbackBlock: { type: "quote_card", quote: "Fallback quote", attribution: "Shop" },
  };
  const sourceSecret = clientSecretOf(KEY, orgId, sourceAppId, 1);
  const liveQuote = { type: "quote_card", quote: "Live signed quote", attribution: "Taylor" };
  const liveRaw = JSON.stringify(liveQuote);

  // Unsigned reply from an archway.app.v1 source app falls back instead of rendering
  const [unsignedResult] = await resolveProviders(
    db,
    { orgId, checkoutId: checkout.id },
    parseCheckoutBlocks([sourceBlock]),
    { key: KEY },
    async () => new Response(liveRaw, { status: 200, headers: { "content-type": "application/json" } }),
  );
  assert.ok("type" in unsignedResult && unsignedResult.type === "quote_card" && unsignedResult.quote === "Fallback quote");

  // Properly signed reply from the archway.app.v1 source app renders live content
  const [signedResult] = await resolveProviders(
    db,
    { orgId, checkoutId: checkout.id },
    parseCheckoutBlocks([sourceBlock]),
    { key: KEY },
    async () => new Response(liveRaw, { status: 200, headers: { "content-type": "application/json", ...signReply(sourceSecret, liveRaw) } }),
  );
  assert.ok("type" in signedResult && signedResult.type === "quote_card" && signedResult.quote === "Live signed quote");

  // 2. Even for a non-source legacy app, an unsigned `survey_card` reply is refused
  const legacyAppId = randomUUID();
  await db.insert(apps).values({
    orgId,
    id: legacyAppId,
    legacyId: 502n,
    kind: "oauth",
    title: "Legacy Survey",
    handle: "legacy-survey",
    clientId: "legacy-survey-client",
    appUrl: "https://legacy-survey.example",
    createdBy: "owner",
  });
  await db.insert(appInstallations).values({
    orgId,
    id: randomUUID(),
    appId: legacyAppId,
    legacyId: 503n,
    grantedScopes: ["read_orders"],
    installedBy: "owner",
  });

  const surveyProvider: Provider = {
    id: "survey-slot",
    slot: "thank_you_after_details",
    enabled: true,
    order: 0,
    source: "app",
    appId: legacyAppId,
    endpointUrl: "https://legacy-survey.example/render",
    timeoutMs: 800,
  };
  const surveyBody = JSON.stringify({
    type: "survey_card",
    prompt: "How did you hear about us?",
    surveyKey: "heard_about",
    questionType: "open_ended",
  });
  const legacySecret = clientSecretOf(KEY, orgId, legacyAppId, 1);

  const unsignedSurvey = await resolveProviders(
    db,
    { orgId, checkoutId: checkout.id, orderLegacyId: order.legacyId },
    [surveyProvider],
    { key: KEY },
    async () => new Response(surveyBody, { status: 200, headers: { "content-type": "application/json" } }),
  );
  assert.deepEqual(unsignedSurvey, []);

  const signedSurvey = await resolveProviders(
    db,
    { orgId, checkoutId: checkout.id, orderLegacyId: order.legacyId },
    [surveyProvider],
    { key: KEY },
    async () => new Response(surveyBody, { status: 200, headers: { "content-type": "application/json", ...signReply(legacySecret, surveyBody) } }),
  );
  assert.equal(signedSurvey.length, 1);
  assert.ok("type" in signedSurvey[0] && signedSurvey[0].type === "survey_card");
});
