import assert from "node:assert/strict";
import { minorAsNumber, numberAsMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { FakeTaxServer, fakeTax } from "./fake-tax-server.ts";
import { object } from "./rest-provider.ts";

export class FakeAnrok extends FakeTaxServer {
  creditDrift = 0n;
  prefix = "/v1";
  credentials = { environment: "sandbox", apiKey: "fake" } as const;
  authorization = "Bearer fake";

  respond(path: string, body: Record<string, unknown>) {
    if (path === "/seller/products/list") return { products: [] };
    const ephemeral = path === "/seller/transactions/createEphemeral";
    if (!ephemeral) assert.equal(path, "/seller/transactions/createOrUpdate");
    assert.ok(object(body.customerAddress).country && Array.isArray(body.lineItems));
    assert.match(String(body.accountingDate), /^\d{4}-\d\d-\d\d$/);
    assert.match(String(body.currencyCode), /^[A-Z]{3}$/);
    const parent = body.parentTransactionId;
    assert.ok(parent === undefined || (typeof parent === "string" && parent));
    const lineItems = body.lineItems.map((l, index) => {
      assert.ok(typeof l.id === "string" && l.productExternalId && typeof l.quantity === "string");
      assert.ok(typeof l.isTaxIncludedInAmount === "boolean" && Number.isSafeInteger(l.amount));
      assert.ok(parent ? l.amount <= 0 : l.amount >= 0);
      const tax = fakeTax(numberAsMinor(l.amount), l.isTaxIncludedInAmount);
      return { id: l.id, taxAmountToCollect: minorAsNumber(parent && !index ? subtractMinor(tax, this.creditDrift) : tax) };
    });
    if (!ephemeral) {
      assert.ok(typeof body.id === "string");
      this.save(body.id, body.id, parent, lineItems.map(l => l.id), body);
    }
    return { id: body.id, lineItems, taxAmountToCollect: minorAsNumber(sumMinor(lineItems.map(l => numberAsMinor(l.taxAmountToCollect)))) };
  }
}
