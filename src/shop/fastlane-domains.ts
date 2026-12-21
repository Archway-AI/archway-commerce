import { domainToASCII } from "node:url";
import suffixes from "./public-suffix-list.json" with { type: "json" };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
let rules: Set<string> | undefined;

/** The registrable domain, including private suffixes so a shared hosting service is never granted wholesale. */
export function fastlaneRoot(host: string): string | undefined {
  if (typeof host !== "string" || host.length > 253) return;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every(label => LABEL.test(label)) || domainToASCII(host) !== host) return;
  rules ??= new Set(suffixes.rules.join(" ").split(" "));
  // Longest suffix wins, except that an exception rule names the registrable domain itself.
  // Reject unknown suffixes instead of assuming every final label is a TLD.
  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    if (rules.has("!" + suffix)) return suffix;
    if (rules.has(suffix) || rules.has("*." + labels.slice(i + 1).join("."))) {
      return i > 0 ? labels.slice(i - 1).join(".") : undefined;
    }
  }
}

export const isFastlaneRoot = (domain: string): boolean => typeof domain === "string" && fastlaneRoot(domain) === domain;

export function parseFastlaneDomains(value: string): string[] | undefined {
  if (/[^a-z0-9., -]/.test(value)) return;
  const domains = value.split(",").map(domain => domain.trim());
  return domains.every(isFastlaneRoot) ? [...new Set(domains)] : undefined;
}
