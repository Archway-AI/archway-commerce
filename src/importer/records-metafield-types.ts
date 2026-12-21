const legacyTypes = new Map<string, (value: string) => string>([
  ["string", (value) => /[\r\n]/.test(value) ? "multi_line_text_field" : "single_line_text_field"],
  ["integer", () => "number_integer"],
  ["json_string", () => "json"],
]);

export const LEGACY_METAFIELD_TYPES = {
  has: (type: string) => legacyTypes.has(type),
  get: (type: string, value = "") => legacyTypes.get(type)?.(value),
};
