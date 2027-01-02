import assert from "node:assert/strict";
import { fromMinor, sumMinor, toMinor } from "../money/money.ts";
import { FakeTaxServer, fakeTax } from "./fake-tax-server.ts";
import { object } from "./rest-provider.ts";

// Node 26 can emit decimal JSON numbers directly from exact decimal text.
const { rawJSON } = JSON as JSON & { rawJSON(value: string): object };

export class FakeAvalara extends FakeTaxServer {
  prefix = "/api/v2";
  credentials = { environment: "sandbox", accountId: "test", licenseKey: "fake", companyCode: "SHOP" } as const;
  authorization = "Basic " + Buffer.from("test:fake").toString("base64");
  active = true;
  lookups: string[] = [];
  invoices = new Map<string, Record<string, unknown>>();
  lastCredit?: { date: string; taxDate: string };

  respond(path: string, body: Record<string, unknown>) {
    if (path === "/utilities/ping") return { authenticated: true };
    if (path.startsWith("/companies?$filter=")) return { value: [{ companyCode: "SHOP", isActive: this.active }] };
    const lookup = /^\/companies\/SHOP\/transactions\/([^/]+)\?\$include=Lines$/.exec(path);
    if (lookup) {
      const key = decodeURIComponent(lookup[1]);
      this.lookups.push(key);
      const invoice = this.invoices.get(key);
      assert.ok(invoice);
      return invoice;
    }
    assert.equal(path, "/transactions/create");
    const model = body;
    const sale = model.type === "SalesInvoice";
    const credit = model.type === "ReturnInvoice";
    assert.equal(model.type, sale ? "SalesInvoice" : credit ? "ReturnInvoice" : "SalesOrder");
    assert.equal(model.commit, sale || credit);
    assert.equal(model.companyCode, "SHOP");
    assert.ok(object(object(model.addresses).singleLocation).country && model.customerCode);
    const currency = model.currencyCode;
    const key = model.code;
    assert.ok(typeof currency === "string" && typeof key === "string" && Array.isArray(model.lines));
    assert.match(String(model.date), /^\d{4}-\d\d-\d\d$/);
    if (this.invoices.has(key)) throw new Error("DocumentCodeConflict");
    const lines = model.lines.map(l => {
      assert.ok(typeof l.number === "string" && l.quantity > 0 && typeof l.taxIncluded === "boolean");
      const amount = toMinor(l.amount, currency);
      assert.ok(credit ? amount <= 0n && l.taxOverride.type === "TaxAmount" : amount >= 0n);
      const tax = credit ? toMinor(l.taxOverride.taxAmount, currency) : l.taxCode === "NT" ? 0n : fakeTax(amount, l.taxIncluded);
      if (credit) {
        assert.match(l.taxOverride.taxDate, /^\d{4}-\d\d-\d\d$/);
        this.lastCredit = { date: String(model.date), taxDate: l.taxOverride.taxDate };
      }
      return { lineNumber: l.number, quantity: l.quantity, lineAmount: rawJSON(l.amount), tax: fromMinor(tax, currency) };
    });
    const id = "ava-" + key;
    if (credit) assert.ok(typeof model.referenceCode === "string" && model.referenceCode);
    if (sale || credit) this.save(key, id, model.referenceCode as string | undefined, lines.map(l => l.lineNumber), body);
    const totalTax = fromMinor(sumMinor(lines.map(l => toMinor(l.tax, currency))), currency);
    const result = { type: model.type, referenceCode: model.referenceCode, status: model.commit ? "Committed" : "Temporary",
      id, code: key, currencyCode: currency, lines: lines.map(l => ({ ...l, tax: rawJSON(l.tax) })),
      totalTax: rawJSON(totalTax) };
    if (model.commit) this.invoices.set(key, { ...result, lines: result.lines.map(line => ({ ...line })) });
    return result;
  }
}
