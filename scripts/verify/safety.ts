// What `pnpm verify` refuses, and how it keeps secrets out of what it writes.
//   - Any environment variable whose value holds sk_live_ or rk_live_, in the environment or in <repo>/.env or apps/admin/.env* (which
//     src/server.ts loads), stops every suite. Only the variable's NAME (and file) is ever printed.
//   - The stripe-sandbox suite needs a Stripe TEST secret key (sk_test_) in STRIPE_SECRET_KEY and refuses anything else.
//   - redact() masks anything that looks like a key, a webhook secret, a bearer token or a URL password, in logs and in REPORT.md.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

export type Env = Record<string, string | undefined>;

const LIVE_KEY = /(?:sk|rk)_live_/; // anywhere in the value: a quoted or prefixed key is still a live key

/** The names (never the values) of the variables that hold a live Stripe key, sorted. */
export function liveKeyVariables(env: Env): string[] {
  return Object.entries(env).filter(([, value]) => typeof value === "string" && LIVE_KEY.test(value)).map(([name]) => name).sort();
}

export const STRIPE_KEY_VARIABLE = "STRIPE_SECRET_KEY";

/** Why the stripe-sandbox suite may not use the environment's Stripe key, or undefined when it holds a test secret key. Never quotes the key. */
export function stripeTestKeyProblem(env: Env): string | undefined {
  const key = env[STRIPE_KEY_VARIABLE];
  if (!key) return `${STRIPE_KEY_VARIABLE} is not set (the suite needs a Stripe TEST secret key, sk_test_...)`;
  if (!key.startsWith("sk_test_")) return `${STRIPE_KEY_VARIABLE} is not a Stripe TEST secret key (it must start with sk_test_)`;
  return undefined;
}

const PATTERNS: [RegExp, string][] = [
  [/\b((?:sk|rk|pk)_(?:live|test))_[A-Za-z0-9_]{6,}/g, "$1_[redacted]"],
  [/\bwhsec_[A-Za-z0-9_]{6,}/g, "whsec_[redacted]"],
  [/\b(cmpub|cmpvt|cmk)_[A-Za-z0-9_-]{12,}/g, "$1_[redacted]"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [redacted]"],
  [/\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, "$1 [redacted]"],
  [/\b(PGPASSWORD=)(?!\[redacted\])\S+/g, "$1[redacted]"],
  [/(postgres(?:ql)?:\/\/[^:/@\s]*):(?!\[redacted\]@)[^@\s]+@/g, "$1:[redacted]@"],
];

/** The text with every key-like value masked. Idempotent. */
export function redact(text: string): string {
  return PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/**
 * The variables of <root>/.env and apps/admin/.env* that hold a live key: src/server.ts loads ./.env for every variable the environment does not
 * set, and every step runs from the repository root, so a live key there reaches the engine although process.env is clean. File and NAME only.
 */
export function envFileLiveKeys(root: string): { file: string; name: string }[] {
  const admin = join(root, "apps/admin");
  const files = [".env", ...(existsSync(admin) ? readdirSync(admin).filter((f) => f.startsWith(".env")).sort().map((f) => `apps/admin/${f}`) : [])];
  return files.filter((file) => existsSync(join(root, file))).flatMap((file) =>
    liveKeyVariables(parseEnv(readFileSync(join(root, file), "utf8"))).map((name) => ({ file, name })));
}
