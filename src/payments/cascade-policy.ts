import type { PaymentProviderId } from "./port.ts";

type MitRoute = {
  provider: PaymentProviderId;
  providerAccountId: string;
  merchantAccountId: string;
};

export type MitCascadeInput = {
  source: MitRoute;
  target: MitRoute & {
    active: boolean;
    accepting: boolean;
    retiredAt: Date | string | null;
    supportsVaultMit: boolean;
    supportsCurrency: boolean;
  };
  outcome: "decline" | "unknown" | "success" | "unsent";
  declineCode: string;
  final: boolean;
  retryAfter?: "soon" | "later" | "never";
  mastercardMac?: string;
  visaCategory?: number;
  vA3CardNetworkComplianceConfirmed?: boolean;
  cascadeAttempts: number;
  maxCascadeAttempts: number;
  priorAttemptsConfirmedNonCharging: boolean;
  mitEligible: boolean;
  consentCoversTarget: boolean;
};

const softDeclines = new Set(["processor_unavailable", "try_again_later", "issuer_unavailable"]);
const blockedAdvice = new Set(["03", "21", "24", "25", "26", "27", "28", "29", "30"]);

export function canCascadeMitAttempt(input: MitCascadeInput): boolean {
  if (input.vA3CardNetworkComplianceConfirmed !== true || input.priorAttemptsConfirmedNonCharging !== true) return false;
  if (input.outcome !== "decline" || input.final !== false || !softDeclines.has(input.declineCode)) return false;
  if (input.retryAfter !== undefined && input.retryAfter !== "soon") return false;
  if (input.mastercardMac !== undefined && (!/^\d{2}$/.test(input.mastercardMac) || blockedAdvice.has(input.mastercardMac))) return false;
  if (input.visaCategory === 1) return false;

  const { source, target, cascadeAttempts, maxCascadeAttempts } = input;
  if (!Number.isSafeInteger(cascadeAttempts) || cascadeAttempts < 0 ||
      !Number.isSafeInteger(maxCascadeAttempts) || cascadeAttempts >= maxCascadeAttempts) return false;

  if (!source.provider || source.provider !== target.provider ||
      !source.providerAccountId?.trim() || source.providerAccountId !== target.providerAccountId ||
      !source.merchantAccountId?.trim() || !target.merchantAccountId?.trim() ||
      source.merchantAccountId === target.merchantAccountId) return false;

  return target.active === true && target.accepting === true && target.retiredAt === null &&
    target.supportsVaultMit === true && target.supportsCurrency === true &&
    input.mitEligible === true && input.consentCoversTarget === true;
}
