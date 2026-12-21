// What the log cleaner takes out: the credentials Archway itself issues, in any text, and card and personal fields, by their key.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { signingSecret } from "../events/webhooks.ts";
import { SECRET_FIELDS } from "../shop/settings.ts";
import { clean, cleanText } from "./log.ts";

const b64 = () => randomBytes(32).toString("base64url");

test("shipping credentials are masked in fields, error messages and HTTP headers", () => {
  const secret = b64();
  for (const name of SECRET_FIELDS) {
    if (!name.startsWith("shipping.")) continue;
    const shipping = { [name.split(".")[1]]: secret };
    const error = new Error(JSON.stringify({ shipping }) + " " + name + "=" + secret);
    assert.ok(!JSON.stringify(clean({ shipping, [name]: secret, error })).includes(secret), name);
  }
  for (const name of ["shipbobToken", "shipbobWebhookSecret", "shipstationApiKey", "shipstationApiSecret", "shipstationWebhookToken", "shipstationWebhookSecret"]) {
    assert.ok(SECRET_FIELDS.has("shipping." + name), name);
    assert.equal(cleanText(`${name}=${secret}`), `${name}=[redacted]`);
    assert.ok(!cleanText(`{"${name}":"${secret}"}`).includes(secret), name);
  }
  // A ShipStation callback URL carries its secret token in the query.
  assert.doesNotMatch(cleanText(`POST /webhooks/shipping/shipstation/org-1?token=${secret} 401`), new RegExp(secret));
  for (const header of ["API-Key", "X-Hmac-Signature", "X-Archway-Shipping-Signature", "shipbob-signature", "webhook-signature"]) {
    assert.deepEqual(clean({ [header]: secret }), { [header]: "[redacted]" });
    assert.equal(cleanText(header + ": " + secret), header + ": [redacted]");
  }
});

test("fraud provider credentials are masked in fields, error messages, environment text and webhook headers", () => {
  const secret = b64();
  for (const name of ["signifyd.apiKey", "nofraud.apiKey", "nofraud.webhookSecret"]) {
    assert.ok(SECRET_FIELDS.has(name), name);
    const [group, field] = name.split(".");
    const error = new Error(`could not verify with ${name}=${secret}`);
    assert.ok(!JSON.stringify(clean({ [group]: { [field]: secret }, [name]: secret, error })).includes(secret), name);
    assert.equal(cleanText(`${name}=${secret}`), `${name}=[redacted]`);
    assert.ok(!cleanText(`{"${name}":"${secret}"}`).includes(secret), name);
  }
  for (const name of ["SIGNIFYD_API_KEY", "NOFRAUD_API_KEY", "NOFRAUD_WEBHOOK_SECRET"]) {
    assert.equal(cleanText(`${name}=${secret}`), `${name}=[redacted]`);
    assert.equal(cleanText(`config: ${name}="${secret}" rejected`), `config: ${name}=[redacted] rejected`);
  }
  for (const header of ["X-SIGNIFYD-SEC-HMAC-SHA256", "x-signifyd-sec-hmac-sha256", "X-NoFraud-Signature", "x-nofraud-signature"]) {
    assert.deepEqual(clean({ [header]: secret }), { [header]: "[redacted]" });
    assert.equal(cleanText(header + ": " + secret), header + ": [redacted]");
  }
  const url = `GET https://apitest.nofraud.com/api/v1/status_by_url/${secret}/inv-1001 500`;
  assert.equal(cleanText(url), "GET https://apitest.nofraud.com/api/v1/status_by_url/[redacted]/inv-1001 500");
});

test("every credential format Archway issues is cut from log text, whole", () => {
  const secrets = [
    signingSecret("k", "org-1"), `whsec_abc123-LEAKED_TAIL_XYZ`,
    `cmk_${b64()}`, `cmss_${randomBytes(16).toString("hex")}`, `cmat_${b64()}`, `cmua_${b64()}`, `cmpvt_${b64()}`, `cmplat_${b64()}`,
    "spt_test_ucp_1", "spt_1QxYz-abc_DEF", `vt_test_${randomBytes(12).toString("hex")}`,
  ];
  for (const secret of secrets) {
    const out = cleanText(`call failed for ${secret}; retrying`);
    assert.equal(out, "call failed for [redacted]; retrying", secret);
  }
  assert.doesNotMatch(cleanText("/orders/status/org/1001?sig=deadbeef123456&exp=1800000000"), /deadbeef/);
});

test("card and personal fields are redacted by their key, and look-alike keys are kept", () => {
  assert.deepEqual(clean({ pan: "4111-1111-1111-1112", security_code: "789", exp_month: "12", exp_year: "2030", phone: "+15551234567", firstName: "Alice", last_name: "Lovelace" }), {
    pan: "[redacted]", security_code: "[redacted]", exp_month: "[redacted]", exp_year: "[redacted]", phone: "[redacted]", firstName: "[redacted]", last_name: "[redacted]",
  });
  assert.deepEqual(clean({ company: "Acme", span: 3, expand: "lines", name: "Blue tee", status: "paid" }), { company: "Acme", span: 3, expand: "lines", name: "Blue tee", status: "paid" });
});

test("NMI and Authorize.Net credentials and browser tokens are redacted in fields, wire text and exceptions", () => {
  const value = b64();
  for (const name of [
    "NMI_ENVIRONMENT", "NMI_SECURITY_KEY", "NMI_TOKENIZATION_KEY", "NMI_WEBHOOK_SIGNING_KEY",
    "AUTHORIZENET_ENVIRONMENT", "AUTHORIZENET_API_LOGIN_ID", "AUTHORIZENET_TRANSACTION_KEY", "AUTHORIZENET_CLIENT_KEY", "AUTHORIZENET_SIGNATURE_KEY",
    "securityKey", "tokenizationKey", "webhookSigningKey", "apiLoginId", "transactionKey", "clientKey", "signatureKey",
    "payment_token", "security_key", "dataValue", "X-ANET-Signature",
  ]) {
    assert.deepEqual(clean({ [name]: value }), { [name]: "[redacted]" });
    assert.equal(cleanText(name + "=" + value), name + "=[redacted]");
    assert.ok(!JSON.stringify(clean(new Error(JSON.stringify({ [name]: value })))).includes(value), name);
  }
  const wire = { merchantAuthentication: { name: value, transactionKey: value } };
  assert.ok(!cleanText(JSON.stringify(wire)).includes(value));
  assert.ok(!JSON.stringify(clean(wire)).includes(value));
  assert.equal(cleanText("Webhook-Signature: t=abc,s=01234567"), "Webhook-Signature: [redacted]");
});

test("Zonos settings, environment variables and credentialToken are masked in logs", () => {
  assert.ok(SECRET_FIELDS.has("zonos.apiToken"));
  const secret = b64();
  for (const name of ["ZONOS_API_TOKEN", "ZONOS_ACCOUNT_NUMBER", "ZONOS_ENVIRONMENT", "zonos.apiToken", "zonos.accountNumber", "zonos.environment", "apiToken", "credentialToken"]) {
    assert.deepEqual(clean({ [name]: secret }), { [name]: "[redacted]" });
    assert.equal(cleanText(name + "=" + secret), name + "=[redacted]");
    assert.ok(!cleanText(JSON.stringify({ [name]: secret })).includes(secret));
  }
});
