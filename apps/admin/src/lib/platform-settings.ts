// Shared form helpers for Archway Commerce settings.
import type { SettingsSection } from "./settings-types.ts";

/** The cards to show for the values in the form now: a card with `when` shows while any one of its conditions holds. */
export function visibleSections(sections: readonly SettingsSection[], values: Readonly<Record<string, string>>): SettingsSection[] {
  return sections.filter((s) => !s.when || s.when.some((w) => w.is.includes(values[w.name] ?? "")));
}

/**
 * The PATCH /settings body for the changed settings: `email.provider` goes to `{ email: { provider } }`. An emptied field is null, which
 * clears the stored setting back to its default.
 */
export function settingsPatchBody(values: Readonly<Record<string, string>>, changed: readonly string[]): Record<string, Record<string, string | null>> {
  const body: Record<string, Record<string, string | null>> = {};
  for (const name of changed) {
    const [group, field] = name.split(".") as [string, string];
    const value = (values[name] ?? "").trim();
    (body[group] ??= {})[field] = value || null;
  }
  return body;
}
