import assert from "node:assert/strict";
import { test } from "node:test";
import { operationScope } from "./shopify-scope.ts";

test("account migration is scoped to the API, operation and account model", () => {
  assert.equal(operationScope("storefront", "query.customer"), "legacy");
  assert.equal(operationScope("storefront", "mutation.customerAddressCreate"), "legacy");
  assert.equal(operationScope("admin", "mutation.customerSendAccountInviteEmail"), "legacy");
  assert.equal(operationScope("customer", "mutation.customerAddressCreate"), "candidate");
  assert.equal(operationScope("admin", "mutation.customerCreate"), "candidate");
  assert.equal(operationScope("customer", "query.customer"), "candidate");
  assert.equal(operationScope("storefront", "mutation.customerFuture"), "candidate");
});

test("platform deprecations and provider dependencies are distinct", () => {
  assert.equal(operationScope("admin", "mutation.scriptTagDelete"), "legacy");
  assert.equal(operationScope("admin", "query.disputeEvidence"), "provider");
  assert.equal(operationScope("storefront", "mutation.shopPayPaymentRequestSessionSubmit"), "provider");
  assert.equal(operationScope("customer", "mutation.applePaySessionCreate"), "provider");
  assert.equal(operationScope("admin", "mutation.subscriptionContractCreateCalculate"), "candidate");
  for (const name of ["eventBridgeServerPixelUpdate", "pubSubServerPixelUpdate", "shippingLabelPurchase",
    "customerPaymentMethodRemoteCreate", "customerPaymentMethodCreditCardUpdate"]) {
    assert.equal(operationScope("admin", "mutation." + name), "provider");
  }
  assert.equal(operationScope("customer", "mutation.creditCardAdd"), "provider");
  assert.equal(operationScope("admin", "mutation.serverPixelCreate"), "candidate");
  assert.equal(operationScope("admin", "query.tenderTransactions"), "candidate");
  assert.equal(operationScope("customer", "mutation.paymentInstrumentRemove"), "candidate");
});
