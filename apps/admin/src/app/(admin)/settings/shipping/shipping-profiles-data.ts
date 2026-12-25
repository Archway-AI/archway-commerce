// What the shipping profiles and saved packages cards read, on the server. A failed read is a plain result, so the rest of Shipping and delivery still renders.
// The general profile is the page's own "Store default" row, so only custom profiles are listed here.
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SessionData } from "../../../../lib/session.ts";
import { toPackageView, type PackageView, type PackagesResponse } from "./saved-packages-model.ts";
import { toProfileView, type ProfileView, type ProfilesResponse } from "./shipping-profiles-model.ts";

type Loaded<T> = { ok: true; data: T } | { ok: false; status: number };

export async function loadShippingProfiles(session: SessionData): Promise<Loaded<ProfileView[]>> {
  const res = await engineOrgFetch<ProfilesResponse>(session, "/shipping-profiles");
  if (!res.ok || !Array.isArray(res.data?.shippingProfiles)) return { ok: false, status: res.ok ? 502 : res.status };
  return { ok: true, data: res.data.shippingProfiles.map(toProfileView).filter((p) => !p.isDefault) };
}

export async function loadSavedPackages(session: SessionData): Promise<Loaded<PackageView[]>> {
  const res = await engineOrgFetch<PackagesResponse>(session, "/packages");
  if (!res.ok || !Array.isArray(res.data?.packages)) return { ok: false, status: res.ok ? 502 : res.status };
  return { ok: true, data: res.data.packages.map(toPackageView) };
}
