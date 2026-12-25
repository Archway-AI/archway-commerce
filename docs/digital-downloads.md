# Digital downloads

A variant can carry private files. Every paid order line of that variant is granted a signed, rate-limited download link for each file (Shopify Digital Downloads parity). Tables: `base.cm__digital_assets`, `base.cm__digital_download_grants` (db/0890).

## Setting up

- Files are kept under `<orgId>/digital/<random uuid>` in the shop's media storage, never at a public URL and never under `/media`. The adapter must keep objects private: local disk, S3-compatible storage and memory do; **Vercel Blob and Cloudinary refuse with 503**. On S3, use a bucket (or prefix) that is not publicly readable: only the engine reads these keys.
- `ARCHWAY_CUSTOMER_SECRET` (at least 32 characters) signs the links. Without it the pages show no links and `/downloads` answers 503.
- Attach: `POST /admin/v1/orgs/:orgId/variants/:variantId/digital-assets` (multipart `file`, or JSON `{ filename, contentType?, dataBase64 }`), up to 50 MiB, optional `maxDownloads` (cap per buyer, default unlimited) and `linkTtlDays` (1 to 3650, default 30). Governed as `cm.digital_asset.attach` (level 2). List with `GET`, remove with `DELETE .../:assetId` (`cm.digital_asset.delete`, level 2); deleting a file ends its grants.

## What a buyer gets

- When an order becomes paid (and again when a risk hold is released) the same transaction makes one grant per (order line, file), once. Grants copy the file's cap and lifetime.
- The link is `/downloads/:orgId/:grantId?sig=...`, shown on the thank-you page and the order status page. `sig` is an HMAC over the org, grant and the grant's `token_sha256` (a random per-grant digest), checked in constant time before any state is told. A wrong signature is a plain 404.
- A download counts with one conditional `UPDATE` (`download_count < max_downloads`, not revoked, not expired, order paid and not cancelled, held or fully refunded), so concurrent downloads cannot pass the cap. Past the cap, expired, revoked or ended orders answer 410. A storage failure gives the count back.
- Responses carry `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`; types that could run script are served as `application/octet-stream`.

## Staff

- `GET /admin/v1/orgs/:orgId/orders/:id/digital-grants` lists grants with status and the live link.
- `POST .../digital-grants/revoke` and `.../reissue` (body `{ grantId? }`; `cm.digital_grant.revoke`, `cm.digital_grant.reissue`, level 2). Reissue rotates the digest (every earlier link stops), restarts the count and lifetime, lifts a revocation, and grants files attached after the sale. It is refused for an order that owes nothing.
- Cancelling an order revokes its grants in the same transaction; a full refund stops downloads at the next request.

Not covered: a refund of one line of a multi-line order does not revoke that line's grant (only a full refund, cancel, or staff revoke does).
