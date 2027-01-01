// Transactional inspect, SHA-pinned install, and capability-diff upgrade for `archway.app.v1`
// GitHub-repo & HTTPS source apps in Archway Commerce.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { UserError, WriteError } from "../admin/input.ts";
import type { CheckoutBlock } from "../checkout/blocks.ts";
import type { Db, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import {
  apps,
  customPixels,
  metafieldDefinitions,
  outbox,
  shopFunctions,
  shops,
  webhookSubscriptions,
  type FunctionTarget,
} from "../db/schema.ts";
import { createSubscription, deleteSubscription, type EventsConfig } from "../events/webhooks.ts";
import { gid } from "../format.ts";
import { assertCustomizationCapacity, deploymentScope, FUNCTION_PUBLIC_COLUMNS, functionEvent, lockFunctionActivation, ordinaryFunction, setFunctionEnabled } from "../functions/store.ts";
import { CART_TRANSFORM_TARGET, DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET, VALIDATION_TARGET } from "../functions/targets.ts";
import { PIXEL_LIMIT } from "../pixels/custom.ts";
import { readCheckoutBlocks, saveCheckoutBlocks } from "../shop/checkout-blocks.ts";
import { cancelShopRedact, syncCompliance, type ComplianceUrls } from "./compliance.ts";
import {
  artifactDigestsHash,
  diffUpgrade,
  extractStoredManifest,
  planCommerceInstall,
  RESOLVED_DIGESTS_KEY,
  stableJson,
  upgradeDiffHash,
  type ArchwayAppManifest,
  type ResolvedArtifactDigests,
  type UpgradeDiff,
} from "./manifest.ts";
import { expand, satisfies, topicAlso, topicNeeds } from "./scopes.ts";
import { newClientId } from "./secrets.ts";
import { resolveAppSource, SourceFetchError, type ResolveAppSourceOptions, type ResolvedAppSource } from "./source-resolver.ts";
import { appGid, appView, findApp, installApp, liveInstallation, lockApp, MAX_APPS, type AppRow, type Installer } from "./store.ts";

const queue = (tx: Tx, orgId: string, topic: string, payload: unknown, audienceInstallationId?: string | null) =>
  tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload, ...(audienceInstallationId ? { audienceInstallationId } : {}) });

function complianceUrlsFromManifest(manifest: ArchwayAppManifest): ComplianceUrls {
  const c = manifest.extends.commerce?.oauth?.complianceUrls;
  const out: ComplianceUrls = {};
  if (c?.customersDataRequest) out["customers/data_request"] = c.customersDataRequest;
  if (c?.customersRedact) out["customers/redact"] = c.customersRedact;
  if (c?.shopRedact) out["shop/redact"] = c.shopRedact;
  return out;
}

/** Canonical `$app:` metafield namespace for a source app: `app--<legacyId>--<slug>` (<= 64 chars, pure `[A-Za-z0-9_-]`). */
export function appMetafieldNamespace(legacyId: bigint, slug: string): string {
  const prefix = `app--${legacyId.toString()}--`;
  const suffix = slug.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, Math.max(1, 64 - prefix.length));
  return `${prefix}${suffix}`;
}

function tagBlockWithAppId(block: CheckoutBlock, appId: string): CheckoutBlock {
  if ("source" in block) return { ...block, appId };
  return { ...block, appId };
}

async function reconcileAppWebhooks(
  tx: Tx,
  orgId: string,
  installationId: string,
  grantedScopes: string[],
  manifest: ArchwayAppManifest,
  config: EventsConfig,
): Promise<void> {
  const commerce = manifest.extends.commerce;
  const desired = new Map<string, string>();
  const appUrl = commerce?.oauth?.appUrl;
  if (appUrl && commerce?.webhooks?.length) {
    const origin = new URL(appUrl).origin;
    for (const wh of commerce.webhooks) {
      desired.set(wh.topic, new URL(wh.path, origin).href);
    }
  }

  const existing = await tx
    .select({
      id: webhookSubscriptions.id,
      legacyId: webhookSubscriptions.legacyId,
      topic: webhookSubscriptions.topic,
      callbackUrl: webhookSubscriptions.callbackUrl,
    })
    .from(webhookSubscriptions)
    .where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.installationId, installationId)));

  const complianceTopics = new Set(["customers/data_request", "customers/redact", "shop/redact"]);
  const existingNonCompliance = existing.filter((s) => !complianceTopics.has(s.topic));
  const effective = expand(grantedScopes);

  // Delete webhooks removed or whose callback URL changed.
  const keptTopics = new Set<string>();
  for (const sub of existingNonCompliance) {
    const wantedUrl = desired.get(sub.topic);
    if (wantedUrl && wantedUrl === sub.callbackUrl) {
      keptTopics.add(sub.topic);
    } else {
      await deleteSubscription(tx, orgId, sub.id);
    }
  }

  // Create missing declared webhooks.
  for (const [topic, callbackUrl] of desired) {
    if (keptTopics.has(topic)) continue;
    const need = topicNeeds(topic);
    const also = topicAlso(topic).filter((h) => !effective.has(h));
    if (need === null || !satisfies(effective, need) || also.length > 0) {
      throw new UserError(
        422,
        `Manifest webhook "${topic}" requires scope ${[...(need ?? []), ...also].join(", ")} in extends.commerce.oauth.scopes`,
        { field: "webhooks", code: "SCOPE_REQUIRED" },
      );
    }
    await createSubscription(
      tx,
      orgId,
      config,
      {
        topic,
        callbackUrl,
        includeFields: [],
        metafieldNamespaces: [],
        filter: null,
        name: null,
        preserveOnFailure: false,
        payloadFormat: "shopify",
      },
      effective.has("read_customers"),
      installationId,
    );
  }
}

async function reconcileAppFunctions(
  tx: Tx,
  orgId: string,
  appId: string,
  installationId: string,
  resolved: ResolvedAppSource,
  opts: { enableFunctions?: boolean; previousManifestHandles?: ReadonlySet<string> },
): Promise<void> {
  const desired = resolved.artifacts.functions;
  const desiredHandles = new Set(desired.map((f) => f.handle));
  const installationColumnsFor = (target: FunctionTarget) => ({
    deliveryInstallationId: target === DELIVERY_OPTIONS_TRANSFORM_TARGET ? installationId : null,
    paymentInstallationId: target === PAYMENT_METHODS_TRANSFORM_TARGET ? installationId : null,
    validationInstallationId: target === VALIDATION_TARGET ? installationId : null,
  });
  const audienceOf = (row: { deliveryInstallationId: string | null; paymentInstallationId: string | null; validationInstallationId: string | null }) =>
    row.deliveryInstallationId ?? row.paymentInstallationId ?? row.validationInstallationId;
  const isOrdinaryRow = (row: { target: FunctionTarget; deliveryInstallationId: string | null; paymentInstallationId: string | null; validationInstallationId: string | null }) =>
    row.target !== CART_TRANSFORM_TARGET && !row.deliveryInstallationId && !row.paymentInstallationId && !row.validationInstallationId;

  // Lock in the same order as /functions/enable when an upgrade can add active rules.
  if (opts.enableFunctions || desired.some(fn => fn.target === PAYMENT_CUSTOMIZATION_TARGET || fn.target === DELIVERY_CUSTOMIZATION_TARGET)) {
    await lockFunctionActivation(tx, orgId);
  }
  const allOwned = await tx
    .select({
      id: shopFunctions.id,
      handle: shopFunctions.handle,
      enabled: shopFunctions.enabled,
      version: shopFunctions.version,
      title: shopFunctions.title,
      apiType: shopFunctions.apiType,
      apiVersion: shopFunctions.apiVersion,
      target: shopFunctions.target,
      wasmSha256: shopFunctions.wasmSha256,
      wasmSizeBytes: shopFunctions.wasmSizeBytes,
      discountClasses: shopFunctions.discountClasses,
      deliveryInstallationId: shopFunctions.deliveryInstallationId,
      paymentInstallationId: shopFunctions.paymentInstallationId,
      validationInstallationId: shopFunctions.validationInstallationId,
    })
    .from(shopFunctions)
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, appId)))
    .for("no key update");

  // Preserve explicit POST /functions deployments not declared in the previous source manifest.
  const existingOwned = allOwned.filter((row) => isOrdinaryRow(row) || Boolean(opts.previousManifestHandles?.has(row.handle)));
  const ownedByHandle = new Map(existingOwned.map((r) => [r.handle, r]));
  const now = new Date();

  // Remove app-owned functions dropped from the manifest.
  for (const old of existingOwned) {
    if (!desiredHandles.has(old.handle)) {
      await tx.delete(shopFunctions).where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, old.id)));
      const { deliveryInstallationId: _d, paymentInstallationId: _p, validationInstallationId: _v, ...payload } = old;
      await queue(tx, orgId, "functions/update", {
        ...payload,
        enabled: false,
        startsAt: null,
        endsAt: null,
        updatedAt: now.toISOString(),
      }, audienceOf(old));
    }
  }

  // A pair of enabled handles can trade payment and delivery slots at both limits.
  // Check the net change per target under the shop lock, then apply every inherited
  // activation before any optional enable that does its own quota check.
  const inherited = desired.filter(fn => ownedByHandle.get(fn.handle)?.enabled && !deploymentScope(fn.target));
  for (const target of [PAYMENT_CUSTOMIZATION_TARGET, DELIVERY_CUSTOMIZATION_TARGET] as const) {
    const before = inherited.filter(fn => ownedByHandle.get(fn.handle)?.target === target).length;
    const after = inherited.filter(fn => fn.target === target).length;
    if (after > before) await assertCustomizationCapacity(tx, orgId, target, after - before);
  }

  const ordered = [...inherited, ...desired.filter(fn => !(ownedByHandle.get(fn.handle)?.enabled && !deploymentScope(fn.target)))];
  for (const fn of ordered) {
    const isAppBound = Boolean(deploymentScope(fn.target));
    const nextInst = installationColumnsFor(fn.target);
    const audience = audienceOf(nextInst);
    const owned = ownedByHandle.get(fn.handle);
    if (owned) {
      const installationChanged =
        owned.deliveryInstallationId !== nextInst.deliveryInstallationId ||
        owned.paymentInstallationId !== nextInst.paymentInstallationId ||
        owned.validationInstallationId !== nextInst.validationInstallationId;
      if (!installationChanged) {
        const [updated] = await tx
          .update(shopFunctions)
          .set({
            title: fn.title,
            description: fn.description ?? null,
            ui: fn.ui,
            apiType: fn.apiType,
            apiVersion: fn.apiVersion,
            target: fn.target,
            exportName: fn.exportName,
            inputQuery: fn.inputQuery,
            wasmBytes: fn.wasmBytes,
            wasmSha256: fn.wasmSha256,
            wasmSizeBytes: fn.wasmSizeBytes,
            discountClasses: fn.discountClasses,
            combinesWithProduct: fn.combinesWith.productDiscounts,
            combinesWithOrder: fn.combinesWith.orderDiscounts,
            combinesWithShipping: fn.combinesWith.shippingDiscounts,
            configuration: fn.configuration,
            ...(isAppBound ? { enabled: false } : {}),
            updatedAt: now,
            version: owned.version + 1,
          })
          .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, owned.id)))
          .returning(FUNCTION_PUBLIC_COLUMNS);
        await queue(tx, orgId, "functions/update", functionEvent(updated), audience);
        if (opts.enableFunctions && !isAppBound && !updated.enabled) {
          await setFunctionEnabled(tx, orgId, updated.id, updated.version, true);
        }
        continue;
      }
      await tx.delete(shopFunctions).where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, owned.id)));
    } else {
      // Ordinary handles are shop-wide; app-bound handles are scoped to the deploying app.
      const [collision] = await tx
        .select({ id: shopFunctions.id })
        .from(shopFunctions)
        .where(and(
          eq(shopFunctions.orgId, orgId),
          eq(shopFunctions.handle, fn.handle),
          isAppBound ? eq(shopFunctions.appId, appId) : or(ordinaryFunction(), eq(shopFunctions.appId, appId)),
        ));
      if (collision) {
        throw new WriteError(409, `Function handle "${fn.handle}" is already used by another function in this shop`, [
          { field: ["functions"], message: `Function handle "${fn.handle}" is already taken`, code: "TAKEN" },
        ]);
      }
    }

    const [inserted] = await tx
      .insert(shopFunctions)
      .values({
        orgId,
        id: randomUUIDv7(),
        appId,
        ...nextInst,
        handle: fn.handle,
        title: fn.title,
        description: fn.description ?? null,
        ui: fn.ui,
        apiType: fn.apiType,
        apiVersion: fn.apiVersion,
        target: fn.target,
        exportName: fn.exportName,
        inputQuery: fn.inputQuery,
        wasmBytes: fn.wasmBytes,
        wasmSha256: fn.wasmSha256,
        wasmSizeBytes: fn.wasmSizeBytes,
        discountClasses: fn.discountClasses,
        combinesWithProduct: fn.combinesWith.productDiscounts,
        combinesWithOrder: fn.combinesWith.orderDiscounts,
        combinesWithShipping: fn.combinesWith.shippingDiscounts,
        configuration: fn.configuration,
        startsAt: fn.startsAt ?? null,
        endsAt: fn.endsAt ?? null,
        enabled: false,
        version: owned ? owned.version + 1 : 1,
      })
      .returning(FUNCTION_PUBLIC_COLUMNS);
    await queue(tx, orgId, "functions/update", functionEvent(inserted), audience);
    if (opts.enableFunctions && !isAppBound) {
      await setFunctionEnabled(tx, orgId, inserted.id, inserted.version, true);
    }
  }
}

async function reconcileAppCheckoutBlocks(
  tx: Tx,
  orgId: string,
  appId: string,
  resolved: ResolvedAppSource,
): Promise<void> {
  const current = await readCheckoutBlocks(tx, orgId);
  const otherBlocks = current.blocks.filter((b) => !("appId" in b && b.appId === appId));
  const otherIds = new Set(otherBlocks.map((b) => b.id));
  const nextAppBlocks = resolved.artifacts.checkoutBlocks.map((b) => {
    if (otherIds.has(b.id)) {
      throw new WriteError(409, `Checkout block ID "${b.id}" is already used by another block in this shop`, [
        { field: ["checkoutBlocks"], message: `Checkout block ID "${b.id}" is already taken`, code: "TAKEN" },
      ]);
    }
    return tagBlockWithAppId(b, appId);
  });
  const combined = [...otherBlocks, ...nextAppBlocks];
  if (combined.length > 10) {
    throw new WriteError(409, "Installing these checkout blocks exceeds the shop limit of 10 checkout blocks", [
      { field: ["checkoutBlocks"], message: "A shop may have at most 10 checkout blocks", code: "LIMIT" },
    ]);
  }
  if (combined.length !== current.blocks.length || nextAppBlocks.length > 0 || otherBlocks.length !== current.blocks.length) {
    await saveCheckoutBlocks(tx, orgId, combined);
  }
}

async function reconcileAppPixels(
  tx: Tx,
  orgId: string,
  appId: string,
  resolved: ResolvedAppSource,
  opts: { connectPixels?: boolean },
): Promise<void> {
  const desired = resolved.artifacts.pixels;
  const allShopPixels = await tx.select().from(customPixels).where(eq(customPixels.orgId, orgId));
  const owned = allShopPixels.filter((p) => p.appId === appId);
  const others = allShopPixels.filter((p) => p.appId !== appId);

  if (others.length + desired.length > PIXEL_LIMIT) {
    throw new WriteError(409, `Installing these pixels exceeds the shop limit of ${PIXEL_LIMIT} custom pixels`, [
      { field: ["pixels"], message: `A shop may have at most ${PIXEL_LIMIT} pixels`, code: "LIMIT" },
    ]);
  }

  const otherNames = new Set(others.map((p) => p.name.toLowerCase()));
  const ownedByLowerName = new Map(owned.map((p) => [p.name.toLowerCase(), p]));
  const desiredLowerNames = new Set(desired.map((p) => p.spec.name.toLowerCase()));
  let changed = false;

  for (const old of owned) {
    if (!desiredLowerNames.has(old.name.toLowerCase())) {
      await tx.delete(customPixels).where(and(eq(customPixels.orgId, orgId), eq(customPixels.id, old.id)));
      changed = true;
    }
  }

  const now = new Date();
  for (const px of desired) {
    const key = px.spec.name.toLowerCase();
    if (otherNames.has(key)) {
      throw new WriteError(409, `Custom pixel name "${px.spec.name}" is already used in this shop`, [
        { field: ["pixels"], message: `Custom pixel "${px.spec.name}" already exists`, code: "TAKEN" },
      ]);
    }
    const existing = ownedByLowerName.get(key);
    if (existing) {
      await tx
        .update(customPixels)
        .set({
          name: px.spec.name,
          code: px.spec.code,
          privacy: px.spec.privacy,
          allowedDomains: px.spec.allowedDomains,
          cookieNames: px.spec.cookieNames,
          ...(opts.connectPixels ? { status: "connected" } : {}),
          version: existing.version + 1,
          updatedAt: now,
        })
        .where(and(eq(customPixels.orgId, orgId), eq(customPixels.id, existing.id)));
      changed = true;
    } else {
      await tx.insert(customPixels).values({
        orgId,
        id: randomUUIDv7(),
        appId,
        name: px.spec.name,
        kind: "custom",
        status: opts.connectPixels ? "connected" : "disconnected",
        code: px.spec.code,
        gtm: null,
        privacy: px.spec.privacy,
        allowedDomains: px.spec.allowedDomains,
        cookieNames: px.spec.cookieNames,
        version: 1,
      });
      changed = true;
    }
  }

  if (changed) {
    await queue(tx, orgId, "shop/update", { changed: ["customPixels"] });
  }
}

async function reconcileAppMetafields(
  tx: Tx,
  orgId: string,
  appRow: Pick<AppRow, "id" | "legacyId" | "handle">,
  resolved: ResolvedAppSource,
): Promise<void> {
  const namespace = appMetafieldNamespace(appRow.legacyId, appRow.handle);
  const desired = resolved.artifacts.metafields;
  const existingOwned = await tx
    .select()
    .from(metafieldDefinitions)
    .where(and(eq(metafieldDefinitions.orgId, orgId), eq(metafieldDefinitions.appId, appRow.id)));

  const pairKey = (ownerType: string, key: string) => `${ownerType}:${key}`;
  const desiredKeys = new Set(desired.map((m) => pairKey(m.ownerType, m.key)));
  const ownedByPair = new Map(existingOwned.map((r) => [pairKey(r.ownerType, r.key), r]));

  for (const old of existingOwned) {
    if (!desiredKeys.has(pairKey(old.ownerType, old.key))) {
      await tx
        .delete(metafieldDefinitions)
        .where(and(eq(metafieldDefinitions.orgId, orgId), eq(metafieldDefinitions.id, old.id)));
    }
  }

  const now = new Date();
  for (const mf of desired) {
    const existing = ownedByPair.get(pairKey(mf.ownerType, mf.key));
    if (existing) {
      await tx
        .update(metafieldDefinitions)
        .set({
          name: mf.name,
          description: mf.description ?? null,
          type: mf.type,
          storefrontAccess: mf.storefrontAccess ?? false,
          version: existing.version + 1,
          updatedAt: now,
        })
        .where(and(eq(metafieldDefinitions.orgId, orgId), eq(metafieldDefinitions.id, existing.id)));
    } else {
      const [legacyId] = await allocateLegacyIds(tx, orgId);
      await tx.insert(metafieldDefinitions).values({
        orgId,
        id: randomUUIDv7(),
        legacyId,
        appId: appRow.id,
        ownerType: mf.ownerType,
        namespace,
        key: mf.key,
        name: mf.name,
        description: mf.description ?? null,
        type: mf.type,
        validations: [],
        storefrontAccess: mf.storefrontAccess ?? false,
        version: 1,
      });
    }
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Computes deterministic SHA-256 content digests for fetched function input queries and checkout block JSONs. */
export function resolvedDigestsOf(resolved: ResolvedAppSource): ResolvedArtifactDigests {
  const functionInputQueries: Record<string, string> = {};
  for (const fn of resolved.artifacts.functions) {
    functionInputQueries[fn.handle] = sha256Hex(fn.inputQuery);
  }
  const checkoutBlocks: Record<string, string> = {};
  const blockPaths = resolved.manifest.extends.commerce?.checkoutBlocks ?? [];
  for (let i = 0; i < blockPaths.length; i += 1) {
    const path = blockPaths[i]!;
    const block = resolved.artifacts.checkoutBlocks[i];
    if (block !== undefined) {
      checkoutBlocks[path] = sha256Hex(stableJson(block));
    }
  }
  return { functionInputQueries, checkoutBlocks };
}

function packStoredManifest(resolved: ResolvedAppSource): Record<string, unknown> {
  const { [RESOLVED_DIGESTS_KEY]: _ignored, ...cleanManifest } = resolved.manifest as unknown as Record<string, unknown>;
  return {
    ...cleanManifest,
    [RESOLVED_DIGESTS_KEY]: resolvedDigestsOf(resolved),
  };
}

export async function inspectAppSource(
  db: Db,
  orgId: string,
  sourceInput: string,
  opts: ResolveAppSourceOptions & { appId?: string } = {},
) {
  const resolved = await resolveAppSource(sourceInput, opts);
  const candidateDigests = resolvedDigestsOf(resolved);
  const artifactSha256 = artifactDigestsHash(candidateDigests);
  const plan = planCommerceInstall(resolved.manifest, resolved.pinnedSha);

  let existing: AppRow | undefined;
  if (opts.appId) {
    existing = await findApp(db, orgId, opts.appId);
    if (!existing) throw new UserError(404, "App not found", { field: "appId", code: "NOT_FOUND" });
  } else {
    const [byHandle] = await withOrg(orgId, () =>
      db.select().from(apps).where(and(eq(apps.orgId, orgId), eq(apps.handle, resolved.manifest.slug))),
    );
    existing = byHandle;
  }

  let upgradeDiff: UpgradeDiff | null = null;
  let diffHash: string | null = null;
  if (existing && existing.sourceManifest) {
    const stored = extractStoredManifest(existing.sourceManifest);
    upgradeDiff = diffUpgrade(
      { manifest: stored.manifest, pinnedSha: existing.sourcePinnedSha, digests: stored.digests },
      { manifest: resolved.manifest, pinnedSha: resolved.pinnedSha, digests: candidateDigests },
    );
    diffHash = upgradeDiffHash(upgradeDiff);
  }

  return {
    source: {
      kind: resolved.sourceKind,
      spec: resolved.sourceSpec,
      repo: resolved.sourceRepo,
      ref: resolved.sourceRef,
    },
    pinnedSha: resolved.pinnedSha,
    manifestSha256: resolved.manifestSha256,
    artifactSha256,
    manifest: resolved.manifest,
    warnings: resolved.warnings,
    plan,
    existingApp: existing ? await appView(db, existing) : null,
    upgradeDiff,
    diffHash,
    artifactSummary: {
      functions: resolved.artifacts.functions.length,
      checkoutBlocks: resolved.artifacts.checkoutBlocks.length,
      pixels: resolved.artifacts.pixels.length,
      metafields: resolved.artifacts.metafields.length,
      webhooks: resolved.manifest.extends.commerce?.webhooks?.length ?? 0,
      scopes: resolved.manifest.extends.commerce?.oauth?.scopes.length ?? 0,
    },
  };
}

export function assertSourcePin(
  resolved: ResolvedAppSource,
  expectedSha?: string,
  expectedManifestSha256?: string,
  expectedArtifactSha256?: string,
): void {
  if (expectedSha !== undefined && resolved.pinnedSha?.toLowerCase() !== expectedSha.toLowerCase()) {
    throw new WriteError(409, "Repository commit changed since inspection. Inspect again before installing.", [
      { field: ["expectedSha"], message: `Expected SHA ${expectedSha}, resolved ${resolved.pinnedSha ?? "none"}`, code: "SOURCE_CHANGED" },
    ]);
  }
  if (expectedManifestSha256 !== undefined && resolved.manifestSha256 !== expectedManifestSha256.toLowerCase()) {
    throw new WriteError(409, "Manifest bytes changed since inspection. Inspect again before installing.", [
      { field: ["expectedManifestSha256"], message: "Manifest SHA-256 mismatch", code: "SOURCE_CHANGED" },
    ]);
  }
  if (expectedArtifactSha256 !== undefined) {
    const actualArtifactSha = artifactDigestsHash(resolvedDigestsOf(resolved));
    if (actualArtifactSha !== expectedArtifactSha256.toLowerCase()) {
      throw new WriteError(409, "Referenced app artifacts changed since inspection. Inspect again before installing.", [
        { field: ["expectedArtifactSha256"], message: "Artifact SHA-256 mismatch", code: "SOURCE_CHANGED" },
      ]);
    }
  }
}

export async function installAppFromSource(
  tx: Tx,
  orgId: string,
  resolved: ResolvedAppSource,
  installer: Installer,
  createdBy: string,
  config: EventsConfig,
  opts: { enableFunctions?: boolean; connectPixels?: boolean } = {},
) {
  const commerce = resolved.manifest.extends.commerce;
  if (!commerce) {
    throw new WriteError(422, `App "${resolved.manifest.slug}" does not declare a Commerce extension`, [
      { field: ["source"], message: "Manifest has no extends.commerce section", code: "MANIFEST_NO_COMMERCE_EXTENSION" },
    ]);
  }

  const [shop] = await tx.select({ id: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("update");
  if (!shop) throw new UserError(404, "Shop not found", { code: "NOT_FOUND" });

  const existing = await tx.select({ handle: apps.handle }).from(apps).where(eq(apps.orgId, orgId));
  if (existing.length >= MAX_APPS) {
    throw new UserError(409, `A shop may have at most ${MAX_APPS} apps`, { code: "LIMIT" });
  }
  if (existing.some((e) => e.handle === resolved.manifest.slug)) {
    throw new WriteError(409, `An app with slug "${resolved.manifest.slug}" already exists in this shop`, [
      { field: ["source"], message: `App "${resolved.manifest.slug}" is already installed or registered`, code: "SLUG_TAKEN" },
    ]);
  }

  const oauth = commerce.oauth;
  const kind: "custom" | "oauth" = oauth ? "oauth" : "custom";
  const complianceUrls = complianceUrlsFromManifest(resolved.manifest);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const now = new Date();

  const [appRow] = await tx
    .insert(apps)
    .values({
      orgId,
      id: randomUUIDv7(),
      legacyId,
      kind,
      title: resolved.manifest.name,
      handle: resolved.manifest.slug,
      clientId: newClientId(),
      requestedScopes: oauth?.scopes ?? [],
      redirectUrls: oauth?.redirectUrls ?? [],
      appUrl: oauth?.appUrl ?? resolved.manifest.homepage ?? null,
      developerName: resolved.manifest.developer.name,
      complianceUrls,
      createdBy,
      sourceKind: resolved.sourceKind,
      sourceSpec: resolved.sourceSpec,
      sourceRepo: resolved.sourceRepo,
      sourceRef: resolved.sourceRef,
      sourcePinnedSha: resolved.pinnedSha,
      sourceManifestSha256: resolved.manifestSha256,
      sourceVersion: resolved.manifest.version,
      sourceManifest: packStoredManifest(resolved),
      sourceSyncedAt: now,
    })
    .returning();

  await queue(tx, orgId, "app/create", {
    id: appGid(appRow),
    title: appRow.title,
    handle: appRow.handle,
    kind: appRow.kind,
    client_id: appRow.clientId,
  });

  const installed = await installApp(tx, orgId, appRow.id, oauth?.scopes ?? [], installer, {
    merge: false,
    token: true,
  });
  await cancelShopRedact(tx, orgId, appRow.id);
  await syncCompliance(tx, orgId, installed.installation.id, complianceUrls);

  await reconcileAppWebhooks(tx, orgId, installed.installation.id, installed.installation.grantedScopes, resolved.manifest, config);
  await reconcileAppFunctions(tx, orgId, appRow.id, installed.installation.id, resolved, { enableFunctions: opts.enableFunctions });
  await reconcileAppCheckoutBlocks(tx, orgId, appRow.id, resolved);
  await reconcileAppPixels(tx, orgId, appRow.id, resolved, { connectPixels: opts.connectPixels });
  await reconcileAppMetafields(tx, orgId, appRow, resolved);

  return {
    app: appRow,
    installation: installed.installation,
    accessToken: installed.token?.token,
  };
}

export async function upgradeAppFromSource(
  tx: Tx,
  orgId: string,
  appRef: string,
  resolved: ResolvedAppSource,
  installer: Installer,
  config: EventsConfig,
  opts: { acknowledgeDiffHash?: string; enableFunctions?: boolean; connectPixels?: boolean } = {},
) {
  const commerce = resolved.manifest.extends.commerce;
  if (!commerce) {
    throw new WriteError(422, `App "${resolved.manifest.slug}" does not declare a Commerce extension`, [
      { field: ["source"], message: "Manifest has no extends.commerce section", code: "MANIFEST_NO_COMMERCE_EXTENSION" },
    ]);
  }

  const current = await lockApp(tx, orgId, appRef);
  if (!current.sourceKind || !current.sourceManifest) {
    throw new UserError(409, "Only apps installed from a GitHub repository or manifest URL can be upgraded from source", {
      code: "NOT_SOURCE_APP",
    });
  }
  if (resolved.manifest.slug !== current.handle) {
    throw new WriteError(422, `Manifest slug "${resolved.manifest.slug}" does not match installed app "${current.handle}"`, [
      { field: ["source"], message: "Manifest slug mismatch", code: "SLUG_MISMATCH" },
    ]);
  }

  const stored = extractStoredManifest(current.sourceManifest);
  const diff = diffUpgrade(
    { manifest: stored.manifest, pinnedSha: current.sourcePinnedSha, digests: stored.digests },
    { manifest: resolved.manifest, pinnedSha: resolved.pinnedSha, digests: resolvedDigestsOf(resolved) },
  );
  const expectedDiffHash = upgradeDiffHash(diff);
  if (diff.requiresReconsent && opts.acknowledgeDiffHash !== expectedDiffHash) {
    throw new WriteError(
      409,
      "This upgrade adds or changes permissions, outbound hosts, or code hashes and requires explicit re-consent.",
      [{ field: ["acknowledgeDiffHash"], message: `Expected acknowledgeDiffHash=${expectedDiffHash}`, code: "RECONSENT_REQUIRED" }],
    );
  }

  const oauth = commerce.oauth;
  const kind: "custom" | "oauth" = oauth ? "oauth" : current.kind;
  const complianceUrls = complianceUrlsFromManifest(resolved.manifest);
  const now = new Date();

  const [updated] = await tx
    .update(apps)
    .set({
      kind,
      title: resolved.manifest.name,
      requestedScopes: oauth?.scopes ?? [],
      redirectUrls: oauth?.redirectUrls ?? [],
      appUrl: oauth?.appUrl ?? resolved.manifest.homepage ?? null,
      developerName: resolved.manifest.developer.name,
      complianceUrls,
      sourceKind: resolved.sourceKind,
      sourceSpec: resolved.sourceSpec,
      sourceRepo: resolved.sourceRepo,
      sourceRef: resolved.sourceRef,
      sourcePinnedSha: resolved.pinnedSha,
      sourceManifestSha256: resolved.manifestSha256,
      sourceVersion: resolved.manifest.version,
      sourceManifest: packStoredManifest(resolved),
      sourceSyncedAt: now,
      version: sql`${apps.version} + 1`,
      updatedAt: now,
    })
    .where(and(eq(apps.orgId, orgId), eq(apps.id, current.id)))
    .returning();

  await queue(tx, orgId, "app/update", {
    id: appGid(updated),
    title: updated.title,
    handle: updated.handle,
    kind: updated.kind,
    client_id: updated.clientId,
  });

  const live = await liveInstallation(tx, orgId, updated.id);
  const installed = await installApp(tx, orgId, updated.id, oauth?.scopes ?? [], installer, {
    merge: false,
    token: !live,
  });
  await syncCompliance(tx, orgId, installed.installation.id, complianceUrls);

  const previousManifestHandles = new Set((stored.manifest.extends.commerce?.functions ?? []).map((f) => f.handle));
  await reconcileAppWebhooks(tx, orgId, installed.installation.id, installed.installation.grantedScopes, resolved.manifest, config);
  await reconcileAppFunctions(tx, orgId, updated.id, installed.installation.id, resolved, { enableFunctions: opts.enableFunctions, previousManifestHandles });
  await reconcileAppCheckoutBlocks(tx, orgId, updated.id, resolved);
  await reconcileAppPixels(tx, orgId, updated.id, resolved, { connectPixels: opts.connectPixels });
  await reconcileAppMetafields(tx, orgId, updated, resolved);

  return {
    app: updated,
    installation: installed.installation,
    upgradeDiff: diff,
    diffHash: expectedDiffHash,
    accessToken: installed.token?.token,
  };
}

type SourcePinCacheEntry = { resolved: ResolvedAppSource; expiresAt: number };
const SOURCE_CACHE_TTL_MS = 30_000;
const sourceCacheStorage = new AsyncLocalStorage<Map<string, SourcePinCacheEntry>>();

function sourcePinCacheKey(
  source: string,
  expectedSha?: string,
  expectedManifestSha256?: string,
  expectedArtifactSha256?: string,
): string {
  return JSON.stringify([
    source,
    expectedSha?.toLowerCase() ?? null,
    expectedManifestSha256?.toLowerCase() ?? null,
    expectedArtifactSha256?.toLowerCase() ?? null,
  ]);
}

/** Scopes a short-lived resolved source cache to a single immediate HTTP request so delayed approvals always re-fetch. */
export async function withRequestSourceCache<T>(fn: () => Promise<T>): Promise<T> {
  const store = new Map<string, SourcePinCacheEntry>();
  return sourceCacheStorage.run(store, async () => {
    try {
      return await fn();
    } finally {
      store.clear();
    }
  });
}

export function cacheResolvedSource(
  source: string,
  pins: { expectedSha?: string; expectedManifestSha256: string; expectedArtifactSha256: string },
  resolved: ResolvedAppSource,
): void {
  const store = sourceCacheStorage.getStore();
  if (!store) return;
  store.set(
    sourcePinCacheKey(source, pins.expectedSha, pins.expectedManifestSha256, pins.expectedArtifactSha256),
    { resolved, expiresAt: Date.now() + SOURCE_CACHE_TTL_MS },
  );
}

export function takeCachedResolvedSource(
  source: string,
  expectedSha?: string,
  expectedManifestSha256?: string,
  expectedArtifactSha256?: string,
): ResolvedAppSource | undefined {
  const store = sourceCacheStorage.getStore();
  if (!store) return undefined;
  const key = sourcePinCacheKey(source, expectedSha, expectedManifestSha256, expectedArtifactSha256);
  const entry = store.get(key);
  if (!entry) return undefined;
  store.delete(key);
  if (Date.now() > entry.expiresAt) return undefined;
  return entry.resolved;
}

export function sourceFetchErrorToUserError(error: unknown): never {
  if (error instanceof SourceFetchError) {
    throw new UserError(error.status === 502 ? 422 : error.status, error.message, { field: "source", code: error.code });
  }
  throw error;
}
