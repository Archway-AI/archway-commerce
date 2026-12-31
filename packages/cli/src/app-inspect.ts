// `archway app inspect`: what installing an app from its source would do, from the engine's POST /apps/inspect-source. Nothing is installed.
export type Inspection = {
  source: { kind: string; spec: string; repo: string | null; ref: string | null };
  pinnedSha: string | null;
  manifest: { name: string; version: string };
  warnings: string[];
  plan: { installable: boolean; slug: string; version: string; piiAccess: boolean; outboundHosts: string[]; resources: string[]; blockers: string[] };
  artifactSummary: Record<string, number>;
};

export type InspectOptions = { apiUrl: string; orgId: string; token: string; source: string; fetch: typeof fetch };

export async function inspectSource(o: InspectOptions): Promise<Inspection> {
  const url = `${o.apiUrl}/admin/v1/orgs/${o.orgId}/apps/inspect-source`;
  let res: Response;
  try {
    res = await o.fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ source: o.source }),
    });
  } catch (e) {
    throw new Error(`${url} did not answer (${(e as Error).message})`);
  }
  const body = (await res.json().catch(() => null)) as (Inspection & { error?: string; message?: string }) | null;
  if (!res.ok) throw new Error(`the engine answered ${res.status}${body?.error ?? body?.message ? `: ${body.error ?? body.message}` : ""}`);
  if (!body || typeof body !== "object") throw new Error(`the engine answered ${res.status} with non-JSON body`);
  return body;
}

export function formatInspection(i: Inspection): string {
  const counts = Object.entries(i.artifactSummary).map(([k, n]) => `${k} ${n}`).join(", ");
  const list = (title: string, items: string[]) => (items.length ? [`${title}:`, ...items.map((x) => `  - ${x}`)] : []);
  return [
    `${i.manifest.name} ${i.plan.version} (${i.plan.slug})`,
    `Source: ${i.source.spec}${i.pinnedSha ? ` @ ${i.pinnedSha}` : ""}`,
    `Installable: ${i.plan.installable ? "yes" : "no"}`,
    `Personal data: ${i.plan.piiAccess ? "yes" : "no"}`,
    `Contents: ${counts}`,
    ...list("Outbound hosts", i.plan.outboundHosts),
    ...list("Resources", i.plan.resources),
    ...list("Blockers", i.plan.blockers),
    ...list("Warnings", i.warnings),
  ].join("\n");
}
