export const API_VERSION = "2026-10";

export const TOOLSETS = ["core", "catalog", "orders", "customers", "discounts", "content", "analytics", "settings", "all"] as const;
export type Toolset = (typeof TOOLSETS)[number];

export function parseToolsets(csv: string): Toolset[] {
  const names = csv.split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
  const unknown = names.filter((n) => !(TOOLSETS as readonly string[]).includes(n));
  if (unknown.length || !names.length) {
    throw new Error(`Unknown toolset ${unknown.join(", ") || "(none given)"}: choose from ${TOOLSETS.join(", ")}`);
  }
  return [...new Set(names)] as Toolset[];
}
