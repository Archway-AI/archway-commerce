// Stripe Tax registrations and head-office origin address behind a port so checkout/admin code never couples to stripe-node.
//
// Two adapters share one contract (registrations.test.ts runs it against both):
//   stripeTaxRegistrations(secretKey)  calls /v1/tax/registrations and /v1/tax/settings through stripe-node
//   StubTaxRegistrations               in-memory stateful stub for tests and local runs
import type Stripe from "stripe";
import { type CallOptions, loadStripe, stripeOptions, type StripePortOptions } from "../checkout/stripe.ts";

export type OriginAddress = {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string;
};

export type SetOriginInput = {
  country: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
};

export type TaxOriginSettings = {
  status: string;
  missingFields: string[];
  origin: OriginAddress | null;
  defaultTaxBehavior: string | null;
  defaultTaxCode: string | null;
  provider: string | null;
  livemode: boolean;
};

export type TaxRegistrationRecord = {
  id: string;
  country: string;
  state: string | null;
  type: string | null;
  status: string;
  activeFrom: number;
  expiresAt: number | null;
  livemode: boolean;
};

export type RegistrationStatusFilter = "active" | "scheduled" | "expired" | "all";

export type AddRegistrationInput = {
  country: string;
  state?: string;
  type?: string;
  activeFrom?: "now" | number;
  expiresAt?: number;
};

export interface TaxRegistrationPort {
  listRegistrations(filter?: { status?: RegistrationStatusFilter }, options?: CallOptions): Promise<{ registrations: TaxRegistrationRecord[]; hasMore: boolean }>;
  addRegistration(input: AddRegistrationInput, idempotencyKey?: string, options?: CallOptions): Promise<TaxRegistrationRecord>;
  expireRegistration(id: string, expiresAt?: "now" | number, idempotencyKey?: string, options?: CallOptions): Promise<TaxRegistrationRecord>;
  getOrigin(): Promise<TaxOriginSettings>;
  setOrigin(input: SetOriginInput, idempotencyKey?: string): Promise<TaxOriginSettings>;
}

/** A Stripe Tax registration or origin-settings failure, mapped to an HTTP-aligned status. Never holds the secret key. */
export class TaxRegistrationError extends Error {
  readonly status: 400 | 404 | 409 | 502;
  readonly code?: string;

  constructor(status: 400 | 404 | 409 | 502, message: string, code?: string) {
    super(message);
    this.name = "TaxRegistrationError";
    this.status = status;
    this.code = code;
  }
}

const EU_COUNTRIES = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU",
  "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK",
]);

const STANDARD_WITH_SCHEME_COUNTRIES = new Set(["AE", "AU", "CH", "GB", "JP", "NO", "NZ"]);

const SIMPLIFIED_ONLY_COUNTRIES = new Set([
  "AM", "AZ", "BJ", "BW", "BY", "CI", "CL", "CM", "CO", "CR", "CV", "EC", "EG", "GE",
  "GH", "ID", "IN", "KE", "KG", "KH", "KR", "KZ", "LA", "LK", "MA", "MD", "MU", "MX",
  "MY", "NG", "NP", "PE", "PH", "RU", "SA", "SN", "TH", "TJ", "TR", "TW", "TZ", "UA",
  "UG", "UZ", "VN", "ZM",
]);

/** Builds Stripe's `country_options` object for creating a tax registration. */
export function buildCountryOptions(input: AddRegistrationInput): Record<string, Record<string, unknown>> {
  const country = input.country.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new TaxRegistrationError(400, `Invalid country code: ${input.country}`);
  }
  const code = country.toLowerCase();
  const state = input.state?.trim() ? input.state.trim().toUpperCase() : undefined;

  if (country === "US") {
    if (!state) {
      throw new TaxRegistrationError(400, "US tax registrations require a state");
    }
    return { us: { state, type: input.type ?? "state_sales_tax" } };
  }

  if (country === "CA") {
    if (state || input.type === "province_standard") {
      if (!state) {
        throw new TaxRegistrationError(400, "Canadian province_standard tax registrations require a province");
      }
      return { ca: { type: "province_standard", province_standard: { province: state } } };
    }
    return { ca: { type: input.type ?? "standard" } };
  }

  if (EU_COUNTRIES.has(country)) {
    const type = input.type ?? "standard";
    if (type === "standard") {
      return { [code]: { type, standard: { place_of_supply_scheme: "standard" } } };
    }
    return { [code]: { type } };
  }

  if (STANDARD_WITH_SCHEME_COUNTRIES.has(country)) {
    return { [code]: { type: input.type ?? "standard", standard: { place_of_supply_scheme: "standard" } } };
  }

  if (SIMPLIFIED_ONLY_COUNTRIES.has(country)) {
    return { [code]: { type: input.type ?? "simplified" } };
  }

  return { [code]: { type: input.type ?? "standard" } };
}

type CountryOptionShape = {
  state?: string;
  type?: string;
  province_standard?: { province?: string };
};

function extractStateAndType(country: string, countryOptions: unknown): { state: string | null; type: string | null } {
  const options = (countryOptions as Record<string, CountryOptionShape | undefined> | undefined)?.[country.toLowerCase()];
  return {
    state: options?.state ?? options?.province_standard?.province ?? null,
    type: options?.type ?? null,
  };
}

function toRegistrationRecord(r: Stripe.Tax.Registration): TaxRegistrationRecord {
  const { state, type } = extractStateAndType(r.country, r.country_options);
  return {
    id: r.id,
    country: r.country,
    state,
    type,
    status: r.status,
    activeFrom: r.active_from,
    expiresAt: r.expires_at ?? null,
    livemode: r.livemode,
  };
}

function toOriginSettings(settings: Stripe.Tax.Settings): TaxOriginSettings {
  const addr = settings.head_office?.address;
  const origin: OriginAddress | null = addr && addr.country
    ? {
      line1: addr.line1 ?? null,
      line2: addr.line2 ?? null,
      city: addr.city ?? null,
      state: addr.state ?? null,
      postalCode: addr.postal_code ?? null,
      country: addr.country,
    }
    : null;
  return {
    status: settings.status,
    missingFields: settings.status_details?.pending?.missing_fields ?? [],
    origin,
    defaultTaxBehavior: settings.defaults?.tax_behavior ?? null,
    defaultTaxCode: settings.defaults?.tax_code ?? null,
    provider: settings.defaults?.provider ?? null,
    livemode: settings.livemode,
  };
}

function redactSecret(message: string, secretKey: string): string {
  return secretKey ? message.replaceAll(secretKey, "[redacted]") : message;
}

function mapStripeError(error: unknown, secretKey: string, StripeCtor?: typeof import("stripe")["default"]): TaxRegistrationError {
  if (error instanceof TaxRegistrationError) return error;
  if (StripeCtor && error instanceof StripeCtor.errors.StripeError) {
    const message = redactSecret(error.message || "Stripe tax request failed", secretKey);
    const code = error.code;
    if (code === "resource_missing" || error.statusCode === 404) {
      return new TaxRegistrationError(404, message, code);
    }
    if (error.statusCode === 409) {
      return new TaxRegistrationError(409, message, code);
    }
    if (error instanceof StripeCtor.errors.StripeInvalidRequestError || error.statusCode === 400) {
      return new TaxRegistrationError(400, message, code);
    }
    return new TaxRegistrationError(502, message, code);
  }
  const message = redactSecret(error instanceof Error ? error.message : "Stripe could not be reached", secretKey);
  return new TaxRegistrationError(502, message);
}

const LIMIT = 100;

/** `overrides` is for tests that point the client at a server of their own. */
export function stripeTaxRegistrations(
  secretKey: string,
  overrides: StripePortOptions = {},
): TaxRegistrationPort {
  const { config, scope } = stripeOptions(overrides);
  let loadedCtor: typeof import("stripe")["default"] | undefined;
  let client: Promise<Stripe> | undefined;
  const getStripe = () => client ??= loadStripe().then((StripeCtor) => {
    loadedCtor = StripeCtor;
    return new StripeCtor(secretKey, config);
  });
  const request = (options?: CallOptions, idempotencyKey?: string) => ({
    ...scope,
    ...(options && { timeout: options.timeoutMs, maxNetworkRetries: options.retries }),
    ...(idempotencyKey && { idempotencyKey }),
  });
  const wrap = async <T>(fn: (stripe: Stripe) => Promise<T>): Promise<T> => {
    try {
      return await fn(await getStripe());
    } catch (error) {
      throw mapStripeError(error, secretKey, loadedCtor);
    }
  };
  return {
    listRegistrations: (filter, options) => wrap(async (stripe) => {
      const list = await stripe.tax.registrations.list({
        limit: LIMIT,
        ...(filter?.status ? { status: filter.status } : {}),
      }, request(options));
      return {
        registrations: list.data.map(toRegistrationRecord),
        hasMore: list.has_more,
      };
    }),
    addRegistration: async (input, idempotencyKey, options) => {
      const country = input.country.trim().toUpperCase();
      const countryOptions = buildCountryOptions(input) as unknown as Stripe.Tax.RegistrationCreateParams.CountryOptions;
      return wrap(async (stripe) => {
        const created = await stripe.tax.registrations.create(
          {
            country,
            country_options: countryOptions,
            active_from: input.activeFrom ?? "now",
            ...(input.expiresAt !== undefined ? { expires_at: input.expiresAt } : {}),
          },
          request(options, idempotencyKey),
        );
        return toRegistrationRecord(created);
      });
    },
    expireRegistration: (id, expiresAt, idempotencyKey, options) => wrap(async (stripe) => {
      const updated = await stripe.tax.registrations.update(
        id,
        { expires_at: expiresAt ?? "now" },
        request(options, idempotencyKey),
      );
      return toRegistrationRecord(updated);
    }),
    getOrigin: () => wrap(async (stripe) => toOriginSettings(await stripe.tax.settings.retrieve({}, request()))),
    setOrigin: (input, idempotencyKey) => wrap(async (stripe) => {
      const country = input.country.trim().toUpperCase();
      const address: Stripe.AddressParam = { country };
      if (input.line1 !== undefined) address.line1 = input.line1;
      if (input.line2 !== undefined) address.line2 = input.line2;
      if (input.city !== undefined) address.city = input.city;
      if (input.state !== undefined) address.state = input.state;
      if (input.postalCode !== undefined) address.postal_code = input.postalCode;
      const updated = await stripe.tax.settings.update(
        { head_office: { address } },
        request(undefined, idempotencyKey),
      );
      return toOriginSettings(updated);
    }),
  };
}

export type StubTaxRegistrationsInit = {
  origin?: OriginAddress | null;
  registrations?: TaxRegistrationRecord[];
  livemode?: boolean;
  defaultTaxBehavior?: string | null;
  defaultTaxCode?: string | null;
  provider?: string | null;
  now?: () => number;
};

/** Stateful in-memory adapter for tests and local runs. */
export class StubTaxRegistrations implements TaxRegistrationPort {
  private origin: OriginAddress | null;
  private readonly registrations: TaxRegistrationRecord[];
  private readonly livemode: boolean;
  private readonly defaultTaxBehavior: string | null;
  private readonly defaultTaxCode: string | null;
  private readonly provider: string | null;
  private readonly now: () => number;
  private readonly addByKey = new Map<string, TaxRegistrationRecord>();
  private readonly expireByKey = new Map<string, TaxRegistrationRecord>();
  private readonly originByKey = new Map<string, TaxOriginSettings>();
  private seq = 0;

  constructor(init: StubTaxRegistrationsInit = {}) {
    this.origin = init.origin ? { ...init.origin } : null;
    this.registrations = (init.registrations ?? []).map((r) => ({ ...r }));
    this.livemode = init.livemode ?? false;
    this.defaultTaxBehavior = init.defaultTaxBehavior ?? null;
    this.defaultTaxCode = init.defaultTaxCode ?? null;
    this.provider = init.provider ?? null;
    this.now = init.now ?? (() => Math.floor(Date.now() / 1000));
    this.seq = this.registrations.length;
  }

  async listRegistrations(filter?: { status?: RegistrationStatusFilter }): Promise<{ registrations: TaxRegistrationRecord[]; hasMore: boolean }> {
    const status = filter?.status ?? "active";
    const matched = status === "all"
      ? this.registrations
      : this.registrations.filter((r) => r.status === status);
    return {
      registrations: matched.map((r) => ({ ...r })),
      hasMore: false,
    };
  }

  async addRegistration(input: AddRegistrationInput, idempotencyKey?: string): Promise<TaxRegistrationRecord> {
    if (idempotencyKey) {
      const existing = this.addByKey.get(idempotencyKey);
      if (existing) return { ...existing };
    }

    const country = input.country.trim().toUpperCase();
    const countryOptions = buildCountryOptions(input);
    const { state, type } = extractStateAndType(country, countryOptions);

    const duplicate = this.registrations.find(
      (r) => (r.status === "active" || r.status === "scheduled")
        && r.country === country
        && r.state === state
        && r.type === type,
    );
    if (duplicate) {
      throw new TaxRegistrationError(
        400,
        `A ${duplicate.status} tax registration already exists for ${country}${state ? `-${state}` : ""}`,
        "tax_registration_already_exists",
      );
    }

    const nowSec = this.now();
    const activeFrom = input.activeFrom === undefined || input.activeFrom === "now" ? nowSec : input.activeFrom;
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt !== null && expiresAt <= activeFrom) {
      throw new TaxRegistrationError(400, "expiresAt must be after activeFrom");
    }

    const status = expiresAt !== null && expiresAt <= nowSec
      ? "expired"
      : activeFrom > nowSec
        ? "scheduled"
        : "active";

    const record: TaxRegistrationRecord = {
      id: `taxreg_stub_${++this.seq}`,
      country,
      state,
      type,
      status,
      activeFrom,
      expiresAt,
      livemode: this.livemode,
    };
    this.registrations.push(record);
    if (idempotencyKey) this.addByKey.set(idempotencyKey, { ...record });
    return { ...record };
  }

  async expireRegistration(id: string, expiresAt?: "now" | number, idempotencyKey?: string): Promise<TaxRegistrationRecord> {
    if (idempotencyKey) {
      const existing = this.expireByKey.get(idempotencyKey);
      if (existing) return { ...existing };
    }

    const reg = this.registrations.find((r) => r.id === id);
    if (!reg) {
      throw new TaxRegistrationError(404, `No such tax registration: ${id}`, "resource_missing");
    }

    const nowSec = this.now();
    const exp = expiresAt === undefined || expiresAt === "now" ? nowSec : expiresAt;
    reg.expiresAt = exp;
    if (expiresAt === undefined || expiresAt === "now" || exp <= nowSec) {
      reg.status = "expired";
    }
    const snapshot = { ...reg };
    if (idempotencyKey) this.expireByKey.set(idempotencyKey, snapshot);
    return { ...snapshot };
  }

  async getOrigin(): Promise<TaxOriginSettings> {
    return this.currentOrigin();
  }

  async setOrigin(input: SetOriginInput, idempotencyKey?: string): Promise<TaxOriginSettings> {
    if (idempotencyKey) {
      const existing = this.originByKey.get(idempotencyKey);
      if (existing) return { ...existing, origin: existing.origin ? { ...existing.origin } : null, missingFields: [...existing.missingFields] };
    }

    const country = input.country.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) {
      throw new TaxRegistrationError(400, `Invalid country code: ${input.country}`);
    }
    this.origin = {
      country,
      line1: input.line1 ?? null,
      line2: input.line2 ?? null,
      city: input.city ?? null,
      state: input.state ?? null,
      postalCode: input.postalCode ?? null,
    };
    const result = this.currentOrigin();
    if (idempotencyKey) {
      this.originByKey.set(idempotencyKey, { ...result, origin: result.origin ? { ...result.origin } : null, missingFields: [...result.missingFields] });
    }
    return result;
  }

  private currentOrigin(): TaxOriginSettings {
    return {
      status: this.origin ? "active" : "pending",
      missingFields: this.origin ? [] : ["head_office"],
      origin: this.origin ? { ...this.origin } : null,
      defaultTaxBehavior: this.defaultTaxBehavior,
      defaultTaxCode: this.defaultTaxCode,
      provider: this.provider,
      livemode: this.livemode,
    };
  }
}
