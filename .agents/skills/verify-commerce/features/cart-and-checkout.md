# Cart and hosted checkout

Never log or commit a real store's `checkoutUrl`. Its `key` parameter is the cart capability secret.

1. Create a cart with items through Storefront GraphQL. Set `CHECKOUT_URL` to the `checkoutUrl` in `$EVIDENCE_DIR/cart-create.json`.
2. Request `GET /checkouts/cn/:token?key=...`. Check for `Content-Type: text/html`, `Cache-Control: no-store`, and an escaped shop title.

   ```sh
   curl -si "$CHECKOUT_URL" > "$EVIDENCE_DIR/checkout-page.http"
   ```

3. For a Stripe shop without Stripe credentials, expect a refusal page with HTTP 503. With the Stripe fake from `src/checkout/checkout.test.ts`, expect HTTP 200 and the Elements page.
4. On the Elements page, read the stylesheet and module paths from the HTML. Each fingerprint has 12 hexadecimal digits. Fetch both assets and check that each returns HTTP 200.

   ```sh
   grep -Eo '/checkout-assets/checkout\.[0-9a-f]{12}\.(css|js)' "$EVIDENCE_DIR/checkout-page.http" |
     sort -u | while read -r asset; do
       curl -fsSI "$VERIFY_URL$asset" > "$EVIDENCE_DIR/${asset##*/}.headers"
     done
   ```

   Check the `Link` header for `/checkout-assets/analytics.js`. The checkout module imports it without a fingerprint.
