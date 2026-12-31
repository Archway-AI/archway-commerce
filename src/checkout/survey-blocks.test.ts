import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { clientSecretOf } from "../apps/secrets.ts";
import { withOrg } from "../db/org-scope.ts";
import { appInstallations, apps, checkoutBlocks, orders } from "../db/schema.ts";
import { readAction } from "./block-actions.ts";
import { pageBlocks, pendingSurveyStyle } from "./block-page.ts";
import { readProviderResult, resolveProviders } from "./block-provider.ts";
import { submitBlock } from "./block-submit.ts";
import { parseCheckoutBlocks, renderCheckoutBlocks, type Provider } from "./blocks.ts";
import { beginCheckout, deliver, fakeDeps, FakeStripe, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

const slot = "thank_you_after_details";
const placement = { id: "feedback", enabled: true, order: 0, slot };
const appId = randomUUID();
const provider: Provider = { ...placement, slot, appId, source: "app", endpointUrl: "https://convert.example/render", timeoutMs: 800 };
const survey = { type: "survey_card", prompt: 'Where & "how"?', surveyKey: "referral" };
const options = [{ key: "friend", label: "Friends & family" }, { key: "social", label: "Social" }];
const choice = { ...survey, questionType: "single_choice", options, allowOther: true };
const multi = { ...choice, questionType: "multi_response", maxSelections: 2 };

test("only an app can return survey content on the thank-you page", () => {
  for (const block of [
    { ...placement, ...choice }, { ...provider, fallbackBlock: choice },
    { ...placement, experiment: { experimentId: "test" }, variants: [
      { variantKey: "a", weight: 50, block: choice }, { variantKey: "b", weight: 50, block: { type: "control_holdout" } },
    ] },
  ]) assert.throws(() => parseCheckoutBlocks([block]), { status: 400 });
  assert.throws(() => readProviderResult(choice, { ...provider, slot: "after_order_summary" }));
  assert.throws(() => readProviderResult(choice, { ...provider, slot: "order_status_after_details" }));
  for (const field of ["id", "slot", "enabled", "order", "source", "variants", "blockKey", "customField"]) {
    assert.throws(() => readProviderResult({ ...choice, [field]: "override" }, provider));
  }
});

test("survey content rejects unsafe text, duplicate identifiers and incompatible settings", () => {
  for (const patch of [
    { surveyKey: "constructor" }, { surveyKey: "-bad" }, { questionType: "custom" },
    { options: undefined }, { options: [options[0]] }, { options: [...options, options[0]] },
    { options: [...options, { key: "other", label: "Extra" }] }, { options: [...options, { key: "a", label: "https://x" }] },
    { options: [...options, { key: "a", label: "OK", url: "bad" }] }, { allowOther: "true" },
    { allowOther: false, otherLabel: "More" }, { otherLabel: "x".repeat(101) }, { submitLabel: "x".repeat(41) },
    { maxSelections: 1 }, ...[0, 1.5, 21].map(maxSelections => ({ ...multi, maxSelections })),
    ...["", " ", "<x>", "x\n", "\u0080x", "x\u200f", "x\u2028", "x\u2029", "HTTPS://x", "javascript:x", "data:x", "😀".repeat(201)]
      .map(prompt => ({ prompt })),
  ]) assert.throws(() => readProviderResult({ ...choice, ...patch }, provider));
  for (const questionType of ["nps", "date", "open_ended"]) {
    assert.throws(() => readProviderResult({ ...survey, questionType, options }, provider));
    assert.throws(() => readProviderResult({ ...survey, questionType, allowOther: false }, provider));
  }
  assert.equal(readProviderResult({ ...choice, prompt: "😀".repeat(200) }, provider).type, "survey_card");
});

test("survey controls escape provider text and require a signed action", () => {
  function render(content: object) {
    const block = readProviderResult(content, provider);
    assert.equal(renderCheckoutBlocks([block], slot).html, "");
    const html = renderCheckoutBlocks([block], slot, undefined, new Map([[block.id, [{ proof: "signed" }]]])).html;
    assert.match(html, /<form [^>]*data-survey="signed"/);
    assert.match(html, /Where &amp; &quot;how&quot;\?/);
    assert.match(html, /role="status"/);
    assert.match(html, /data-survey-followup hidden/);
    assert.doesNotMatch(html, /<script|\son\w+=/i);
    return html;
  }
  const single = render(choice);
  assert.match(single, /<fieldset[^>]*><legend>/);
  assert.match(single, /Friends &amp; family/);
  assert.ok(single.indexOf('role="status"') < single.indexOf('<button'));
  assert.match(single, /<label>[^<]+\(optional\)<input type="text" name="otherText"/);
  assert.match(single, /maxlength="280"/);
  assert.equal(single.match(/type="radio"/g)?.length, 3);
  assert.match(single, />Submit<\/button>/);
  const multiple = render({ ...multi, submitLabel: "Save & finish" });
  assert.equal(multiple.match(/type="checkbox"/g)?.length, 3);
  assert.match(multiple, /data-max-selections="2"/);
  assert.match(multiple, /Save &amp; finish/);
  assert.equal(render({ ...survey, questionType: "nps" }).match(/type="radio"/g)?.length, 11);
  assert.match(render({ ...survey, questionType: "date" }), /<input [^>]*type="date"[^>]*required/);
  assert.match(render({ ...survey, questionType: "open_ended" }), /<textarea [^>]*maxlength="280"[^>]*required/);
});

test("paid receipt surveys sign only validated answers and bind clarification to the original checkout", async t => {
  const fixture = await testDatabase("survey");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const otherShop = await seedShop(db);
  const stripe = new FakeStripe();
  const statusLinkSecret = "local-checkout-receipt-test-secret";
  const key = "local-installed-app-provider-test-secret";
  const deps = fakeDeps(stripe, { statusLinkSecret });
  const app = testApp(db, { ...deps, paymentsShop: orgId });
  const { checkout, sessionId, cart } = await withOrg(orgId, () => beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]));
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_survey",
  }));
  assert.equal((await deliver(app, orgId, event)).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  const orderId = "gid://shopify/Order/" + order.legacyId;
  const clientId = "convert-client";
  await db.insert(apps).values({ orgId, id: appId, legacyId: 100n, kind: "oauth", title: "Convert", handle: "convert",
    clientId, appUrl: "https://convert.example/app/home", createdBy: "owner", secretVersion: 2 });
  await db.insert(appInstallations).values({ orgId, id: randomUUID(), appId, legacyId: 101n, grantedScopes: ["read_orders"], installedBy: "owner" });
  await db.insert(checkoutBlocks).values({ orgId, blocks: [provider], version: 3 });

  const secret = clientSecretOf(key, orgId, appId, 2);
  function signedReply(value: object, { signingKey = secret, timestamp = String(Math.floor(Date.now() / 1000)),
    signedBody = JSON.stringify(value), format = (mac: string) => "v1=" + mac, status = 200 } = {}) {
    const mac = createHmac("sha256", signingKey).update(timestamp + "." + signedBody).digest("hex");
    return Response.json(value, { status, headers: { "X-Archway-Timestamp": timestamp, "X-Archway-Signature": format(mac) } });
  }
  const calls: { url: string; init?: RequestInit }[] = [];
  let reply = () => signedReply(choice);
  const transport: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return reply();
  };
  function signedCall(path: string) {
    assert.equal(calls.length, 1);
    const { url, init } = calls.pop()!;
    assert.equal(url, "https://convert.example" + path);
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    const headers = new Headers(init.headers);
    const timestamp = headers.get("X-Archway-Timestamp");
    assert.ok(timestamp && /^\d+$/.test(timestamp) && Math.abs(Number(timestamp) - Date.now() / 1000) < 10);
    assert.equal(headers.get("X-Archway-Org-Id"), orgId);
    assert.equal(headers.get("X-Archway-Client-Id"), clientId);
    assert.equal(headers.get("Content-Type"), "application/json");
    const body = String(init.body);
    const mac = createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
    assert.equal(headers.get("X-Archway-Signature"), "v1=" + mac);
    assert.ok(!body.includes(sessionId) && !body.includes(cart.key) && !body.includes(cart.token));
    return JSON.parse(body);
  }
  const page = { orgId, checkoutId: checkout.id, cartId: cart.id, orderId: order.id, orderLegacyId: String(order.legacyId), transport };
  if (process.env.TEST_APP_ROLE === "restricted") {
    // Ask for the right checkout under the wrong tenant binding. RLS must hide the checkout and installation.
    const hidden = await withOrg(otherShop.orgId, () => resolveProviders(db, page, [provider], { key }, transport));
    assert.deepEqual(hidden, []);
    assert.equal(calls.length, 0);
  }
  const standard = ["upsell_offer", "callout_banner", "control_holdout"];
  for (const target of ["after_order_summary", "order_status_after_details", slot] as const) {
    const context = target === slot ? { orgId, checkoutId: checkout.id } : page;
    const blocks = await withOrg(orgId, () => resolveProviders(db, context, [{ ...provider, slot: target }], { key }, transport));
    assert.deepEqual(blocks, []);
    const body = signedCall("/render");
    assert.deepEqual(body.acceptedTypes, standard);
    assert.equal(body.placementId, provider.id);
    assert.ok(!Object.hasOwn(body, "orderId"));
  }
  const receipt = () => withOrg(orgId, () => pageBlocks(db, { ...page, slots: [slot] }, deps, statusLinkSecret, { key }));
  async function proofFor(content: object) {
    reply = () => signedReply(content);
    const result = await receipt();
    const pending = pendingSurveyStyle({ version: 3, blocks: [provider] });
    assert.ok(result.hash && result.style.includes(".block-survey"));
    assert.equal(result.hash, pending.hash);
    assert.equal(result.style, pending.style);
    const body = signedCall("/render");
    assert.equal(body.orderId, orderId);
    assert.equal(body.placementId, provider.id);
    assert.deepEqual(body.acceptedTypes, [...standard, "survey_card"]);
    const proof = result.html[slot]?.match(/data-survey="([^"]+)"/)?.[1];
    assert.ok(proof && proof.length < 6000);
    return proof;
  }
  const origin = "https://checkout.example";
  const api = new Hono();
  let host = orgId;
  api.post("/checkouts/blocks", c => submitBlock(c, db, { ...deps, transport }, host, { key }));
  function post(proof: string, answer: object) {
    return api.request(origin + "/checkouts/blocks", {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ proof, sessionId, ...answer }),
    });
  }
  async function reject(proof: string, answer: object) {
    const res = await post(proof, answer);
    assert.ok(res.status >= 400 && res.status < 500, JSON.stringify(answer));
    assert.equal(calls.length, 0);
  }
  const base = { orgId, clientId, orderId, surveyKey: survey.surveyKey };
  const purchase = { ...base, subtotal: "10.0", currencyCode: "CAD" };
  const recorded = { status: "recorded", alreadySubmitted: false, metafield: "written" };
  const saved = { saved: true, alreadySubmitted: false };
  const long = "x".repeat(281);
  const submitPath = "/v1/surveys/commerce-submit";
  for (const [content, valid, invalid] of [
    [multi, { selectedOptionKeys: ["friend", "other"], otherText: "Video" },
      [[], ["bad"], ["social", "social"], ["social", "friend", "other"]].map(selectedOptionKeys => ({ selectedOptionKeys }))],
    [{ ...survey, questionType: "nps" }, { npsScore: 0 }, [-1, 11, 1.5, "5"].map(npsScore => ({ npsScore }))],
    [{ ...survey, questionType: "date" }, { dateAnswer: "2024-02-29" },
      ["0000-01-01", "2025-02-29", "2024-04-31", "2024-1-1"].map(dateAnswer => ({ dateAnswer }))],
    [{ ...survey, questionType: "open_ended" }, { freeText: "Great" }, [" ", long, 1].map(freeText => ({ freeText }))],
  ] as const) {
    const proof = await proofFor(content);
    for (const bad of invalid) await reject(proof, bad);
    reply = () => signedReply(recorded);
    assert.deepEqual(await (await post(proof, valid)).json(), saved);
    assert.deepEqual(signedCall(submitPath), { ...purchase, ...valid });
  }
  const full = await proofFor({ ...choice, options: Array.from({ length: 20 }, (_, i) => ({
    key: String(i).padStart(64, "a"), label: String(i).padStart(100, "b"),
  })) });
  assert.ok(!Buffer.from(full.split(".")[0], "base64url").toString().includes("bbbb"));
  const proof = await proofFor(choice);
  const action = readAction(proof, statusLinkSecret);
  assert.ok(action?.type === "survey");
  assert.deepEqual(action.optionKeys, ["friend", "social"]);
  const answer = { selectedOptionKey: "friend", submitDeltaMs: 1200 };
  for (const invalid of [
    {}, { ...answer, freeText: "unexpected" }, { ...answer, otherText: "unsolicited" }, { selectedOptionKey: "missing" }, { selectedOptionKey: "other", otherText: long }, { selectedOptionKey: "other", otherText: " " },
    { ...answer, sessionId: "wrong" }, ...[-1, 0.5, 86400001, "3"].map(submitDeltaMs => ({ ...answer, submitDeltaMs })),
  ]) await reject(proof, invalid);
  await reject(proof + "x", answer);
  host = otherShop.orgId;
  await reject(proof, answer);
  host = orgId;
  const incentive = { couponCode: "THANKS", label: "Your coupon" };
  const followUp = { parentOptionKey: "friend", prompt: "Which friend?", options: [{ key: "school", label: "School" }], allowFreeText: true };
  const coupon = { couponCode: "THANKS15" };
  reply = () => signedReply({ ...recorded, incentive: coupon });
  const couponResponse = await post(proof, answer);
  assert.equal(couponResponse.status, 200);
  assert.deepEqual(await couponResponse.json(), { ...saved, incentive: coupon });
  signedCall(submitPath);
  for (const badReply of [
    () => Response.json(recorded),
    () => signedReply(recorded, { signedBody: JSON.stringify(recorded) + " " }),
    () => signedReply(recorded, { signingKey: "wrong-secret" }),
    () => signedReply(recorded, { timestamp: String(Math.floor(Date.now() / 1000) - 301) }),
    () => signedReply(recorded, { timestamp: String(Math.floor(Date.now() / 1000) + 600) }),
    () => signedReply(recorded, { timestamp: Math.floor(Date.now() / 1000) + ".5" }),
    () => signedReply(recorded, { format: mac => "v1=" + mac.toUpperCase() }),
    () => signedReply(recorded, { format: mac => mac }),
    ...["", " ", null, 1, "x".repeat(121)].map(label => () => signedReply({ ...recorded, incentive: { ...coupon, label } })),
    () => signedReply({ ...recorded, alreadySubmitted: "false" }),
    () => signedReply({ ...recorded, followUp: { ...followUp, options: [] } }),
    () => signedReply({ ...recorded, followUp: { ...followUp, parentOptionKey: "constructor" } }),
    () => signedReply({ message: "private upstream detail" }, { status: 503 }),
    () => { throw new Error("private upstream detail"); },
    () => signedReply({ ...recorded, incentive: { ...incentive, label: "https://private" } }),
    () => signedReply({ ...recorded, followUp: { ...followUp, prompt: "<private>" } }),
  ]) {
    reply = badReply;
    const response = await post(proof, answer);
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /private|THANKS/);
    signedCall(submitPath);
  }
  reply = () => signedReply({ ...recorded, incentive: { ...incentive, autoApply: true }, followUp });
  const result = await (await post(proof, answer)).json();
  assert.deepEqual(signedCall(submitPath), { ...purchase, ...answer });
  const clarify = result.followUp.proof;
  assert.deepEqual(result, { ...saved, incentive, followUp: { ...followUp, proof: clarify } });
  assert.deepEqual(readAction(clarify, statusLinkSecret), {
    type: "survey_clarify", orgId, checkoutId: checkout.id, blockId: provider.id, version: 3, thanks: true, expiresAt: action.expiresAt,
    orderId, surveyKey: choice.surveyKey, parentOptionKey: "friend", optionKeys: ["school"], allowFreeText: true,
  });
  reply = () => signedReply({ ...recorded, alreadySubmitted: true, incentive, followUp });
  assert.deepEqual(await (await post(proof, answer)).json(), { ...result, alreadySubmitted: true });
  assert.deepEqual(signedCall(submitPath), { ...purchase, ...answer });
  for (const invalid of [{}, { selectedOptionKey: "social" }, { freeText: " " }, { freeText: long }]) await reject(clarify, invalid);
  const clarified = { saved: true, clarified: true };
  const clarification = { status: "recorded", orderId, surveyKey: choice.surveyKey, metafield: "written" };
  const detail = { selectedOptionKey: "school", freeText: "  College  " };
  reply = () => Response.json(clarification);
  assert.equal((await post(clarify, detail)).status, 502);
  signedCall("/v1/surveys/commerce-clarify");
  reply = () => signedReply(clarification);
  assert.deepEqual(await (await post(clarify, detail)).json(), clarified);
  assert.deepEqual(signedCall("/v1/surveys/commerce-clarify"), {
    ...base, selectedOptionKey: "school", freeText: "College",
  });
  reply = () => signedReply({ ...recorded, followUp: { ...followUp, allowFreeText: false } });
  const restricted = await (await post(proof, answer)).json();
  signedCall(submitPath);
  assert.ok(restricted.followUp.proof);
  await reject(restricted.followUp.proof, detail);
  reply = () => signedReply({ status: "recorded", orderId: "wrong", surveyKey: choice.surveyKey });
  assert.equal((await post(clarify, detail)).status, 502);
  signedCall("/v1/surveys/commerce-clarify");
  reply = () => new Response(null, { status: 204 });
  assert.equal((await receipt()).html[slot], "");
  signedCall("/render");
  await db.update(checkoutBlocks).set({ version: 4 }).where(eq(checkoutBlocks.orgId, orgId));
  await reject(proof, answer);
  await reject(clarify, detail);
  await db.update(checkoutBlocks).set({ version: 3 }).where(eq(checkoutBlocks.orgId, orgId));
  await db.update(orders).set({ financialStatus: "refunded" }).where(eq(orders.orgId, orgId));
  await reject(proof, answer);
  await reject(clarify, detail);
  await db.update(orders).set({ financialStatus: "paid" }).where(eq(orders.orgId, orgId));
  await db.update(apps).set({ appUrl: "https://elsewhere.example" }).where(eq(apps.orgId, orgId));
  await reject(proof, answer);
  await reject(clarify, detail);
  await db.update(apps).set({ appUrl: "https://convert.example" }).where(eq(apps.orgId, orgId));
  await db.update(appInstallations).set({ uninstalledAt: new Date() }).where(eq(appInstallations.orgId, orgId));
  await reject(proof, answer);
  await reject(clarify, detail);
});
