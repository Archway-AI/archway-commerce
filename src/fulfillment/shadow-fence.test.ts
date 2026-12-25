import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { expandSettings, settingsFromEnv } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { EasyPostRatesLabels } from "./adapters/easypost-rates-labels.ts";
import { ShipEngineRatesLabels } from "./adapters/shipengine-rates-labels.ts";
import { managedShippingConfig } from "./managed-shipping.ts";
import {
  carrierPortsFromSettings,
  fulfillmentPortsFromSettings,
  labelPortFromSettings,
  ratePortFromSettings,
  voidPortFromSettings,
} from "./shop-ports.ts";
import { StubFulfillmentProvider } from "./stub.ts";

const withShipping = (shipping: ShopSettings["shipping"]): ShopSettings => ({ ...settingsFromEnv({}), shipping });

const REAL_SHIPENGINE_PROD_KEY = `${"Ab".repeat(16)}12`;
const REAL_EASYPOST_LIVE_KEY = `EZAK${"0".repeat(32)}`;
const REAL_EASYPOST_TEST_KEY = `EZTK${"0".repeat(32)}`;
const REAL_SHIPENGINE_TEST_KEY = `TEST_${"Ab".repeat(16)}`;

describe("FULFILLMENT_FORCE_STUB shadow-soak fence", () => {
  const allLiveCredentials = expandSettings({
    "shipping.trackingProvider": "easypost",
    "shipping.rateProvider": "easypost",
    "shipping.easypostApiKey": REAL_EASYPOST_LIVE_KEY,
    "shipping.shipengineApiKey": REAL_SHIPENGINE_PROD_KEY,
    "shipping.archwayManagedApiKey": REAL_EASYPOST_LIVE_KEY,
    "shipping.rateCarrierIds": "se-1",
    "shipping.shipbobToken": "sb_live_token",
    "shipping.shipbobEnvironment": "production",
    "shipping.shipstationApiKey": "ss_live_key",
    "shipping.shipstationApiSecret": "ss_live_secret",
  });

  for (const flag of ["1", "true", "TRUE"]) {
    test(`FULFILLMENT_FORCE_STUB=${flag} forces StubFulfillmentProvider and disables all 3PL/rate/label/tracking ports even when ARCHWAY_ALLOW_LIVE_PAYMENTS=1`, () => {
      const env: NodeJS.ProcessEnv = { FULFILLMENT_FORCE_STUB: flag, ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };

      const fulfillment = fulfillmentPortsFromSettings(allLiveCredentials, { env });
      assert.deepEqual(Object.keys(fulfillment), ["stub"]);
      assert.ok(fulfillment.stub instanceof StubFulfillmentProvider);

      assert.deepEqual(carrierPortsFromSettings(allLiveCredentials, { env }), {});
      assert.equal(ratePortFromSettings(allLiveCredentials, { env }), null);
      assert.equal(labelPortFromSettings(allLiveCredentials, { env }), null);
      assert.equal(voidPortFromSettings(allLiveCredentials, "easypost", { env }), null);
      assert.equal(voidPortFromSettings(allLiveCredentials, "shipengine", { env }), null);
      assert.equal(voidPortFromSettings(allLiveCredentials, "archway_shipping", { env }, REAL_EASYPOST_LIVE_KEY), null);

      const shipEngineShop = withShipping({
        rateProvider: "shipengine",
        trackingProvider: "shipengine",
        shipengineApiKey: REAL_SHIPENGINE_TEST_KEY,
        rateCarrierIds: "se-1",
      });
      assert.deepEqual(carrierPortsFromSettings(shipEngineShop, { env }), {});
      assert.equal(ratePortFromSettings(shipEngineShop, { env }), null);
      assert.equal(labelPortFromSettings(shipEngineShop, { env }), null);

      assert.equal(
        managedShippingConfig({
          ...env,
          ARCHWAY_SHIPPING_ENABLED: "1",
          ARCHWAY_SHIPPING_PLATFORM_KEY: REAL_EASYPOST_TEST_KEY,
        }),
        null,
      );
    });
  }

  test("reads process.env.FULFILLMENT_FORCE_STUB when opts.env is omitted", () => {
    const prev = process.env.FULFILLMENT_FORCE_STUB;
    process.env.FULFILLMENT_FORCE_STUB = "1";
    try {
      const fulfillment = fulfillmentPortsFromSettings(allLiveCredentials);
      assert.deepEqual(Object.keys(fulfillment), ["stub"]);
      assert.ok(fulfillment.stub instanceof StubFulfillmentProvider);
      assert.deepEqual(carrierPortsFromSettings(allLiveCredentials), {});
      assert.equal(ratePortFromSettings(allLiveCredentials), null);
      assert.equal(labelPortFromSettings(allLiveCredentials), null);
      assert.equal(voidPortFromSettings(allLiveCredentials, "easypost"), null);
    } finally {
      if (prev === undefined) delete process.env.FULFILLMENT_FORCE_STUB;
      else process.env.FULFILLMENT_FORCE_STUB = prev;
    }
  });
});

describe("BYOK live-key guard (ARCHWAY_ALLOW_LIVE_PAYMENTS !== 1)", () => {
  test("blocks BYOK EasyPost EZAK live keys when ARCHWAY_ALLOW_LIVE_PAYMENTS !== 1 and allows them when === 1", () => {
    const liveShop = withShipping({
      rateProvider: "easypost",
      trackingProvider: "easypost",
      easypostApiKey: REAL_EASYPOST_LIVE_KEY,
    });
    for (const env of [{}, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" }, { ARCHWAY_ALLOW_LIVE_STRIPE: "1" }] as NodeJS.ProcessEnv[]) {
      assert.equal(ratePortFromSettings(liveShop, { env }), null);
      assert.equal(labelPortFromSettings(liveShop, { env }), null);
      assert.equal(voidPortFromSettings(liveShop, "easypost", { env }), null);
      assert.deepEqual(carrierPortsFromSettings(liveShop, { env }), {});
    }

    const allowed: NodeJS.ProcessEnv = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };
    assert.ok(ratePortFromSettings(liveShop, { env: allowed }) instanceof EasyPostRatesLabels);
    assert.ok(labelPortFromSettings(liveShop, { env: allowed }) instanceof EasyPostRatesLabels);
    assert.ok(voidPortFromSettings(liveShop, "easypost", { env: allowed }) instanceof EasyPostRatesLabels);
    assert.ok(Object.keys(carrierPortsFromSettings(liveShop, { env: allowed })).length > 0);
  });

  test("blocks Archway Shipping managed EZAK live keys when ARCHWAY_ALLOW_LIVE_PAYMENTS !== 1", () => {
    const managedLive = withShipping({
      rateProvider: "archway_shipping",
      trackingProvider: "archway_shipping",
      archwayManagedApiKey: REAL_EASYPOST_LIVE_KEY,
    });
    assert.equal(ratePortFromSettings(managedLive, { env: {} }), null);
    assert.equal(labelPortFromSettings(managedLive, { env: {} }), null);
    assert.equal(voidPortFromSettings(managedLive, "archway_shipping", { env: {} }, REAL_EASYPOST_LIVE_KEY), null);
    assert.deepEqual(carrierPortsFromSettings(managedLive, { env: {} }), {});
  });

  test("allows EasyPost EZTK test keys and short unit-test keys without ARCHWAY_ALLOW_LIVE_PAYMENTS=1", () => {
    for (const key of [REAL_EASYPOST_TEST_KEY, "k", "ep_key", "ep_test_key_1234_1_secretvalue"]) {
      const shop = withShipping({ rateProvider: "easypost", trackingProvider: "easypost", easypostApiKey: key });
      assert.ok(ratePortFromSettings(shop, { env: {} }) instanceof EasyPostRatesLabels, key);
      assert.ok(labelPortFromSettings(shop, { env: {} }) instanceof EasyPostRatesLabels, key);
      assert.ok(Object.keys(carrierPortsFromSettings(shop, { env: {} })).length > 0, key);
    }
  });

  test("blocks BYOK ShipEngine production keys when ARCHWAY_ALLOW_LIVE_PAYMENTS !== 1 and allows them when === 1", () => {
    for (const liveKey of [REAL_SHIPENGINE_PROD_KEY, "live-fixture-0000", "live_fixture_0000", "prod_fixture_0000"]) {
      const shop = withShipping({
        rateProvider: "shipengine",
        trackingProvider: "shipengine",
        shipengineApiKey: liveKey,
        rateCarrierIds: "se-1",
      });
      assert.equal(ratePortFromSettings(shop, { env: {} }), null, liveKey);
      assert.equal(labelPortFromSettings(shop, { env: {} }), null, liveKey);
      assert.equal(voidPortFromSettings(shop, "shipengine", { env: {} }), null, liveKey);
      assert.deepEqual(carrierPortsFromSettings(shop, { env: {} }), {}, liveKey);

      const allowed: NodeJS.ProcessEnv = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };
      assert.ok(ratePortFromSettings(shop, { env: allowed }) instanceof ShipEngineRatesLabels, liveKey);
      assert.ok(labelPortFromSettings(shop, { env: allowed }) instanceof ShipEngineRatesLabels, liveKey);
      assert.ok(voidPortFromSettings(shop, "shipengine", { env: allowed }) instanceof ShipEngineRatesLabels, liveKey);
      assert.ok(Object.keys(carrierPortsFromSettings(shop, { env: allowed })).length > 0, liveKey);
    }
  });

  test("allows ShipEngine TEST_ sandbox keys and unit-test fixture keys without ARCHWAY_ALLOW_LIVE_PAYMENTS=1", () => {
    for (const key of [REAL_SHIPENGINE_TEST_KEY, "k", "se", "se_key", "se_test_key_1234_1_secretvalue", "fixture"]) {
      const shop = withShipping({
        rateProvider: "shipengine",
        trackingProvider: "shipengine",
        shipengineApiKey: key,
        rateCarrierIds: "se-1",
      });
      assert.ok(ratePortFromSettings(shop, { env: {} }) instanceof ShipEngineRatesLabels, key);
      assert.ok(labelPortFromSettings(shop, { env: {} }) instanceof ShipEngineRatesLabels, key);
      assert.ok(Object.keys(carrierPortsFromSettings(shop, { env: {} })).length > 0, key);
    }
  });
});
