import { isTest, withoutComments } from "./files.ts";

export type EnvFinding = {
  file: string;
  line: number;
  rule: "shop-env-bypass" | "unclassified-env" | "unused-env";
  message: string;
};

const SETTINGS = "src/shop/settings.ts";
// Tools for one-off jobs and local dev servers, not the engine. They read their own variables, and say which in their first lines.
const TOOLING = ["scripts/shopify-events/", "scripts/bench/", "scripts/import-shopify/", "scripts/shopify-mirror.ts", "scripts/import-canonical-ndjson.ts", "scripts/dev-customer-server.ts", "scripts/dev-thanks-server.ts",
  "scripts/pilot-store/", "scripts/verify-hydrogen/",
  "scripts/test-dates.ts", "scripts/lib/test-clock.ts"];
const reads = (code: string) => [...code.matchAll(/(?:\bprocess\.env|\benv)(?:\.([A-Z][A-Z0-9_]+)|\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\])/g)];

export function scanEnvClassification(
  files: readonly { path: string; text: string }[],
  shop: readonly string[],
  deployment: Readonly<Record<string, string>>,
): EnvFinding[] {
  const findings: EnvFinding[] = [];
  const all = new Set<string>();
  for (const { path: file, text } of files) {
    if (isTest(file) || !text.includes("env")) continue;
    const code = withoutComments(text);
    const tooling = TOOLING.some(prefix => file.startsWith(prefix));
    for (const match of reads(code)) {
      const name = match[1] ?? match[2]!;
      all.add(name);
      if (tooling) continue;
      const line = () => code.slice(0, match.index).split("\n").length;
      if (shop.includes(name)) {
        if (file !== SETTINGS) findings.push({ file, line: line(), rule: "shop-env-bypass",
          message: `${name} belongs to SHOP_ENV. Use shopSettings(orgId) from ${SETTINGS}.` });
      } else if (!(name in deployment) && !(file === "src/shop/resolve.ts" && name === "ARCHWAY_SHOP_ORG_ID")) {
        findings.push({ file, line: line(), rule: "unclassified-env",
          message: `Classify ${name} in ${SETTINGS}. Add shop values to SHOP_ENV and settingsFromEnv and use shopSettings(orgId). Add shared values to DEPLOYMENT_ENV with a reason.` });
      }
    }
  }
  for (const name of [...shop, ...Object.keys(deployment)]) {
    if (all.has(name) || (name.startsWith("DATABASE_") && name !== "DATABASE_URL")) continue;
    findings.push({ file: SETTINGS, line: 1, rule: "unused-env",
      message: `Remove unused ${name} from ${shop.includes(name) ? "SHOP_ENV" : "DEPLOYMENT_ENV"} in ${SETTINGS}.` });
  }
  return findings;
}
