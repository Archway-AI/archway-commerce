import { before, describe, test } from "node:test";
import { CONFIGURED, lockoutShop } from "./lockout-test-support.ts";

describe("a bad stored setting never locks the admin", () => {
  const { checkStorage, setPlainSecrets } = lockoutShop();

  describe("in a shop that is fully configured", () => {
    before(setPlainSecrets);

    // Without an endpoint the S3 adapter builds its host from the region, so that is the case where a region can throw.
    const { "media.s3Endpoint": _endpoint, ...withoutEndpoint } = CONFIGURED;
    for (const [label, configured] of [["s3 with an endpoint", CONFIGURED], ["s3 with the default endpoint", withoutEndpoint]] as const) {
      test(`${label}: a hostile value in any one setting, stored in the row, leaves the admin answering`, async () => {
        await checkStorage("s3", configured);
      });
    }
  });
});
