// SigV4 signer check against AWS's published S3 "GET Object" example (Authenticating Requests: Using the Authorization Header).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { signS3Request } from "./s3.ts";

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const AWS_EXAMPLE = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  region: "us-east-1",
  date: new Date("2013-05-24T00:00:00Z"),
};

test("signS3Request reproduces the AWS published GET Object signature", () => {
  assert.equal(EMPTY_SHA256, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  const signed = signS3Request({
    ...AWS_EXAMPLE,
    method: "GET",
    url: "https://examplebucket.s3.amazonaws.com/test.txt",
    headers: { Range: "bytes=0-9" },
    payloadHash: EMPTY_SHA256,
  });
  assert.equal(signed.signedHeaders, "host;range;x-amz-content-sha256;x-amz-date");
  assert.equal(signed.signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  assert.equal(
    signed.headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41".replace(
      ",SignedHeaders",
      ", SignedHeaders",
    ).replace(",Signature", ", Signature"),
  );
});

test("signS3Request URI-encodes each path segment once and keeps slashes", () => {
  const plain = signS3Request({ ...AWS_EXAMPLE, method: "GET", url: "https://b.s3.amazonaws.com/a b/c+d.png", payloadHash: EMPTY_SHA256 });
  const encoded = signS3Request({ ...AWS_EXAMPLE, method: "GET", url: "https://b.s3.amazonaws.com/a%20b/c%2Bd.png", payloadHash: EMPTY_SHA256 });
  assert.equal(plain.signature, encoded.signature);
});
