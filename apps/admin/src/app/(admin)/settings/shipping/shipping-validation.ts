/** Pure validation for shipping zones and rates, including cross-zone country conflicts and inverted range checks. */

export type ExistingZoneSummary = {
  id: string;
  name: string;
  countries: readonly string[];
  /** A zone with regions is more specific than a country-only zone: the pricing engine lets it win, so the two may share a country. */
  regions: readonly string[];
  active: boolean;
};

export function parseCountryCodes(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const code = raw.trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

const ISO_ALPHA2 = /^[A-Z]{2}$/;

export function validateZoneInput({
  name,
  rawCountries,
  active,
  existingZones = [],
  editingZoneId,
}: {
  name: string;
  rawCountries: string;
  active: boolean;
  existingZones?: readonly ExistingZoneSummary[];
  editingZoneId?: string | undefined;
}): { ok: true; name: string; countries: string[] } | { ok: false; error: string } {
  const trimmedName = name.trim();
  if (!trimmedName) return { ok: false, error: "Enter a zone name." };
  const countries = parseCountryCodes(rawCountries);
  if (countries.length === 0) {
    return { ok: false, error: "Add at least one country, such as US, or * for the rest of the world." };
  }
  for (const code of countries) {
    if (code !== "*" && !ISO_ALPHA2.test(code)) {
      return {
        ok: false,
        error: `Invalid country code "${code}". Use two-letter ISO codes such as US, CA, or * for rest of world.`,
      };
    }
  }
  // Only a country-only zone that this save newly overlaps with another country-only zone is refused.
  // The engine resolves everything else deterministically (region beats country beats "*", position breaks ties),
  // and a country the zone already saved must never block an edit of it.
  const self = existingZones.find((z) => z.id === editingZoneId);
  if (active && !self?.regions.length) {
    const saved = new Set(self?.active ? self.countries.map((c) => c.toUpperCase()) : []);
    const added = countries.filter((c) => !saved.has(c));
    for (const other of existingZones) {
      if (!other.active || other.id === editingZoneId || other.regions.length > 0) continue;
      const otherSet = new Set(other.countries.map((c) => c.toUpperCase()));
      const overlap = added.find((c) => otherSet.has(c));
      if (overlap) {
        return {
          ok: false,
          error: `Country ${overlap} is already covered by another active shipping zone (${other.name}). Remove it there or deactivate one zone to avoid conflicting checkout rates.`,
        };
      }
    }
  }
  return { ok: true, name: trimmedName, countries };
}

export function validateRateInput({
  name,
  kind,
  pickup,
  amountMinor,
  freeOverMinor,
  minWeightGrams,
  maxWeightGrams,
  minSubtotalMinor,
  maxSubtotalMinor,
}: {
  name: string;
  kind: "flat" | "weight" | "price";
  pickup: boolean;
  amountMinor: number | null;
  freeOverMinor: number | null;
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
  minSubtotalMinor: number | null;
  maxSubtotalMinor: number | null;
}): { ok: true } | { ok: false; error: string } {
  if (!name.trim()) return { ok: false, error: "Enter a rate name." };
  const parts = [amountMinor, freeOverMinor, minSubtotalMinor, maxSubtotalMinor, minWeightGrams, maxWeightGrams];
  if (amountMinor === null || parts.some((p) => p !== null && (!Number.isSafeInteger(p) || p < 0))) {
    return { ok: false, error: "Enter amounts of zero or more." };
  }
  if (!pickup && kind === "weight") {
    if (minWeightGrams === null && maxWeightGrams === null) {
      return { ok: false, error: "Enter a minimum or maximum weight." };
    }
    if (minWeightGrams !== null && maxWeightGrams !== null && minWeightGrams > maxWeightGrams) {
      return { ok: false, error: "Minimum weight cannot exceed maximum weight." };
    }
  }
  if (!pickup && kind === "price") {
    if (minSubtotalMinor === null && maxSubtotalMinor === null) {
      return { ok: false, error: "Enter a minimum or maximum order price." };
    }
    if (minSubtotalMinor !== null && maxSubtotalMinor !== null && minSubtotalMinor > maxSubtotalMinor) {
      return { ok: false, error: "Minimum order price cannot exceed maximum order price." };
    }
  }
  return { ok: true };
}
