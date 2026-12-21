// Governed executors for Stripe Tax registrations and head-office origin settings.
// Spread into buildExecutors (src/governance/executors.ts). When no TaxRegistrationPort is configured,
// returns {} so any write fails with 503 no_executor before storing a governance request.
import { randomUUIDv7 } from "node:crypto";
import { object, WriteError } from "../admin/input.ts";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { PAYMENTS_SHOP_CODE, paymentsShopMessage, requirePaymentsShop } from "../ops/payments-shop.ts";
import { addRegistrationInput, expireRegistrationInput, registrationIdParam, setOriginInput } from "./input.ts";
import { TaxRegistrationError } from "./registrations.ts";
import type { TaxRegistrationPort } from "./registrations.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;

function mapPortError(err: unknown): never {
  if (err instanceof TaxRegistrationError) {
    throw new WriteError(
      err.status,
      err.message,
      err.status < 500
        ? [{ field: null, message: err.message, code: err.code ? err.code.toUpperCase() : err.status === 404 ? "NOT_FOUND" : "INVALID" }]
        : undefined,
    );
  }
  throw err;
}

export function taxExecutors(
  deps: { taxRegistrations?: TaxRegistrationPort; paymentsShop?: string },
  afterCommit: (db: Db) => void,
): Executors {
  const port = deps.taxRegistrations;
  if (!port) return {};

  const checkShop = (orgId: string) =>
    requirePaymentsShop(deps.paymentsShop, orgId, () =>
      new WriteError(409, paymentsShopMessage, [{ field: [], message: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }]),
    );

  const emitShopUpdate = async (db: Db, orgId: string, payload: Record<string, unknown>) => {
    await withTx(db, async (tx) => {
      await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/update", payload });
    });
    afterCommit(db);
  };

  return {
    "cm.tax.add_registration": async ({ db, orgId, requestId }, p) => {
      checkShop(orgId);
      const input = addRegistrationInput(body(p));
      let registration;
      try {
        registration = await port.addRegistration(input, requestId);
      } catch (err) {
        mapPortError(err);
      }
      await emitShopUpdate(db, orgId, {
        taxAction: "add_registration",
        registrationId: registration.id,
        country: registration.country,
        state: registration.state,
        type: registration.type,
        status: registration.status,
      });
      return { status: 201, body: { registration } };
    },

    "cm.tax.expire_registration": async ({ db, orgId, requestId }, p) => {
      checkShop(orgId);
      const id = registrationIdParam(text(p, "registrationId"));
      const input = expireRegistrationInput(body(p));
      let registration;
      try {
        registration = await port.expireRegistration(id, input.expiresAt, requestId);
      } catch (err) {
        mapPortError(err);
      }
      await emitShopUpdate(db, orgId, {
        taxAction: "expire_registration",
        registrationId: registration.id,
        country: registration.country,
        state: registration.state,
        status: registration.status,
        expiresAt: registration.expiresAt,
      });
      return { status: 200, body: { registration } };
    },

    "cm.tax.set_origin": async ({ db, orgId, requestId }, p) => {
      checkShop(orgId);
      const input = setOriginInput(body(p));
      let settings;
      try {
        settings = await port.setOrigin(input, requestId);
      } catch (err) {
        mapPortError(err);
      }
      await emitShopUpdate(db, orgId, {
        taxAction: "set_origin",
        origin: settings.origin,
        status: settings.status,
      });
      return { status: 200, body: settings };
    },
  };
}
