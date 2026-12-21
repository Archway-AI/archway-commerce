// Settings of the abandoned-checkout reminder. Reminding is a message to a shopper, so it is off until a person turns it on:
//
//   ABANDONED_CHECKOUT_AFTER_HOURS   how long a checkout must sit untouched before one reminder is queued (a number from 1 to 168).
//                                    Unset means no reminders. A bad value is kept as text and the job refuses to run (503), so a typo
//                                    never sends mail early and never takes the storefront down.
//
// Who may be mailed is the same rule as every other email (EMAIL_ALLOWED_RECIPIENTS outside production, src/email/config.ts).
import { settingsFromEnv } from "../shop/settings.ts";

export type AbandonedConfig = { afterHours?: number; problem?: string };

export const MIN_HOURS = 1;
export const MAX_HOURS = 168;

export function abandonedConfigFromEnv(env: NodeJS.ProcessEnv, settings = settingsFromEnv(env)): AbandonedConfig {
  const raw = settings.abandoned.afterHours?.trim();
  if (!raw) return {};
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < MIN_HOURS || hours > MAX_HOURS) {
    return { problem: `ABANDONED_CHECKOUT_AFTER_HOURS must be a number from ${MIN_HOURS} to ${MAX_HOURS}, not ${JSON.stringify(raw.slice(0, 40))}` };
  }
  return { afterHours: hours };
}
