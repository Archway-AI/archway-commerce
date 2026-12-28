import type { MailingAddress } from "../../../../lib/engine-types.ts";

export function slipDestination(address: MailingAddress | null) {
  return {
    name: address?.name || [address?.firstName, address?.lastName].filter(Boolean).join(" ") || "Not known",
    address: [address?.address1, address?.address2, address?.city, address?.provinceCode || address?.province, address?.zip, address?.countryCode || address?.country].filter(Boolean).join(", ") || "Not known",
  };
}
