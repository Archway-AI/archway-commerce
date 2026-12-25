/** A product-wide tax code: trimmed, 1 to 64 characters of letters, digits and . _ : -. Empty means the provider's default. */
const TAX_CODE = /^[A-Za-z0-9._:-]{1,64}$/;

/** The value to send to the engine: the trimmed code, or null when empty (which clears it). */
export function taxCodePayload(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

/** A short message when the value cannot be a tax code, otherwise null. Empty is valid. */
export function taxCodeProblem(value: string | null | undefined): string | null {
  const code = taxCodePayload(value);
  if (code === null || TAX_CODE.test(code)) return null;
  return "Use 1 to 64 letters, numbers, dots, underscores, colons or hyphens.";
}
