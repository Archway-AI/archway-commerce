import { fromMinor, toMinor } from "../money/money.ts";
import { taxDigest } from "./operations.ts";
import { isNonTaxableLine, NON_TAXABLE_AVALARA_TAX_CODE } from "./product-tax-code.ts";
import { object, restProvider, type Environment, type RestOptions } from "./rest-provider.ts";

type Credentials = { environment: Environment; accountId: string; licenseKey: string; companyCode: string };

export function avalaraAccountRef(accountId: string, companyCode: string) {
  return accountId + ":" + companyCode;
}

export function avalaraTaxProvider({ environment, accountId, licenseKey, companyCode }: Credentials, options: RestOptions = {}) {
  if (!accountId.trim() || !licenseKey.trim() || !companyCode.trim() || accountId.includes(":")) throw new Error("Invalid AvaTax configuration");
  const filter = encodeURIComponent("companyCode eq '" + companyCode.replaceAll("'", "''") + "'");
  return restProvider({
    id: "avalara",
    accountRef: avalaraAccountRef(accountId, companyCode),
    lookup: code => ({ path: "/companies/" + encodeURIComponent(companyCode) + "/transactions/" + encodeURIComponent(code) + "?$include=Lines" }),
    hosts: { sandbox: "https://sandbox-rest.avatax.com/api/v2", production: "https://rest.avatax.com/api/v2" },
    authorization: "Basic " + Buffer.from(accountId + ":" + licenseKey).toString("base64"),
    duplicate(value) {
      if (!value || typeof value !== "object") return false;
      const error = "error" in value ? value.error : value;
      return !!error && typeof error === "object" && "code" in error &&
        (error.code === "DocumentCodeConflict" || error.code === "TransactionAlreadyExistsError");
    },
    status: [
      { request: { path: "/utilities/ping" }, ready: data => data.authenticated === true },
      { request: { path: "/companies?$filter=" + filter }, ready: data => Array.isArray(data.value) &&
        data.value.some(c => c?.companyCode === companyCode && c.isActive === true) },
    ],
    request(doc) {
      const { state, ...address } = doc.address;
      const model = {
        type: doc.kind === "sale" ? "SalesInvoice" : doc.kind === "credit" ? "ReturnInvoice" : "SalesOrder",
        commit: doc.kind !== "quote", code: doc.key, companyCode, date: doc.refundDate ?? doc.date, currencyCode: doc.currency,
        customerCode: "guest", referenceCode: doc.parent, addresses: { singleLocation: { ...address, region: state } },
        lines: doc.lines.map(l => {
          const taxCode = l.reference === "shipping" ? "FR020100" : isNonTaxableLine(l) ? NON_TAXABLE_AVALARA_TAX_CODE : l.taxCode;
          return {
            number: l.reference, quantity: l.quantity, amount: fromMinor(l.amountMinor, doc.currency), taxIncluded: doc.inclusive,
            ...(taxCode && { taxCode }),
            ...(l.creditTax !== undefined && { taxOverride: { type: "TaxAmount", taxDate: doc.date, taxAmount: fromMinor(l.creditTax, doc.currency), reason: "Refund" } }),
          };
        }),
      };
      return { path: "/transactions/create", body: model };
    },
    parse(data, doc) {
      if (!Array.isArray(data.lines) || data.code !== doc.key || data.currencyCode !== doc.currency) throw new Error("Invalid invoice");
      if (doc.kind !== "quote" && (data.status !== "Committed" ||
          data.type !== (doc.kind === "sale" ? "SalesInvoice" : "ReturnInvoice") ||
          (doc.parent && data.referenceCode !== doc.parent))) throw new Error("Invoice mismatch");
      const expected = new Map(doc.lines.map(line => [line.reference, line]));
      const minor = (v: unknown) => {
        if (typeof v !== "string" || !/^-?\d+(?:\.\d+)?$/.test(v)) throw new Error("Invalid AvaTax decimal");
        return toMinor(v.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""), doc.currency);
      };
      const id = typeof data.id === "string" && data.id && data.id !== "0" ? data.id :
        doc.kind === "quote" ? "avalara-" + taxDigest(doc) : "";
      return { id, total: minor(data.totalTax), lines: data.lines.map(value => {
        const line = object(value);
        if (typeof line.lineNumber !== "string") throw new Error("Invalid line");
        const source = expected.get(line.lineNumber);
        if (!source || line.quantity !== source.quantity || minor(line.lineAmount) !== source.amountMinor) throw new Error("Line mismatch");
        return [line.lineNumber, minor(line.tax)];
      }) };
    },
  }, environment, options);
}
