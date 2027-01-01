export const tableRights = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];
export const sequenceRights = ["USAGE", "SELECT", "UPDATE"];
export const columnRights = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];

const restricted = new Map<string, string[]>();
function restrict(names: string, rights: string[]) {
  for (const name of names.split(" ")) restricted.set("cm__" + name, rights);
}
restrict("schema_migrations", ["SELECT"]);
restrict("market_catalog_exclusions cart_transforms", ["SELECT", "INSERT", "DELETE"]);
restrict("shipping_label_ledger order_shipping_lines return_dispositions reverse_delivery_lines subscription_cycle_batches reverse_deliveries", ["SELECT", "INSERT"]);
restrict("platform_apps console_bindings shop_keys shipping_accounts privacy_settings store_credit_holds digital_download_grants payment_customizations cart_validations delivery_customizations", ["SELECT", "INSERT", "UPDATE"]);
export const updates = new Set(["cm__subscription_cycle_batches.refused_keys",
  ..."tracking_number tracking_url tracking_company label_url label_created_at label_updated_at updated_at version".split(" ").map(c => "cm__reverse_deliveries." + c)]);

export function runtimeRights(name: string, kind: string): string[] {
  if (kind === "S") return ["USAGE", "SELECT"];
  if (kind === "v" || kind === "m") return ["SELECT"];
  return restricted.get(name) ?? tableRights.slice(0, 4);
}
