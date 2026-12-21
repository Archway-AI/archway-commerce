// Cloudinary signer check against the example in Cloudinary's "Generating authentication signatures" docs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { signCloudinaryParams } from "./cloudinary.ts";

test("signCloudinaryParams reproduces the Cloudinary published example signature", () => {
  const signature = signCloudinaryParams(
    { eager: "w_400,h_300,c_pad|w_260,h_200,c_crop", public_id: "sample_image", timestamp: 1315060510 },
    "abcd",
  );
  assert.equal(signature, "bfd09f95f331f558cbd1320e67aa8d488770583e");
});

test("signCloudinaryParams ignores file, cloud_name, resource_type, api_key and empty values, and sorts by name", () => {
  const a = signCloudinaryParams({ timestamp: 1, public_id: "x" }, "s");
  const b = signCloudinaryParams({ public_id: "x", file: "data", cloud_name: "c", resource_type: "image", api_key: "k", folder: "", timestamp: 1 }, "s");
  assert.equal(a, b);
});
