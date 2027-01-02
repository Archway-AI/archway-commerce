// Rules that turn a new store's products, payments and signed-in access into the Home setup guide.
// Kept free of React so other surfaces can share the same checklist rules later.
import { isResourceScope, isScope, type ResourceScope } from "../../../../src/governance/staff-roles.ts";
import { canWrite } from "./staff-roles.ts";
import type { Role } from "./session.ts";
import type { PaymentsView } from "./settings-types.ts";

export type SetupStepId = "product" | "payments";
export type SetupStepStatus = "done" | "pending" | "unknown";

export type NeededSetupStep = {
  readonly id: SetupStepId;
  readonly title: string;
  readonly href: string;
  readonly action: string;
  readonly ctaLabel: string;
  readonly status: SetupStepStatus;
  readonly done: boolean;
  /** Short plain text explaining what is left, or null when done or unknown. */
  readonly detail: string | null;
  /** True for the single known-open step the merchant should do next. */
  readonly current: boolean;
};

export type OptionalSetupLink = {
  readonly id: "shipping" | "taxes" | "discount" | "page" | "people" | "storefront-token" | "api-keys";
  readonly label: string;
  readonly href: string;
  readonly action: string;
};

export type SetupPaymentsSnapshot = Pick<PaymentsView, "provider" | "connect" | "paypalConnect">;

export type SetupGuideInput = {
  readonly role: Role;
  readonly scopes?: readonly string[] | undefined;
  /** Count from GET /products?first=1&status=active, or null when the read failed or was skipped. */
  readonly activeProductsCount: number | null;
  /** Answer from GET /payments, or null when the read failed or was skipped. */
  readonly payments: SetupPaymentsSnapshot | null;
};

export type SetupGuideDisplayMode = "expanded" | "collapsed" | "hidden";

export type SetupGuideModel = {
  readonly visible: boolean;
  readonly needed: readonly NeededSetupStep[];
  readonly optional: readonly OptionalSetupLink[];
  readonly doneCount: number;
  readonly anyUnknown: boolean;
  readonly needsMet: boolean;
  readonly readyMessage: string | null;
};

const LIVE_OFF_TEXT = "Live payments are turned off where this store is hosted, so the live key is not used yet.";
const TEST_MODE_TEXT = "Test mode takes no real money.";
const ENGINE_LIVE_OFF_PROBLEM = "Live payments are off for this deployment.";

export function isScopedStaff(role: Role, scopes?: readonly string[]): boolean {
  return role === "staff" && (scopes ?? []).some((scope) => isScope(scope) && isResourceScope(scope));
}


/** Which of the two live setup reads Home needs for this principal. */
export function setupGuideReads(role: Role, scopes?: readonly string[]): { products: boolean; payments: boolean } {
  return {
    products: canWrite(role, scopes, "write_products", false),
    payments: canWrite(role, scopes, "write_settings", true),
  };
}

/**
 * Plain text for what is left on payments, using the same words as the Payments page.
 * Returns null when real payments work or nothing is connected yet with no saved issue.
 */
export function paymentsLeftText(payments: SetupPaymentsSnapshot): string | null {
  const { provider, connect, paypalConnect } = payments;
  if (provider.usable) return provider.mode === "test" ? TEST_MODE_TEXT : null;

  const isStripe = provider.id === undefined ? provider.name === "Stripe" : provider.id === "stripe";
  const isPayPal = provider.id === "paypal" || provider.name === "Direct PayPal";
  const parts: string[] = [];

  if (provider.connected) {
    const liveOff = provider.mode === "live" && !provider.livePaymentsAllowed;
    if (liveOff) parts.push(LIVE_OFF_TEXT);
    const connectBanner = isStripe ? connect?.banner : isPayPal ? paypalConnect?.banner : null;
    if (connectBanner) parts.push(connectBanner);
    for (const problem of provider.problems ?? []) {
      const trimmed = problem.trim();
      if (!trimmed) continue;
      if (liveOff && trimmed === ENGINE_LIVE_OFF_PROBLEM) continue;
      if (trimmed === connectBanner) continue;
      parts.push(trimmed);
    }
    return parts.length > 0 ? parts.join(" ") : "Not accepting payments.";
  }

  if (isStripe && connect?.disconnected && connect.banner) return connect.banner;
  if (isPayPal && paypalConnect?.disconnected && paypalConnect.banner) return paypalConnect.banner;
  const problems = (provider.problems ?? []).map((p) => p.trim()).filter(Boolean);
  if (problems.length > 0) return problems.join(" ");
  return null;
}

const OPTIONAL_SPECS: readonly (OptionalSetupLink & { scope?: ResourceScope; settingsPage?: boolean; ownerOnly?: boolean })[] = [
  { id: "shipping", label: "Set up shipping rates", href: "/settings/shipping", action: "settings.shipping.open", scope: "write_settings", settingsPage: true },
  { id: "taxes", label: "Set up taxes", href: "/settings/taxes", action: "settings.taxes.open", scope: "write_settings", settingsPage: true },
  { id: "discount", label: "Create a discount", href: "/discounts/new", action: "cm.discount.create", scope: "write_discounts" },
  { id: "page", label: "Add a page", href: "/content/pages", action: "cm.page.create", scope: "write_content" },
  { id: "people", label: "Invite people", href: "/users", action: "cm.key.mint", ownerOnly: true },
  { id: "storefront-token", label: "Get a Storefront API token", href: "/settings/archway/api-access", action: "cm.shop.rotate_storefront_token", ownerOnly: true },
  { id: "api-keys", label: "Create an API or MCP key", href: "/keys", action: "cm.key.mint", ownerOnly: true },
];

/** Whether this principal's role and scopes can see any required or optional setup steps. */
export function hasSetupGuideSteps(role: Role, scopes?: readonly string[]): boolean {
  const reads = setupGuideReads(role, scopes);
  if (reads.products || reads.payments) return true;
  return OPTIONAL_SPECS.some((item) => (item.ownerOnly ? role === "owner" : canWrite(role, scopes, item.scope!, Boolean(item.settingsPage))));
}

/**
 * Decides how Home presents the setup guide:
 * - "hidden" when the principal has no setup steps or order history failed to load
 * - "expanded" for Day-0 stores (0 orders and not shadow) or when an operator explicitly inspects setup
 * - "collapsed" (compact quiet pill) once the store has orders (live or imported) or is a shadow store
 */
export function resolveSetupGuideMode(input: {
  readonly hasVisibleSteps: boolean;
  readonly ordersLoaded: boolean;
  readonly totalOrdersCount: number;
  readonly isShadowStore?: boolean | undefined;
  readonly forceInspect?: boolean | undefined;
}): SetupGuideDisplayMode {
  if (!input.hasVisibleSteps || !input.ordersLoaded) return "hidden";
  if (input.forceInspect) return "expanded";
  if (input.isShadowStore || input.totalOrdersCount > 0) return "collapsed";
  return "expanded";
}

export function buildSetupGuide(input: SetupGuideInput): SetupGuideModel {
  const { role, scopes, activeProductsCount, payments } = input;
  const reads = setupGuideReads(role, scopes);

  const rawNeeded: Omit<NeededSetupStep, "current">[] = [];

  if (reads.products) {
    const status: SetupStepStatus = activeProductsCount === null ? "unknown" : activeProductsCount > 0 ? "done" : "pending";
    rawNeeded.push({
      id: "product",
      title: "Add a product",
      href: "/products/new",
      action: "cm.product.create",
      ctaLabel: "Add a product",
      status,
      done: status === "done",
      detail: status !== "unknown" ? "Publish an active product so shoppers have something to buy." : null,
    });
  }

  if (reads.payments) {
    const status: SetupStepStatus = payments === null ? "unknown" : payments.provider.usable && payments.provider.mode !== "test" ? "done" : "pending";
    const blockedDetail = payments !== null && status === "pending" ? paymentsLeftText(payments) : null;
    rawNeeded.push({
      id: "payments",
      title: "Take payments",
      href: "/settings/payments",
      action: "settings.payments.open",
      ctaLabel: payments?.provider.connected || blockedDetail !== null ? "Review payments" : "Set up payments",
      status,
      done: status === "done",
      detail: blockedDetail,
    });
  }

  const nextOpen = rawNeeded.find((step) => step.status === "pending") ?? null;
  const needed: NeededSetupStep[] = rawNeeded.map((step) => {
    const current = nextOpen?.id === step.id;
    const detail =
      step.id === "payments" && step.status === "pending" && step.detail === null
        ? "Connect a payment provider so customers can pay at checkout."
        : step.detail;
    return { ...step, detail, current };
  });

  const optional: OptionalSetupLink[] = OPTIONAL_SPECS
    .filter((item) => (item.ownerOnly ? role === "owner" : canWrite(role, scopes, item.scope!, Boolean(item.settingsPage))))
    .map(({ id, label, href, action }) => ({ id, label, href, action }));

  const doneCount = needed.filter((step) => step.done).length;
  const anyUnknown = needed.some((step) => step.status === "unknown");
  const allStoreStepsVisible = reads.products && reads.payments;
  const needsMet = allStoreStepsVisible && needed.length === 2 && doneCount === 2;

  return {
    visible: needed.length > 0 || optional.length > 0,
    needed,
    optional,
    doneCount,
    anyUnknown,
    needsMet,
    readyMessage: needsMet ? "Both steps are done. Place an order yourself to see your checkout work." : null,
  };
}
