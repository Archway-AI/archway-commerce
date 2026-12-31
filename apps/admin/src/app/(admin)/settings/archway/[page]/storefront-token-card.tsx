"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { GovernedFeedback, callAdminApi } from "../../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { Pill, Row, SectionCard } from "../../../../../components/settings-screen.tsx";
import { CopyButton, ShownOnce } from "../../../../../components/shown-once.tsx";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { useGovernedAction } from "../../../../../components/use-governed-action.ts";
import type { StorefrontTokenRotateResponse, StorefrontTokenStatusResponse } from "../../../../../lib/engine-types.ts";

export function StorefrontTokenCard({
  initial,
  isOwner,
  fallbackEndpointUrl,
}: {
  initial: StorefrontTokenStatusResponse | null;
  isOwner: boolean;
  fallbackEndpointUrl?: string | null | undefined;
}) {
  const router = useRouter();
  const [status, setStatus] = useState<StorefrontTokenStatusResponse | null>(initial);
  const [seenInitial, setSeenInitial] = useState(initial);
  if (initial !== seenInitial) {
    setSeenInitial(initial);
    setStatus(initial);
  }
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const { busy, feedback, setFeedback, run, startOver } = useGovernedAction([
    { keyPrefix: "ui-storefront-token-rotate", subject: "rotating the Storefront access token" },
  ]);

  const endpointUrl = status?.endpointUrl?.trim() || fallbackEndpointUrl?.trim() || null;

  async function confirmRotate() {
    setConfirmOpen(false);
    const wasConfigured = Boolean(status?.configured);
    const result = await run({
      keyPrefix: "ui-storefront-token-rotate",
      fingerprint: wasConfigured ? "rotate" : "generate",
      subject: "rotating the Storefront access token",
      noun: "Storefront access token",
      call: (idempotencyKey) =>
        callAdminApi<StorefrontTokenRotateResponse>("/storefront-token/rotate", {
          method: "POST",
          body: {},
          idempotencyKey,
        }),
      ok: null,
    });
    if (result?.outcome.kind === "done") {
      const data = result.answer?.data as StorefrontTokenRotateResponse | undefined;
      if (data?.token) {
        setRevealedToken(data.token);
        setFeedback({
          kind: "ok",
          message: wasConfigured
            ? "Storefront access token rotated. Copy the new token now."
            : "Storefront access token generated. Copy the token now.",
        });
      } else {
        setFeedback({
          kind: "ok",
          message: "Storefront access token was already rotated. Rotate again if you need a new one-time token.",
        });
      }
      setStatus((prev) => ({
        configured: true,
        endpointUrl: data?.endpointUrl?.trim() || prev?.endpointUrl || endpointUrl,
        apiVersion: data?.apiVersion?.trim() || prev?.apiVersion || "",
      }));
      router.refresh();
    }
  }

  return (
    <SectionCard
      title="Storefront API access token"
      description="Public token sent in the X-Shopify-Storefront-Access-Token header by headless storefronts and product feeds."
    >
      {!isOwner ? (
        <div className="space-y-3">
          {endpointUrl && (
            <dl>
              <Row label="Storefront GraphQL">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="break-all font-mono text-xs text-fg">{endpointUrl}</code>
                  <CopyButton value={endpointUrl} label="Copy URL" />
                </div>
              </Row>
            </dl>
          )}
          <p data-testid="storefront-token-owner-note" className="text-xs text-muted">
            Only a store owner can view or rotate the Storefront access token.
          </p>
        </div>
      ) : status === null ? (
        <p className="text-sm text-muted">
          Storefront access token status could not be loaded. Reload the page, or try again in a moment.
        </p>
      ) : (
        <div className="space-y-4">
          <GovernedFeedback feedback={feedback} onStartOver={startOver} />

          <dl>
            <Row label="Storefront GraphQL">
              {endpointUrl ? (
                <div className="flex flex-wrap items-center gap-2">
                  <code className="break-all font-mono text-xs text-fg">{endpointUrl}</code>
                  <CopyButton value={endpointUrl} label="Copy URL" />
                </div>
              ) : (
                <span className="text-muted">
                  Set the engine public URL in{" "}
                  <Link href="/settings/archway/hosting" className="underline underline-offset-4">
                    Hosting and URLs
                  </Link>
                </span>
              )}
            </Row>
            <Row label="Header">
              <code className="font-mono text-xs text-fg">X-Shopify-Storefront-Access-Token</code>
            </Row>
            {status.apiVersion && (
              <Row label="API version">
                <span className="font-mono text-xs text-fg">{status.apiVersion}</span>
              </Row>
            )}
            <Row label="Token status">
              <Pill tone={status.configured ? "success" : "neutral"}>
                {status.configured ? "Configured" : "Not configured"}
              </Pill>
            </Row>
          </dl>

          {revealedToken && (
            <ShownOnce
              label="Storefront access token"
              value={revealedToken}
              warning="Copy this token now. It is shown once, and rotating replaces the previous Storefront token immediately."
              codeTestId="storefront-token-value"
              copyLabel="Copy token"
            />
          )}

          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <button
              type="button"
              disabled={busy}
              data-archway-action="cm.shop.rotate_storefront_token"
              onClick={() => setConfirmOpen(true)}
              className={status.configured ? BUTTON_SECONDARY : BUTTON_PRIMARY}
            >
              {busy
                ? status.configured
                  ? "Rotating…"
                  : "Generating…"
                : status.configured
                  ? "Rotate token"
                  : "Generate token"}
            </button>
            <p className="text-xs text-muted">
              {status.configured
                ? "Rotating replaces the previous Storefront token immediately."
                : "Generate a token so storefronts and channel feeds can authenticate."}
            </p>
          </div>

          <ConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title={status.configured ? "Rotate Storefront access token?" : "Generate Storefront access token?"}
            description={
              status.configured
                ? "Rotating replaces the previous Storefront token immediately. Headless storefronts and product feeds using the old token will fail until updated. The new token is shown once."
                : "Generate a public Storefront access token for headless storefronts and product feeds. The new token is shown once."
            }
            confirmLabel={status.configured ? "Rotate token" : "Generate token"}
            danger={status.configured}
            busy={busy}
            onConfirm={() => void confirmRotate()}
          />
        </div>
      )}
    </SectionCard>
  );
}
