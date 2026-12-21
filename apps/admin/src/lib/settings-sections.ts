/** The `?section=` values of /settings that open a page. Any other value is a 404. */
export const SETTINGS_SECTIONS = ["shipping", "taxes", "markets", "filters"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export const isSettingsSection = (value: unknown): value is SettingsSection =>
  typeof value === "string" && (SETTINGS_SECTIONS as readonly string[]).includes(value);

/**
 * True when /settings was asked for a section that does not exist: a value that is not listed, or more than one value (Next gives the page an
 * array then). No `section`, or an empty one, is the General page. Proxy uses this to answer 404 before the response starts streaming.
 */
export function unknownSettingsSection(params: URLSearchParams) {
  const values = params.getAll("section");
  if (values.length === 0 || (values.length === 1 && values[0] === "")) return false;
  return values.length > 1 || !isSettingsSection(values[0]);
}
