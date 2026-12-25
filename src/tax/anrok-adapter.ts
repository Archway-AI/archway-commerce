import { createHash } from "node:crypto";
import { minorAsNumber, numberAsMinor } from "../money/money.ts";
import { taxDigest } from "./operations.ts";
import { object, restProvider, type Environment, type RestOptions } from "./rest-provider.ts";

type Credentials = { environment: Environment; apiKey: string };

function amount(value: bigint) {
  const integer = minorAsNumber(value);
  if (!Number.isSafeInteger(integer)) throw new Error("Invalid Anrok amount");
  return integer;
}

function minor(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("Invalid Anrok tax");
  return numberAsMinor(value);
}

export function anrokAccountRef(apiKey: string) {
  return "anrok-key-sha256:" + createHash("sha256").update("archway:anrok:account-ref:v1:").update(apiKey).digest("hex").slice(0, 24);
}

export function anrokTaxProvider({ environment, apiKey }: Credentials, options: RestOptions = {}) {
  if (!apiKey.trim() || /[\r\n]/.test(apiKey)) throw new Error("Invalid Anrok configuration");
  return restProvider({
    id: "anrok",
    accountRef: anrokAccountRef(apiKey),
    hosts: { sandbox: "https://api.sandbox.anrok.com/v1", production: "https://api.anrok.com/v1" },
    authorization: "Bearer " + apiKey,
    // A read-only seller request verifies the token without retrieving customer records.
    status: [{ request: { path: "/seller/products/list", body: { limit: 1 } }, ready: data => Array.isArray(data.products) }],
    request(doc) {
      const { state, ...address } = doc.address;
      const ephemeral = doc.kind === "quote";
      return {
        path: "/seller/transactions/" + (ephemeral ? "createEphemeral" : "createOrUpdate"),
        body: {
          id: ephemeral ? undefined : doc.key, parentTransactionId: doc.parent,
          currencyCode: doc.currency, accountingDate: doc.date, customerAddress: { ...address, region: state },
          lineItems: doc.lines.map(l => ({
            id: l.reference, productExternalId: l.taxCode || l.reference, quantity: String(l.quantity),
            amount: amount(l.amountMinor), isTaxIncludedInAmount: doc.inclusive,
          })),
        },
      };
    },
    parse(data, doc) {
      if (!Array.isArray(data.lineItems) || (data.id !== undefined && data.id !== doc.key)) throw new Error("Invalid transaction");
      return { id: doc.kind === "quote" ? "anrok-" + taxDigest(doc) : doc.key,
        total: minor(data.taxAmountToCollect), lines: data.lineItems.map(value => {
          const line = object(value);
          if (typeof line.id !== "string") throw new Error("Invalid line");
          return [line.id, minor(line.taxAmountToCollect)];
        }) };
    },
  }, environment, options);
}
