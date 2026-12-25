// Settings > Domains.
//
//   GET    domains                what the page shows: the shop's domain rows, the address apps know it by, and the DNS records to create. Calls no DNS.
//   POST   domains/diagnose       a live DNS and TLS probe of one of the shop's hosts (read only)
//   POST   domains                cm.domain.add     {host}: an owner connects a domain of their own, unverified, with a TXT challenge
//   POST   domains/:host/verify   cm.domain.verify  {}: the TXT challenge is looked up in DNS; a match verifies the domain, which then serves the shop
//   DELETE domains/:host          cm.domain.remove  {}: disconnects it (never the shop's permanent domain or its storefront's host)
//
// A hostname belongs to one shop across the deployment, so the platform's cm.shop.domain_set stays the way an operator binds one without a challenge.
// A self-serve domain is held to the same rules (reserved suffixes, punycode, a host another shop holds). It is not served, and gets no TLS
// certificate (src/shop/routes.ts registerTlsAsk reads `verified`), until its TXT record `_archway-verify.<host>` holds the token. The TXT record is
// always required: a CNAME to the engine alone would let anyone who controls a dangling name that CNAMEs to ours claim it.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { promises as dns } from "node:dns";
import tls from "node:tls";
import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import type { Hono, MiddlewareHandler } from "hono";
import { UserError, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { domainOwnerOrg } from "../db/preorg.ts";
import { outbox, shopDomains, shops } from "../db/schema.ts";
import { credentialOf, SHARED_TOKEN_ID } from "../governance/auth.ts";
import { personOnly } from "../governance/person-only.ts";
import { isOwnerPerson } from "../governance/port.ts";
import type { ExecCtx, Executors } from "../governance/run.ts";
import { enqueueConnectDomains } from "../payments/connect-domains.ts";
import { canonicalShopDomainSuffix, DEFAULT_SHOP_DOMAIN_SUFFIX, domainHost, domainInput, rejectReserved } from "./executors.ts";
import { loadShopSettings } from "./settings.ts";

const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try { return new URL(url).host.toLowerCase(); } catch { return null; }
};

export type DnsRecord = { type: "CNAME" | "ALIAS"; name: string; value: string | null };

/**
 * The record that points a hostname at the engine: a CNAME for a subdomain, an ALIAS (or CNAME flattening) for a bare domain, whose target is the host of
 * the shop's public URL (urls.publicUrl). `value` is null while that setting is empty: the page says so instead of inventing a target.
 */
// Public suffixes of two labels that are common enough to matter. Without the full public-suffix list, a name of three labels under one of these is still a bare domain.
const TWO_LABEL_SUFFIXES = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.in", "co.za", "com.br", "com.mx", "com.ar", "com.tr", "com.sg", "com.hk", "com.cn", "co.kr", "co.il"]);
export function dnsRecordFor(host: string, target: string | null): DnsRecord {
  const labels = host.split(".");
  const bare = labels.length <= 2 || (labels.length === 3 && TWO_LABEL_SUFFIXES.has(labels.slice(1).join(".")));
  return { type: bare ? "ALIAS" : "CNAME", name: host, value: target };
}

async function domainAddresses(db: Db, orgId: string) {
  const { urls } = await loadShopSettings(db, orgId);
  const [shop] = await db.select({ handle: shops.handle, myshopifyDomain: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, orgId));
  const apiHost = hostOf(urls.publicUrl);
  return {
    primary: hostOf(urls.storefrontUrl),
    // The permanent domain (db/0844) first; a shop made before it keeps what it showed.
    shopDomain: shop?.myshopifyDomain ?? urls.shopDomain?.toLowerCase() ?? apiHost ?? (shop?.handle ? `${shop.handle}.myshopify.com` : null),
    apiHost,
  };
}

export function readDomains(db: Db, orgId: string) {
  return withOrg(orgId, () => readDomainsOnce(db, orgId));
}

export const VERIFY_LABEL = "_archway-verify";
export type DnsChallenge = { type: "TXT"; name: string; value: string };
export const challengeFor = (host: string, token: string): DnsChallenge => ({ type: "TXT", name: `${VERIFY_LABEL}.${host}`, value: token });

async function readDomainsOnce(db: Db, orgId: string) {
  const { primary: primaryHost, shopDomain, apiHost } = await domainAddresses(db, orgId);
  const rows = await db.select({ host: shopDomains.host, verified: shopDomains.verified, token: shopDomains.verificationToken, checkedAt: shopDomains.dnsCheckedAt, verifiedAt: shopDomains.verifiedAt })
    .from(shopDomains).where(eq(shopDomains.orgId, orgId)).orderBy(asc(shopDomains.host));
  const hosts = new Map(rows.map((r) => [r.host, r]));
  // The storefront's own host is the primary domain even when the platform has not bound it as a domain row yet: it then shows as not connected.
  if (primaryHost && !hosts.has(primaryHost)) hosts.set(primaryHost, { host: primaryHost, verified: false, token: null, checkedAt: null, verifiedAt: null });
  const domains = [...hosts.values()].map((r) => ({
    host: r.host,
    primary: r.host === primaryHost,
    status: r.verified ? "connected" : "awaiting_verification",
    verified: r.verified,
    /** Only an unverified domain still needs its record. */
    records: r.verified ? [] : [dnsRecordFor(r.host, apiHost)],
    /** The TXT record an owner-connected domain must publish; null for a domain the platform bound. */
    challenge: !r.verified && r.token ? challengeFor(r.host, r.token) : null,
    /** An owner can disconnect what they connected and what the platform bound, but never the shop's permanent domain or its storefront's host. */
    removable: r.host !== shopDomain && r.host !== primaryHost && rows.some((row) => row.host === r.host),
    checkedAt: r.checkedAt?.toISOString() ?? null,
    verifiedAt: r.verifiedAt?.toISOString() ?? null,
  })).sort((a, b) => Number(b.primary) - Number(a.primary) || a.host.localeCompare(b.host));
  return {
    shopDomain,
    primary: primaryHost,
    apiHost,
    domains,
    /** Shown beside the records: how a domain becomes connected. */
    verification: "Create the records, then choose Verify connection. A domain is connected when its TXT record holds the verification token. A domain that is not verified does not serve this store.",
  };
}

export type DomainDiagnosis = {
  host: string;
  expectedRecord: DnsRecord;
  dns: {
    status: "propagated" | "mismatch" | "missing" | "error";
    cname: string[];
    a: string[];
    aaaa: string[];
    matchesTarget: boolean;
    message: string;
  };
  tls: {
    status: "valid" | "expiring_soon" | "expired" | "mismatch" | "unavailable";
    validFrom: string | null;
    validTo: string | null;
    issuer: string | null;
    subjectAltNames: string[];
    matchesHost: boolean;
    message: string;
  };
  checkedAt: string;
};

export type DomainProbeDeps = {
  resolveCname: (host: string) => Promise<string[]>;
  resolve4: (host: string) => Promise<string[]>;
  resolve6: (host: string) => Promise<string[]>;
  inspectTls: (host: string) => Promise<{
    validFrom: string | null;
    validTo: string | null;
    issuer: string | null;
    subjectAltNames: string[];
    authorized: boolean;
    authorizationError?: string | null;
  } | null>;
  now?: () => Date;
};

function normalizeHost(h: string): string {
  return h.trim().toLowerCase().replace(/\.$/, "");
}

function sanMatchesHost(san: string, host: string): boolean {
  const clean = normalizeHost(san.replace(/^DNS:/i, ""));
  const target = normalizeHost(host);
  if (clean === target) return true;
  if (clean.startsWith("*.")) {
    const suffix = clean.slice(1);
    const firstDot = target.indexOf(".");
    return firstDot > 0 && target.slice(firstDot) === suffix;
  }
  return false;
}

async function defaultInspectTls(host: string): Promise<{
  validFrom: string | null;
  validTo: string | null;
  issuer: string | null;
  subjectAltNames: string[];
  authorized: boolean;
  authorizationError?: string | null;
} | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: {
      validFrom: string | null;
      validTo: string | null;
      issuer: string | null;
      subjectAltNames: string[];
      authorized: boolean;
      authorizationError?: string | null;
    } | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const socket = tls.connect(
      { host, port: 443, servername: host, rejectUnauthorized: false, timeout: 3000 },
      () => {
        const cert = socket.getPeerCertificate();
        const issuerOrg = typeof cert?.issuer?.O === "string" ? cert.issuer.O : typeof cert?.issuer?.CN === "string" ? cert.issuer.CN : null;
        const sans = typeof cert?.subjectaltname === "string"
          ? cert.subjectaltname.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
        const validFrom = cert?.valid_from ? new Date(cert.valid_from).toISOString() : null;
        const validTo = cert?.valid_to ? new Date(cert.valid_to).toISOString() : null;
        const authErr = socket.authorizationError ? String(socket.authorizationError) : null;
        socket.end();
        finish({ validFrom, validTo, issuer: issuerOrg, subjectAltNames: sans, authorized: socket.authorized, authorizationError: authErr });
      },
    );
    socket.on("timeout", () => { socket.destroy(); finish(null); });
    socket.on("error", () => { socket.destroy(); finish(null); });
  });
}

const DEFAULT_PROBE_DEPS: DomainProbeDeps = {
  resolveCname: (host) => dns.resolveCname(host),
  resolve4: (host) => dns.resolve4(host),
  resolve6: (host) => dns.resolve6(host),
  inspectTls: defaultInspectTls,
};

export async function diagnoseDomain(
  host: string,
  target: string | null,
  deps: DomainProbeDeps = DEFAULT_PROBE_DEPS,
): Promise<DomainDiagnosis> {
  const now = deps.now ? deps.now() : new Date();
  const expectedRecord = dnsRecordFor(host, target);
  const safeLookup = async (fn: (h: string) => Promise<string[]>): Promise<string[]> => {
    try { return await fn(host); } catch { return []; }
  };
  const [cnameRaw, aRaw, aaaaRaw] = await Promise.all([
    safeLookup(deps.resolveCname),
    safeLookup(deps.resolve4),
    safeLookup(deps.resolve6),
  ]);
  const cname = cnameRaw.map(normalizeHost);
  const a = aRaw.map((ip) => ip.trim());
  const aaaa = aaaaRaw.map((ip) => ip.trim());
  const hasAnyDns = cname.length > 0 || a.length > 0 || aaaa.length > 0;
  const expectedTarget = target ? normalizeHost(target) : null;

  let targetIps = new Set<string>();
  if (expectedTarget && expectedRecord.type === "ALIAS" && (a.length > 0 || aaaa.length > 0)) {
    const [t4, t6] = await Promise.all([
      deps.resolve4(expectedTarget).catch(() => []),
      deps.resolve6(expectedTarget).catch(() => []),
    ]);
    targetIps = new Set([...t4, ...t6]);
  }

  let matchesTarget = false;
  if (expectedTarget) {
    if (cname.includes(expectedTarget)) matchesTarget = true;
    else if (expectedRecord.type === "ALIAS" && targetIps.size > 0 && [...a, ...aaaa].some((ip) => targetIps.has(ip))) {
      matchesTarget = true;
    }
  }

  const dnsStatus: DomainDiagnosis["dns"]["status"] = !hasAnyDns
    ? "missing"
    : !expectedTarget
      ? "propagated"
      : matchesTarget
        ? "propagated"
        : "mismatch";
  const dnsMessage =
    dnsStatus === "propagated"
      ? expectedTarget
        ? `DNS resolves cleanly to ${expectedTarget}.`
        : "DNS records are resolving."
      : dnsStatus === "missing"
        ? `No ${expectedRecord.type}, A, or AAAA records found yet for ${host}.`
        : `Found ${cname[0] ?? a[0] ?? aaaa[0] ?? "records"}, expected ${expectedTarget}.`;

  let tlsResult: DomainDiagnosis["tls"];
  if (!hasAnyDns) {
    tlsResult = {
      status: "unavailable",
      validFrom: null,
      validTo: null,
      issuer: null,
      subjectAltNames: [],
      matchesHost: false,
      message: "Waiting for DNS propagation before TLS certificate can be verified.",
    };
  } else {
    const cert = await deps.inspectTls(host).catch(() => null);
    if (!cert || !cert.validTo) {
      tlsResult = {
        status: "unavailable",
        validFrom: null,
        validTo: null,
        issuer: null,
        subjectAltNames: [],
        matchesHost: false,
        message: "Could not complete a TLS handshake on port 443.",
      };
    } else {
      const expiresMs = Date.parse(cert.validTo);
      const matchesHost = cert.subjectAltNames.some((san) => sanMatchesHost(san, host));
      const daysLeft = (expiresMs - now.getTime()) / 86_400_000;
      if (daysLeft <= 0) {
        tlsResult = {
          status: "expired",
          validFrom: cert.validFrom,
          validTo: cert.validTo,
          issuer: cert.issuer,
          subjectAltNames: cert.subjectAltNames,
          matchesHost,
          message: `TLS certificate expired on ${cert.validTo.slice(0, 10)}.`,
        };
      } else if (!matchesHost) {
        tlsResult = {
          status: "mismatch",
          validFrom: cert.validFrom,
          validTo: cert.validTo,
          issuer: cert.issuer,
          subjectAltNames: cert.subjectAltNames,
          matchesHost: false,
          message: `TLS certificate does not cover ${host}.`,
        };
      } else if (daysLeft <= 14) {
        tlsResult = {
          status: "expiring_soon",
          validFrom: cert.validFrom,
          validTo: cert.validTo,
          issuer: cert.issuer,
          subjectAltNames: cert.subjectAltNames,
          matchesHost: true,
          message: `TLS certificate expires in ${Math.ceil(daysLeft)} days.`,
        };
      } else {
        tlsResult = {
          status: "valid",
          validFrom: cert.validFrom,
          validTo: cert.validTo,
          issuer: cert.issuer,
          subjectAltNames: cert.subjectAltNames,
          matchesHost: true,
          message: `Valid TLS certificate issued by ${cert.issuer ?? "authority"} through ${cert.validTo.slice(0, 10)}.`,
        };
      }
    }
  }

  return {
    host,
    expectedRecord,
    dns: { status: dnsStatus, cname, a, aaaa, matchesTarget, message: dnsMessage },
    tls: tlsResult,
    checkedAt: now.toISOString(),
  };
}

// --- Self-serve domains -------------------------------------------------------------------------------------------------------------------------

export type DomainsOptions = {
  /** Where ARCHWAY_RESERVED_DOMAIN_SUFFIXES and ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX are read. Default: process.env. */
  env?: Record<string, string | undefined>;
  /** The DNS lookups cm.domain.verify makes. Default: the system resolver. Tests inject a fake. */
  resolver?: Partial<VerifyResolver>;
};
export type VerifyResolver = { resolveTxt: (host: string) => Promise<string[][]>; resolveCname: (host: string) => Promise<string[]> };
const context = new AsyncLocalStorage<DomainsOptions>();
const DEFAULT_RESOLVER: VerifyResolver = { resolveTxt: (host) => dns.resolveTxt(host), resolveCname: (host) => dns.resolveCname(host) };
const MAX_DOMAINS = 20;

const required = (ctx: ExecCtx) => {
  if (ctx.requester.id === SHARED_TOKEN_ID || !isOwnerPerson(ctx.requester) || ctx.requester.orgId !== ctx.orgId) {
    throw new WriteError(403, "Connecting a domain requires an owner's personal shop key");
  }
};

/** The host of the route, in the same form every rule here reads it: a DNS name of at least two labels, ASCII (punycode), lower case. */
const hostParam = (value: unknown, env: Record<string, string | undefined>) => domainInput({ host: value, verified: false }, env).host;

/** The host of a verify or a removal: any DNS name. Reserved names are refused when a domain is added, so one that is already held can always be let go. */
const existingHost = (value: unknown) => domainHost(value);

/** Serialises writers of one host, as cm.shop.domain_set does (src/shop/executors.ts lockHost): the same advisory key. */
const lockHost = (tx: Tx, host: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cm.shop.host:${host}`}, 0))`);

function instructions(host: string, token: string, apiHost: string | null) {
  return { challenge: challengeFor(host, token), records: [dnsRecordFor(host, apiHost)] };
}

export async function addDomain(ctx: ExecCtx, params: Record<string, unknown>) {
  required(ctx);
  const { db, orgId } = ctx;
  const env = context.getStore()?.env ?? process.env;
  const host = hostParam(params.host, env);
  // The deployment's own zone (and myshopify.com) is the operator's to mint names under: a shop never claims one.
  rejectReserved(host, [...new Set([DEFAULT_SHOP_DOMAIN_SUFFIX, canonicalShopDomainSuffix(env)])]);
  const { apiHost } = await withOrg(orgId, () => domainAddresses(db, orgId));
  return withTx(db, async (tx) => {
    const [shop] = await tx.select({ myshopifyDomain: shops.myshopifyDomain }).from(shops).where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt))).for("share");
    if (!shop) throw new WriteError(404, "Active shop not found");
    await lockHost(tx, host);
    const taken = () => new UserError(409, "Domain is bound to a different shop", { field: "host", code: "TAKEN" });
    // Another shop's permanent domain names that shop to its apps, and this shop's own is not a custom domain.
    if ((await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.myshopifyDomain, host)).limit(1)).length) throw taken();
    // cm__domains is a tenant table: another shop's row is hidden from this session, so the holder of a host is read through its lookup function.
    const holder = await domainOwnerOrg(tx, host);
    if (holder && holder !== orgId) throw taken();
    const [mine] = await tx.select({ verified: shopDomains.verified, token: shopDomains.verificationToken }).from(shopDomains).where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.host, host)));
    if (mine) {
      if (mine.verified) throw new UserError(409, "This domain is already connected", { field: "host", code: "TAKEN" });
      // Asking again for a pending domain gives the same challenge back instead of a second token that would invalidate the record already created.
      if (mine.token) return { status: 200 as const, body: { host, verified: false, ...instructions(host, mine.token, apiHost) } };
      throw new UserError(409, "This domain was bound by the platform: the operator verifies it", { field: "host", code: "TAKEN" });
    }
    const [{ n }] = await tx.select({ n: count() }).from(shopDomains).where(eq(shopDomains.orgId, orgId));
    if (n >= MAX_DOMAINS) throw new WriteError(409, `A shop can connect at most ${MAX_DOMAINS} domains`);
    const token = `archway-verify=${randomBytes(16).toString("hex")}`;
    await tx.insert(shopDomains).values({ orgId, host, verified: false, verificationToken: token });
    await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/domain_set", payload: { host, verified: false } });
    return { status: 201 as const, body: { host, verified: false, ...instructions(host, token, apiHost) } };
  }, { orgId });
}

/** The TXT records of `_archway-verify.<host>`, each joined from its character strings. A lookup that fails reads as no records. */
async function txtRecords(resolver: VerifyResolver, host: string): Promise<string[]> {
  try { return (await resolver.resolveTxt(`${VERIFY_LABEL}.${host}`)).map((chunks) => chunks.join("").trim()); } catch { return []; }
}

export async function verifyDomain(ctx: ExecCtx, params: Record<string, unknown>) {
  required(ctx);
  const { db, orgId } = ctx;
  const options = context.getStore() ?? {};
  const env = options.env ?? process.env;
  const resolver: VerifyResolver = { ...DEFAULT_RESOLVER, ...options.resolver };
  const host = existingHost(params.host);
  const row = await withTx(db, async (tx) => (await tx.select().from(shopDomains).where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.host, host))))[0], { orgId });
  if (!row) throw new WriteError(404, "Domain not found on this store");
  if (row.verified) return { status: 200 as const, body: { host, verified: true, verifiedAt: row.verifiedAt?.toISOString() ?? null } };
  if (!row.verificationToken) throw new WriteError(409, "This domain was bound by the platform: the operator verifies it");
  // DNS is read with no transaction open.
  const [{ apiHost }, texts, cnames] = await Promise.all([
    withOrg(orgId, () => domainAddresses(db, orgId)),
    txtRecords(resolver, host),
    resolver.resolveCname(host).then((names) => names.map((n) => n.trim().toLowerCase().replace(/\.$/, "")), () => [] as string[]),
  ]);
  const txtMatches = texts.includes(row.verificationToken);
  const pointed = apiHost !== null && cnames.includes(apiHost);
  return withTx(db, async (tx) => {
    await lockHost(tx, host);
    const stamp = txtMatches
      ? { verified: true, verifiedAt: sql`now()`, dnsCheckedAt: sql`now()` }
      : { dnsCheckedAt: sql`now()` };
    const [changed] = await tx.update(shopDomains).set(stamp)
      .where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.host, host), eq(shopDomains.verified, false), eq(shopDomains.verificationToken, row.verificationToken!)))
      .returning({ verified: shopDomains.verified, verifiedAt: shopDomains.verifiedAt });
    if (changed?.verified) {
      await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/domain_set", payload: { host, verified: true } });
      await enqueueConnectDomains(tx, orgId, host);
      return { status: 200 as const, body: { host, verified: true, verifiedAt: changed.verifiedAt?.toISOString() ?? null, pointedAtStore: pointed } };
    }
    if (txtMatches) return { status: 200 as const, body: { host, verified: true, pointedAtStore: pointed } };
    // The check ran and found nothing: the reason is the answer, not an error, so that `checked at` is kept.
    const record = challengeFor(host, row.verificationToken!);
    return { status: 200 as const, body: {
      host, verified: false, pointedAtStore: pointed, challenge: record,
      message: texts.length ? `The TXT record at ${record.name} does not hold the verification token.` : `No TXT record found at ${record.name} yet. DNS changes can take time to spread.`,
    } };
  }, { orgId });
}

export async function removeDomain(ctx: ExecCtx, params: Record<string, unknown>) {
  required(ctx);
  const { db, orgId } = ctx;
  const host = existingHost(params.host);
  const { primary } = await withOrg(orgId, () => domainAddresses(db, orgId));
  return withTx(db, async (tx) => {
    const [shop] = await tx.select({ myshopifyDomain: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, orgId));
    if (!shop) throw new WriteError(404, "Shop not found");
    if (host === shop.myshopifyDomain) throw new WriteError(409, "The shop's permanent domain cannot be removed");
    if (host === primary) throw new WriteError(409, "This is the storefront's address. Change the storefront URL in Settings first");
    await lockHost(tx, host);
    // Another shop's row is hidden from this session, so a host of another shop answers as not found, never as taken.
    const [deleted] = await tx.delete(shopDomains).where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.host, host))).returning({ host: shopDomains.host });
    if (!deleted) throw new WriteError(404, "Domain not found on this store");
    await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/domain_remove", payload: { host } });
    await enqueueConnectDomains(tx, orgId, host);
    return { status: 200 as const, body: { host, removed: true } };
  }, { orgId });
}

export const domainExecutors: Executors = {
  "cm.domain.add": personOnly("connect a domain", addDomain),
  "cm.domain.verify": personOnly("verify a domain", verifyDomain),
  "cm.domain.remove": personOnly("remove a domain", removeDomain),
};

export function registerDomainsRoutes(app: Hono, kit: AdminKit, options: DomainsOptions = {}): void {
  app.get(`${kit.org}/domains`, kit.read(async (db, orgId, c) => {
    if (c.req.query("view") === "summary") {
      const { primary, shopDomain } = await domainAddresses(db, orgId);
      return { primary, shopDomain };
    }
    return readDomains(db, orgId);
  }));

  app.post(`${kit.org}/domains/diagnose`, kit.read(async (db, orgId, c) => {
    const body = await kit.readBody(c);
    const rawHost = typeof body.host === "string" ? normalizeHost(body.host) : "";
    if (!rawHost) throw new WriteError(400, "host is required");
    const state = await readDomains(db, orgId);
    const known = state.domains.find((d) => normalizeHost(d.host) === rawHost);
    if (!known) throw new WriteError(404, "Domain not found on this store");
    return diagnoseDomain(known.host, state.apiHost);
  }));

  // Owner only, from a personal key, with an Idempotency-Key: refused before anything is stored.
  const owner: MiddlewareHandler = async (c, next) => {
    const { actor, sharedToken } = credentialOf(c);
    if (sharedToken || !isOwnerPerson(actor)) return c.json({ error: "An owner's personal shop key is required" }, 403);
    if (!c.req.header("Idempotency-Key")) return c.json({ error: "Idempotency-Key is required" }, 400);
    return context.run(options, next);
  };
  const env = () => options.env ?? process.env;
  app.post(`${kit.org}/domains`, owner, kit.write("cm.domain.add", async (_orgId, body) => {
    if (Object.keys(body).some((k) => k !== "host")) throw new WriteError(400, "Only host is accepted");
    return { host: hostParam(body.host, env()) };
  }));
  app.post(`${kit.org}/domains/:host/verify`, owner, kit.write("cm.domain.verify", async (_orgId, body, c) => {
    if (Object.keys(body).length) throw new WriteError(400, "No fields are accepted");
    return { host: existingHost(c.req.param("host")) };
  }));
  app.delete(`${kit.org}/domains/:host`, owner, kit.write("cm.domain.remove", async (_orgId, _body, c) => ({ host: existingHost(c.req.param("host")) })));
}
