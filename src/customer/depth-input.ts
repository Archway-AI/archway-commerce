// Parsers for the customer-depth routes and executors. Inputs follow Shopify's Admin GraphQL input types: MailingAddressInput for addresses.
import { object, readers, WriteError } from "../admin/input.ts";
import type { AddressInput } from "./addresses.ts";

const { optional, nullable, text, bool } = readers;
const STRING_FIELDS = ["address1", "address2", "city", "company", "countryCode", "firstName", "lastName", "phone", "provinceCode", "zip"] as const;

/**
 * `{ address: MailingAddressInput, setAsDefault? }`. Shopify's phone and provinceCode are this engine's phoneNumber and zoneCode.
 * A key that is absent is left as it is on update; null clears it.
 */
export function addressInput(body: unknown): { address: AddressInput; setAsDefault: boolean } {
  const input = object(body ?? {}, "body");
  const raw = object(input.address ?? {}, "address");
  const unknown = Object.keys(raw).find((k) => !(STRING_FIELDS as readonly string[]).includes(k));
  if (unknown) throw new WriteError(400, `address.${unknown} is not a MailingAddressInput field`, [{ field: ["address", unknown], message: `${unknown} is not a field of MailingAddressInput`, code: "INVALID" }]);
  const address: AddressInput = {};
  for (const key of STRING_FIELDS) {
    if (!(key in raw)) continue;
    const value = optional(nullable(text))(raw[key], `address.${key}`) as string | null;
    const to = key === "phone" ? "phoneNumber" : key === "provinceCode" ? "zoneCode" : key;
    address[to] = key === "countryCode" && value ? value.trim().toUpperCase() : value;
  }
  return { address, setAsDefault: optional(bool)(input.setAsDefault, "setAsDefault") ?? false };
}
