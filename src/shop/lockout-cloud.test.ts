import { before, describe, test } from "node:test";
import { lockoutShop } from "./lockout-test-support.ts";

describe("a bad stored setting never locks the admin", () => {
  const { checkStorage, setPlainSecrets } = lockoutShop();

  describe("in a shop that is fully configured", () => {
    before(setPlainSecrets);

    for (const storage of ["cloudinary", "vercel_blob"]) {
      test(`${storage}: a hostile value in any one setting, stored in the row, leaves the admin answering`, async () => {
        await checkStorage(storage);
      });
    }
  });
});
