import type braintree from "braintree";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Attachment } from "./evidence.ts";
import { Agent } from "node:https";
import type { CallOptions } from "../checkout/stripe.ts";
import { displayNames } from "../intl/display-names.ts";
import { isFastlaneRoot } from "../shop/fastlane-domains.ts";
import { isVenmoProfileId } from "../shop/venmo-profile.ts";
import type { Failure, Result } from "./port.ts";

export type BraintreeCredentials = {
  merchantId: string;
  merchantAccountId: string;
  publicKey: string;
  privateKey: string;
  environment: "sandbox" | "production";
  citProfileVerified?: boolean;
  transactionSource?: "recurring_first";
  /** The Venmo business profile a Venmo sale names. Public, and sent only on Venmo sales. */
  venmoProfileId?: string;
};

export { isVenmoProfileId };

export type ClientTokenRequest = { merchantAccountId: string; domains?: string[] };

export function validDomains(domains: readonly string[]) {
  return Array.isArray(domains) && domains.length > 0 && domains.every(isFastlaneRoot);
}

// Check the collector envelope only. Forward the original string byte-for-byte.
export function validDeviceData(value: unknown): value is string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 8192) return false;
  try {
    const data: unknown = JSON.parse(value);
    return data !== null && typeof data === "object" && !Array.isArray(data);
  } catch {
    return false;
  }
}

export type ThreeDSecureInfo = {
  status?: string;
  liabilityShifted?: boolean;
  liabilityShiftPossible?: boolean;
  threeDSecureAuthenticationId?: string;
  acsTransactionId?: string;
  dsTransactionId?: string;
};

export type ChallengeProof = {
  jti: string;
  originalNonce: string;
  verifiedNonce: string;
  amountMinor: string;
  currency: string;
  authenticationId: NonNullable<ReturnType<typeof authenticationId>>;
};

export type PaymentMethodNonce = {
  type: string;
  details: { bin?: string; lastTwo?: string; countryOfIssuance?: string };
  binData?: { countryOfIssuance?: string };
  threeDSecureInfo?: ThreeDSecureInfo;
};

const SCA_ALPHA3 = {
  AT: "AUT", BE: "BEL", BG: "BGR", HR: "HRV", CY: "CYP", CZ: "CZE", DK: "DNK", EE: "EST", FI: "FIN", FR: "FRA",
  DE: "DEU", GR: "GRC", HU: "HUN", IE: "IRL", IT: "ITA", LV: "LVA", LT: "LTU", LU: "LUX", MT: "MLT", NL: "NLD",
  PL: "POL", PT: "PRT", RO: "ROU", SK: "SVK", SI: "SVN", ES: "ESP", SE: "SWE", IS: "ISL", LI: "LIE", NO: "NOR", GB: "GBR",
} as const;
let issuerCodesCache: Map<string, string> | undefined;
function issuerCodes(): Map<string, string> {
  if (issuerCodesCache) return issuerCodesCache;
  const map = new Map<string, string>();
  const regions = displayNames("region");
  for (const [code, alpha3] of Object.entries(SCA_ALPHA3)) {
    map.set(code, code);
    map.set(alpha3, code);
    map.set(regions.of(code)!.toUpperCase(), code);
  }
  map.set("CZECH REPUBLIC", "CZ");
  map.set("UK", "GB");
  issuerCodesCache = map;
  return map;
}
export const scaCountries: ReadonlySet<string> = new Set(Object.keys(SCA_ALPHA3));

export function issuerCountry(card: PaymentMethodNonce) {
  for (const raw of [card.details.countryOfIssuance, card.binData?.countryOfIssuance]) {
    if (typeof raw !== "string") continue;
    const code = issuerCodes().get(raw.trim().toUpperCase());
    if (code) return code;
  }
}

export const BRAINTREE_SDK_3DS_LINKAGE_PROVEN = false;

export const authenticationFields = ["threeDSecureAuthenticationId", "acsTransactionId", "dsTransactionId"] as const;

export function authenticationId(info?: ThreeDSecureInfo) {
  for (const field of authenticationFields) {
    const value = info?.[field];
    if (typeof value === "string" && value.trim()) return { field, value };
  }
}

export function acceptedThreeDSecure(info?: ThreeDSecureInfo) {
  return info?.liabilityShifted === true &&
    (info.status === "authenticate_successful" || info.status === "authenticate_attempt_successful");
}

export type Sale = {
  merchantAccountId: string;
  orderId: string;
  amount: string;
  paymentMethodNonce?: string;
  deviceData?: string;
  paymentMethodToken?: string;
  transactionSource?: "recurring" | "recurring_first";
  networkTransactionId?: string;
  options: { submitForSettlement: boolean; threeDSecure?: { required: true }; storeInVaultOnSuccess?: boolean; venmo?: { profileId: string } };
};
export type RefundRequest = string | { amount: string; orderId?: string };
export type Transaction = {
  id: string;
  merchantAccountId: string;
  orderId: string;
  status: string;
  amount: string;
  currencyIsoCode: string;
  createdAt: Date | string;
  customer?: { id?: string };
  creditCard?: { token?: string };
  paypalAccount?: { token?: string };
  venmoAccount?: { token?: string };
  networkTransactionId?: string;
  refundedTransactionId?: string;
  refundIds?: string[];
  gatewayRejectionReason?: string;
  threeDSecureInfo?: ThreeDSecureInfo;
};
export type TransactionResult = { success: boolean; transaction?: Transaction };

type EvidenceResult = { success: boolean };
export type BraintreeEvidence = {
  id?: string; comment?: string; documentId?: string; filename?: string; fileName?: string; url?: string;
};
type Dispute = {
  id: string; status: string; merchantAccountId: string;
  evidence?: BraintreeEvidence[];
};
type UploadResult = EvidenceResult & { documentUpload?: { id: string } };

export function evidenceFilename(file: Attachment, hash = createHash("sha256").update(file.bytes).digest("hex")) {
  const extension = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" }[file.mimeType];
  return `evidence-${hash}.${extension}`;
}

export interface BraintreeGateway {
  documentUpload: {
    create(request: { kind: "evidence_document"; file: Attachment }): Promise<UploadResult>;
  };
  dispute: {
    find(id: string): Promise<EvidenceResult & { dispute?: Dispute }>;
    addTextEvidence(id: string, request: { content: string; category?: string }): Promise<EvidenceResult>;
    addFileEvidence(id: string, request: { documentId: string; category?: string }): Promise<EvidenceResult>;
    finalize(id: string): Promise<EvidenceResult>;
  };
  readonly threeDSecureLinkageProven?: boolean;
  readonly environment?: BraintreeCredentials["environment"];
  findNonce(nonce: string): Promise<PaymentMethodNonce>;
  paymentMethodNonce: { find(nonce: string): Promise<PaymentMethodNonce> };
  verifyChallenge?(proof: ChallengeProof): Promise<boolean>;
  clientToken: { generate(p: ClientTokenRequest): Promise<{ clientToken: string }> };
  transaction: {
    sale(p: Sale): Promise<TransactionResult>;
    submitForSettlement(id: string, amount: string): Promise<TransactionResult>;
    void(id: string): Promise<TransactionResult>;
    refund(id: string, request: RefundRequest): Promise<TransactionResult>;
    find(id: string): Promise<Transaction>;
    search(orderId: string, merchantAccountId: string): Promise<Transaction[]>;
  };
}

export class BraintreeFailure extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.code);
    this.failure = failure;
  }
}

export function rejectProvider(
  code: Extract<Failure, { kind: "provider" }>["code"],
  unknown = false,
  reason?: Extract<Failure, { kind: "provider" }>["reason"],
): never {
  throw new BraintreeFailure({ kind: "provider", code, unknown, ...(reason ? { reason } : {}) });
}

type BraintreeSdk = typeof import("braintree");
let braintreeModule: Promise<BraintreeSdk> | undefined;
function loadBraintree(): Promise<BraintreeSdk> {
  return braintreeModule ??= import("braintree").then((m) => ((m as { default?: BraintreeSdk }).default ?? m) as BraintreeSdk);
}

async function createSdkGateway(c: BraintreeCredentials, timeoutMs: number, signal?: AbortSignal): Promise<braintree.BraintreeGateway> {
  if (!["sandbox", "production"].includes(c.environment)) rejectProvider("configuration");
  signal?.throwIfAborted();
  const bt = await loadBraintree();
  signal?.throwIfAborted();
  const gateway = new bt.BraintreeGateway({
    environment: c.environment === "sandbox" ? bt.Environment.Sandbox : bt.Environment.Production,
    merchantId: c.merchantId,
    privateKey: c.privateKey,
    publicKey: c.publicKey,
  });
  gateway.config.timeout = timeoutMs;
  if (signal) {
    const agent = new Agent({ keepAlive: false });
    signal.throwIfAborted();
    signal.addEventListener("abort", () => agent.destroy(), { once: true });
    gateway.config.customHttpAgent = agent;
  }
  return gateway;
}

export type LazyBraintreeSdk = Pick<braintree.BraintreeGateway, "webhookNotification" | "settlementBatchSummary">;

export function sdkGateway(c: BraintreeCredentials, timeoutMs: number, signal?: AbortSignal): LazyBraintreeSdk {
  if (!["sandbox", "production"].includes(c.environment)) rejectProvider("configuration");
  signal?.throwIfAborted();
  let gatewayPromise: Promise<braintree.BraintreeGateway> | undefined;
  const getGateway = () => gatewayPromise ??= createSdkGateway(c, timeoutMs, signal);
  return {
    webhookNotification: {
      parse: async (signature: string, payload: string) => (await getGateway()).webhookNotification.parse(signature, payload),
    },
    settlementBatchSummary: {
      generate: async (request: { settlementDate: string; groupByCustomField?: string }) =>
        (await getGateway()).settlementBatchSummary.generate(request),
    },
  } as LazyBraintreeSdk;
}

function project(row: braintree.Transaction): Transaction {
  const { id, status, amount, currencyIsoCode, createdAt, networkTransactionId, refundedTransactionId, refundIds, gatewayRejectionReason } = row;
  const venmo = "venmoAccountDetails" in row ? row.venmoAccountDetails : null;
  return {
    id,
    status,
    amount,
    currencyIsoCode,
    createdAt,
    networkTransactionId,
    threeDSecureInfo: row.threeDSecureInfo,
    refundedTransactionId,
    ...(Array.isArray(refundIds) ? { refundIds: [...refundIds] } : {}),
    ...(gatewayRejectionReason ? { gatewayRejectionReason } : {}),
    merchantAccountId: row.merchantAccountId ?? "",
    orderId: row.orderId ?? "",
    creditCard: { token: row.creditCard?.token },
    paypalAccount: { token: row.paypalAccount?.token },
    venmoAccount: venmo && typeof venmo === "object" && "token" in venmo && typeof venmo.token === "string" ? { token: venmo.token } : undefined,
    customer: { id: row.customer?.id },
  };
}

function normalized(result: { success: boolean; transaction?: braintree.Transaction }): TransactionResult {
  return { success: result.success, transaction: result.transaction && project(result.transaction) };
}

export function transport(c: BraintreeCredentials, ms: number, signal: AbortSignal): BraintreeGateway {
  if (!["sandbox", "production"].includes(c.environment)) rejectProvider("configuration");
  signal.throwIfAborted();
  let sdkPromise: Promise<braintree.BraintreeGateway> | undefined;
  const getSdk = () => sdkPromise ??= createSdkGateway(c, ms, signal);
  const getExtras = async () => (await getSdk()) as unknown as {
    dispute: BraintreeGateway["dispute"];
    documentUpload: { create(p: { kind: string; file: Readable & { path: string } }): Promise<UploadResult> };
  };
  async function findNonce(nonce: string) {
    const row = await (await getSdk()).paymentMethodNonce.find(nonce);
    if (!row.type || (row.nonce && row.nonce !== nonce)) rejectProvider("malformed");
    const { bin, lastTwo } = row.details ?? {};
    const country = row.details && "countryOfIssuance" in row.details ? row.details.countryOfIssuance : undefined;
    return {
      type: row.type,
      details: { bin, lastTwo, ...(typeof country === "string" && { countryOfIssuance: country }) },
      binData: { countryOfIssuance: row.binData?.countryOfIssuance },
      threeDSecureInfo: row.threeDSecureInfo,
    };
  }
  return {
    environment: c.environment,
    dispute: {
      find: async (id) => (await getExtras()).dispute.find(id),
      addTextEvidence: async (id, request) => (await getExtras()).dispute.addTextEvidence(id, request),
      addFileEvidence: async (id, request) => (await getExtras()).dispute.addFileEvidence(id, request),
      finalize: async (id) => (await getExtras()).dispute.finalize(id),
    },
    documentUpload: {
      async create({ kind, file }) {
        // The Node SDK reopens stream.path and infers the MIME type from its extension.
        const directory = await mkdtemp(join(tmpdir(), "bt-evidence-"));
        try {
          const path = join(directory, evidenceFilename(file));
          await writeFile(path, file.bytes, { mode: 0o600, signal });
          signal.throwIfAborted();
          return await (await getExtras()).documentUpload.create({ kind, file: Object.assign(Readable.from(file.bytes), { path }) });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    },
    threeDSecureLinkageProven: BRAINTREE_SDK_3DS_LINKAGE_PROVEN,
    findNonce,
    paymentMethodNonce: { find: findNonce },
    clientToken: {
      async generate(p) {
        const result = await (await getSdk()).clientToken.generate(p);
        if (!result.success || typeof result.clientToken !== "string") rejectProvider("configuration");
        return { clientToken: result.clientToken };
      },
    },
    transaction: {
      // Braintree Vault manages network linkage. The SDK only accepts previousNetworkTransactionId
      // under externalVault, which would incorrectly describe a Braintree-vaulted token.
      sale: async ({ networkTransactionId: _, ...sale }) => normalized(await (await getSdk()).transaction.sale(sale)),
      submitForSettlement: async (id, amount) => normalized(await (await getSdk()).transaction.submitForSettlement(id, amount)),
      void: async (id) => normalized(await (await getSdk()).transaction.void(id)),
      refund: async (id, request) => {
        const sdk = await getSdk();
        const call = sdk.transaction.refund as (
          transactionId: string,
          options: RefundRequest,
        ) => Promise<braintree.ValidatedResponse<braintree.Transaction>>;
        return normalized(await call.call(sdk.transaction, id, request));
      },
      find: async (id) => project(await (await getSdk()).transaction.find(id)),
      async search(orderId, merchantAccountId) {
        const sdk = await getSdk();
        const rows: Transaction[] = [];
        const stream = sdk.transaction.search((search) => {
          search.orderId().is(orderId);
          search.merchantAccountId().is(merchantAccountId);
          search.type().is("sale");
        });
        signal.addEventListener("abort", () => stream.destroy(), { once: true });
        for await (const row of stream) {
          rows.push(project(row));
          if (rows.length > 1) break;
        }
        return rows;
      },
    },
  };
}

export function validOptions({ timeoutMs, retries }: CallOptions, write: boolean) {
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647 && (retries === 0 || (!write && retries === 1));
}

export async function braintreeCall<T>(o: CallOptions, write: boolean, run: (ms: number, signal: AbortSignal) => Promise<T>): Result<T> {
  if (!validOptions(o, write)) return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
  const deadline = performance.now() + o.timeoutMs;
  for (let i = 0; ; i++) {
    const controller = new AbortController();
    const ms = Math.ceil(deadline - performance.now());
    const timeout = new BraintreeFailure({ kind: "retryable", code: "timeout", outcome: write ? "unknown" : "unsent" });
    const timer = setTimeout(() => controller.abort(timeout), ms);
    try {
      if (ms <= 0) throw timeout;
      const value = await Promise.race([
        run(ms, controller.signal),
        new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(timeout), { once: true })),
      ]);
      return { ok: true, value };
    } catch (e) {
      if (e instanceof BraintreeFailure) return { ok: false, error: e.failure };
      if (i >= o.retries || performance.now() >= deadline) return { ok: false, error: timeout.failure };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
