"use client";

import { Disclosure } from "@archwayai/ui/ui";
import { useState } from "react";
import { CopyButton } from "../../../../components/shown-once.tsx";
import { ShieldCheck, ShieldAlert, Globe } from "lucide-react";
import { callAdminApi } from "../../../../components/admin-api.ts";
import { Pill, SectionCard } from "../../../../components/settings-screen.tsx";
import { Button } from "../../../../components/ui/button.tsx";

export type DomainDiagnosis = {
  host: string;
  expectedRecord: { type: "CNAME" | "ALIAS"; name: string; value: string | null };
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

type DomainRow = {
  host: string;
  primary: boolean;
  verified: boolean;
  checkedAt?: string | null;
  challenge?: { name: string } | null;
  records: { type: "CNAME" | "ALIAS"; name: string; value: string | null }[];
};

const dnsTone = (status: DomainDiagnosis["dns"]["status"]) =>
  status === "propagated" ? "success" : status === "mismatch" ? "warning" : "neutral";

const tlsTone = (status: DomainDiagnosis["tls"]["status"]) =>
  status === "valid" ? "success" : status === "expiring_soon" ? "warning" : "neutral";

export function DomainDiagnostics({ domains }: { domains: readonly DomainRow[] }) {
  const [results, setResults] = useState<Record<string, DomainDiagnosis>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busyHost, setBusyHost] = useState<string | null>(null);


  if (domains.length === 0) return null;

  async function diagnoseOne(host: string) {
    setBusyHost(host);
    setErrors((prev) => {
      const next = { ...prev };
      delete next[host];
      return next;
    });
    try {
      const res = await callAdminApi<DomainDiagnosis>("/domains/diagnose", {
        method: "POST",
        body: { host },
      });
      if (!res.ok || res.data?.host !== host) {
        setErrors((prev) => ({ ...prev, [host]: res.error ?? "Diagnostic check failed." }));
      } else {
        setResults((prev) => ({ ...prev, [host]: res.data! }));
      }
    } finally {
      setBusyHost((cur) => (cur === host ? null : cur));
    }
  }

  async function diagnoseAll() {
    for (const d of domains) {
      await diagnoseOne(d.host);
    }
  }

  const domain = domains.length === 1 ? domains[0] : undefined;
  const diag = domain && results[domain.host];
  const diagnostics = (
    <SectionCard
      title={domain ? "DNS and TLS" : "Checks"}
      description="Run a live check of DNS propagation and HTTPS certificate status for your store domains."
      actions={domains.length > 1 &&
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busyHost !== null}
          onClick={() => void diagnoseAll()}
          data-testid="diagnose-all-domains"
        >
          {busyHost ? "Checking..." : "Check all domains"}
        </Button>
      }
    >
      <div className="divide-y divide-line">
        {domains.map((d) => {
          const diag = results[d.host];
          const err = errors[d.host];
          const checking = busyHost === d.host;
          return (
            <div key={d.host} className="space-y-2.5 py-3 first:pt-0 last:pb-0">
              {!domain && <dl className="grid grid-cols-2 gap-2 text-sm">
                <dt>Ownership record</dt><dd>{d.verified ? "Verified" : "Not verified"}</dd>
                <dt>Address record</dt><dd>{diag?.dns.message ?? "Not known"}</dd>
                <dt>Certificate</dt><dd>{diag?.tls.message ?? "Not known"}</dd>
              </dl>}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Globe className="size-4 text-muted" aria-hidden />
                  <span className="font-medium text-fg">{d.host}</span>
                  {d.primary && <Pill tone="info">Primary</Pill>}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busyHost !== null}
                  onClick={() => void diagnoseOne(d.host)}
                  data-testid={`diagnose-domain-${d.host}`}
                >
                  {checking ? "Checking..." : "Check DNS & TLS"}
                </Button>
              </div>

              {err && <p role="alert" className="text-xs text-danger">{err}</p>}

              {diag && (
                <div className="grid gap-3 rounded-[var(--radius-md)] border border-line bg-bg p-3 text-xs sm:grid-cols-2" data-testid={`diagnosis-result-${d.host}`}>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-fg">DNS propagation</span>
                      <Pill tone={dnsTone(diag.dns.status)}>
                        {diag.dns.status === "propagated"
                          ? "Propagated"
                          : diag.dns.status === "mismatch"
                            ? "Mismatch"
                            : "Not found"}
                      </Pill>
                    </div>
                    <p className="text-muted">{diag.dns.message}</p>
                    {diag.expectedRecord.value && (
                      <div className="flex items-center justify-between gap-2 rounded border border-line bg-surface px-2 py-1 font-mono text-[11px]">
                        <span className="truncate">
                          {diag.expectedRecord.type} &rarr; {diag.expectedRecord.value}
                        </span>
                        <CopyButton value={diag.expectedRecord.value} label={`Copy expected DNS target for ${d.host}`} iconOnly />
                      </div>
                    )}
                    {(diag.dns.cname.length > 0 || diag.dns.a.length > 0 || diag.dns.aaaa.length > 0) && (
                      <p className="font-mono text-[11px] text-muted">
                        Observed:{" "}
                        {[
                          ...diag.dns.cname.map((c) => `CNAME ${c}`),
                          ...diag.dns.a.map((ip) => `A ${ip}`),
                          ...diag.dns.aaaa.map((ip) => `AAAA ${ip}`),
                        ].join(", ")}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1 font-semibold text-fg">
                        {diag.tls.status === "valid" ? (
                          <ShieldCheck className="size-3.5 text-fg" aria-hidden />
                        ) : (
                          <ShieldAlert className="size-3.5 text-muted" aria-hidden />
                        )}
                        TLS certificate
                      </span>
                      <Pill tone={tlsTone(diag.tls.status)}>
                        {diag.tls.status === "valid"
                          ? "Valid"
                          : diag.tls.status === "expiring_soon"
                            ? "Expiring soon"
                            : diag.tls.status === "expired"
                              ? "Expired"
                              : diag.tls.status === "mismatch"
                                ? "Host mismatch"
                                : "Pending"}
                      </Pill>
                    </div>
                    <p className="text-muted">{diag.tls.message}</p>
                    {diag.tls.issuer && (
                      <p className="text-[11px] text-muted">
                        Issuer: <span className="text-fg">{diag.tls.issuer}</span>
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </SectionCard>
  );

  if (!domain) return diagnostics;
  const awaitingProof = domain.challenge && domain.checkedAt;
  const certificatePending = !domain.verified && (!diag || diag.tls.status === "unavailable");
  return (
    <>
      <SectionCard title="Checks">
        <dl className="grid grid-cols-[auto_1fr] items-start gap-x-3 gap-y-3 text-[13px] text-muted [&>dd]:text-right">
          <dt>Ownership record</dt>
          <dd><Pill tone={domain.verified ? "success" : "warning"}>{domain.verified ? "Verified" : awaitingProof ? "Not found yet" : "Not verified"}</Pill></dd>
          <dt>Address record</dt>
          <dd><Pill tone={diag?.dns.status === "missing" ? "warning" : diag ? dnsTone(diag.dns.status) : "neutral"}>{diag?.dns.status === "missing" ? "Not found yet" : diag?.dns.message ?? "Not known"}</Pill></dd>
          <dt>Certificate</dt>
          <dd><Pill tone={diag ? tlsTone(diag.tls.status) : "neutral"}>{certificatePending ? "Starts after the records are found" : diag?.tls.message ?? "Not known"}</Pill></dd>
        </dl>
      </SectionCard>
      <Disclosure summary="For developers">{diagnostics}</Disclosure>
    </>
  );
}
