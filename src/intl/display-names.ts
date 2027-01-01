const cache = new Map<Intl.DisplayNamesOptions["type"], Intl.DisplayNames>();

/** Lazily instantiated English `Intl.DisplayNames` formatter cached by type. */
export function displayNames(type: Intl.DisplayNamesOptions["type"]): Intl.DisplayNames {
  let formatter = cache.get(type);
  if (!formatter) {
    formatter = new Intl.DisplayNames(["en"], { type });
    cache.set(type, formatter);
  }
  return formatter;
}

function safeName(type: Intl.DisplayNamesOptions["type"], code: string): string | undefined {
  try {
    return displayNames(type).of(code);
  } catch {
    return undefined;
  }
}

export const regionName = (code: string): string | undefined => safeName("region", code);
export const languageName = (code: string): string | undefined => safeName("language", code);
export const currencyName = (code: string): string | undefined => safeName("currency", code);
