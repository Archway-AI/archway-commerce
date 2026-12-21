// Pure logic for the custom fulfillment services card: what the engine answers with (src/fulfillment/services.ts serviceView), the checks the form makes
// before anything is sent (the webhook rule, src/events/webhooks.ts checkCallbackUrl), the requests each operation becomes, and how an answer reads.
// No React, fetch or next/* here, so a test can run all of it.
import type { SaveOutcome } from "../../../../components/settings-kit.tsx";

/** One service as the engine answers with it. Server-only: its callbackUrl may carry a token, so it never reaches a client component. */
export type FulfillmentServiceRecord = {
  id: string;
  name: string;
  handle: string;
  callbackUrl: string | null;
  trackingSupport: boolean;
  fulfillmentOrdersOptIn: boolean;
  locationId: string;
  appId: string | null;
  active: boolean;
  version: number;
};
export type FulfillmentServicesResponse = { fulfillmentServices: FulfillmentServiceRecord[] };

/**
 * What the card is given. Client component props are embedded in the page source, so this is an allowlist: the callback is reduced to its origin
 * and whether one is set, and no other engine field passes.
 */
export type FulfillmentServiceView = {
  id: string;
  name: string;
  handle: string;
  maskedCallbackUrl: string | null;
  hasCallback: boolean;
  trackingSupport: boolean;
  fulfillmentOrdersOptIn: boolean;
  locationId: string;
  managedByApp: boolean;
  active: boolean;
  version: number;
};

/** The one place an engine record becomes card props. Builds a fresh object field by field, so unknown engine fields are dropped. */
export function toServiceView(r: FulfillmentServiceRecord): FulfillmentServiceView {
  const hasCallback = typeof r.callbackUrl === "string" && r.callbackUrl !== "";
  return {
    id: String(r.id), name: String(r.name), handle: String(r.handle),
    maskedCallbackUrl: hasCallback ? maskedCallback(r.callbackUrl as string) : null, hasCallback,
    trackingSupport: r.trackingSupport === true, fulfillmentOrdersOptIn: r.fulfillmentOrdersOptIn === true,
    locationId: String(r.locationId), managedByApp: r.appId != null, active: r.active === true, version: Number(r.version),
  };
}

export const NAME_MAX = 255;
export const CALLBACK_MAX = 2048;

/** callbackUrl is a new address to set; when editing, blank keeps the current one unless removeCallback is ticked. */
export type ServiceForm = { name: string; callbackUrl: string; removeCallback: boolean; trackingSupport: boolean; fulfillmentOrdersOptIn: boolean };
export const EMPTY_SERVICE_FORM: ServiceForm = { name: "", callbackUrl: "", removeCallback: false, trackingSupport: true, fulfillmentOrdersOptIn: true };

/** The edit form starts with an empty callback field: the page never holds the current address, only its masked origin. */
export const serviceFormFor = (s: FulfillmentServiceView): ServiceForm => ({
  name: s.name, callbackUrl: "", removeCallback: false, trackingSupport: s.trackingSupport, fulfillmentOrdersOptIn: s.fulfillmentOrdersOptIn,
});

/** The engine's callback rule, as far as a browser can check it: an https address with no user name or password. Blank is allowed (no callback). */
export function callbackUrlProblem(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.length > CALLBACK_MAX) return `Use at most ${CALLBACK_MAX} characters.`;
  const url = URL.parse(text);
  if (!url || url.protocol !== "https:") return "Enter an address that starts with https://";
  if (url.username || url.password) return "Remove the user name and password from the address. Send credentials another way.";
  return null;
}

export function validateServiceForm(form: ServiceForm): Partial<Record<keyof ServiceForm, string>> {
  const errors: Partial<Record<keyof ServiceForm, string>> = {};
  const name = form.name.trim();
  if (!name) errors.name = "Enter a name.";
  else if (name.length > NAME_MAX) errors.name = `Use at most ${NAME_MAX} characters.`;
  else if (!/[\p{L}\p{N}]/u.test(name)) errors.name = "Use at least one letter or digit.";
  const callback = callbackUrlProblem(form.callbackUrl);
  if (callback) errors.callbackUrl = callback;
  return errors;
}

/** POST /fulfillment-services's body. A blank callback is left out. */
export function createBody(form: ServiceForm): Record<string, unknown> {
  const callbackUrl = form.callbackUrl.trim();
  return { name: form.name.trim(), ...(callbackUrl ? { callbackUrl } : {}), trackingSupport: form.trackingSupport, fulfillmentOrdersOptIn: form.fulfillmentOrdersOptIn };
}

export type ServiceUpdateTarget = Pick<FulfillmentServiceView, "id" | "name" | "hasCallback" | "trackingSupport" | "fulfillmentOrdersOptIn" | "version">;

/**
 * PATCH /fulfillment-services/:id's body: the changed fields and the version the page read, or null when nothing changed. callbackUrl is sent only
 * when the reader types a replacement (or asks to remove a set one), so saving a rename never touches the current address.
 */
export function updateBody(service: ServiceUpdateTarget, form: ServiceForm): Record<string, unknown> | null {
  const body: Record<string, unknown> = {};
  const name = form.name.trim();
  if (name !== service.name) body.name = name;
  const callbackUrl = form.callbackUrl.trim();
  if (callbackUrl) body.callbackUrl = callbackUrl;
  else if (form.removeCallback && service.hasCallback) body.callbackUrl = null;
  if (form.trackingSupport !== service.trackingSupport) body.trackingSupport = form.trackingSupport;
  if (form.fulfillmentOrdersOptIn !== service.fulfillmentOrdersOptIn) body.fulfillmentOrdersOptIn = form.fulfillmentOrdersOptIn;
  if (!Object.keys(body).length) return null;
  return { ...body, expectedVersion: service.version };
}

/** A callback address shown in a list: its origin, with the path and query (which may carry a token) folded away. */
export function maskedCallback(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return "Set";
  return parsed.pathname === "/" && !parsed.search ? parsed.origin : `${parsed.origin}/…`;
}

// ---- operations and the requests they become -------------------------------------------------------------------------------

export type ServiceOp =
  | { kind: "create"; form: ServiceForm; idempotencyKey: string }
  | { kind: "update"; service: ServiceUpdateTarget; form: ServiceForm }
  | { kind: "delete"; id: string };

export type ServiceRequest = { method: "POST" | "PATCH" | "DELETE"; path: string; body?: unknown; idempotencyKey?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The one place an operation becomes an engine request. Checks the form again: a server action can be called with anything. */
export function serviceRequest(op: ServiceOp): ServiceRequest | { problem: string } {
  if (op.kind === "delete") return UUID.test(op.id) ? { method: "DELETE", path: `/fulfillment-services/${op.id}` } : { problem: "Unknown fulfillment service." };
  const errors = validateServiceForm(op.form);
  const first = Object.values(errors)[0];
  if (first) return { problem: first };
  if (op.kind === "create") return { method: "POST", path: "/fulfillment-services", body: createBody(op.form), idempotencyKey: op.idempotencyKey };
  if (!UUID.test(op.service.id)) return { problem: "Unknown fulfillment service." };
  const body = updateBody(op.service, op.form);
  if (!body) return { problem: "Nothing changed." };
  return { method: "PATCH", path: `/fulfillment-services/${op.service.id}`, body };
}

/** What the engine's answer means for the card (lib/engine.ts EngineResult, reduced to what this needs). */
export type EngineAnswer =
  | { ok: true; pendingApproval: { requestId: string } | null }
  | { ok: false; status: number; error: string; userErrors?: { field: string[] | null; message: string }[] | undefined };

export function serviceOutcome(res: EngineAnswer): SaveOutcome {
  if (res.ok) return res.pendingApproval ? { kind: "approval", requestId: res.pendingApproval.requestId } : { kind: "saved" };
  if (res.status === 409 && /version/i.test(res.error)) return { kind: "conflict" };
  const fields: Record<string, string> = {};
  for (const e of res.userErrors ?? []) {
    const key = e.field?.[e.field.length - 1];
    if (key) fields[key] ??= e.message;
  }
  return { kind: "error", message: plainServiceError(res.status, res.userErrors?.[0]?.message ?? res.error), fields };
}

export function plainServiceError(status: number, message: string): string {
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 403) return "Your role cannot change fulfillment services, or the app that registered this one manages it. Ask a store owner.";
  if (status === 404) return "This fulfillment service no longer exists. Reload the page.";
  if (status === 409) return message || "A fulfillment service with this name already exists.";
  if (status >= 500) return "The store did not confirm the change, and it may have been saved. Reload the page to check before you try again.";
  return message || `That change was not saved (${status}).`;
}
