# Media storage and image transforms

Archway Commerce stores uploaded files (admin **Content > Files**, product media uploads) in one of four storages. It can also resize images on the fly for `Image.url(transform:)` in the Storefront API, the Admin GraphQL API and the Customer Account API.

The default recipe needs no image SaaS: any S3-compatible store (or local disk on a developer machine) plus a signed imgproxy sidecar. See [Self-hosted: SeaweedFS and imgproxy](#self-hosted-seaweedfs-and-imgproxy).

These are Archway Commerce settings, not Shopify parity. Shopify hosts every shop's files on its own CDN, so it has nothing to configure here. The settings API lists the `media` group under `archwayGroups` so an admin screen can tag it.

## What a product can show

| Kind (`kind`) | Upload types | Largest file |
| --- | --- | --- |
| `image` | PNG, JPEG, WebP, GIF, AVIF | 5 MiB |
| `video` | MP4, WebM | 25 MiB |
| `model_3d` | GLB, USDZ | 20 MiB |
| `external_video` | A YouTube or Vimeo address, no upload | |

An upload must be what it says: the type, the leading bytes and, for a video or model, the file name's extension must agree. A host or proxy in front of the engine or the admin may have a smaller request limit. Raise it to at least 26 MB for videos (35 MB when uploads are sent as base64 JSON).

`PUT /admin/v1/orgs/:orgId/products/:productId/media` takes a list of `{ originalSource, alt, kind, previewUrl, previewWidth, previewHeight, mimeType, sources }`. Only `originalSource` is required.

- `kind` left out means `image` for a new item, and no change for an item the product already has.
- `external_video` takes https addresses on `youtube.com`, `www.youtube.com`, `youtu.be`, `vimeo.com` and `player.vimeo.com`. The engine stores the embed address it builds from the video's id, never the address as sent.
- `previewUrl` is the still picture of a video or model: an https URL, or a stored file's `/media/<org>/<file>` path.
- `sources` lists up to 10 files of a video or model as `{ url, mimeType, format, width, height }`. Without it, the item's own file is the one source.

Thumbnails (`featuredImage`, the cart, checkout, feeds, inventory and order lines) show the first image. A product without one shows its first `previewUrl`. A video or model file is never given as an image.

## What you choose

| Choice | Values | Where it lives |
| --- | --- | --- |
| Storage | `local`, `vercel_blob`, `s3`, `cloudinary` | `media.storage` |
| Transform | `none`, `cloudflare`, `cloudinary`, `imgproxy` | `media.transform` |

`s3` means any S3-compatible store: AWS S3, Cloudflare R2, DigitalOcean Spaces, SeaweedFS, Garage, Backblaze B2 or MinIO. It is also the cloud adapter that supports private namespaces (`digital` downloads, `bulk` staged uploads and results, and `backup` archives).

Each shop chooses for itself in its settings. A shop that leaves `media.storage` or `media.transform` unset uses the deployment's default from the environment. A one-shop install sets only the environment. Credentials come from the same place as the choice: a shop that chooses `s3` must set its own S3 credentials. The engine never borrows the deployment's.

`src/storage/config.ts` makes the decision, in one place.

### Settings and environment

| Shop setting | Deployment default (env) | Notes |
| --- | --- | --- |
| `media.storage` | `ARCHWAY_MEDIA_STORAGE` | Unset: `vercel_blob` when a Blob token is set, else `local`. |
| `media.blobToken` (secret) | `BLOB_READ_WRITE_TOKEN` | Vercel Blob read-write token. |
| `media.s3Endpoint` | `ARCHWAY_MEDIA_S3_ENDPOINT` | Unset: AWS, `https://s3.<region>.amazonaws.com`. |
| `media.s3Region` | `ARCHWAY_MEDIA_S3_REGION` | `auto` for R2. |
| `media.s3Bucket` | `ARCHWAY_MEDIA_S3_BUCKET` | |
| (deployment only) | `ARCHWAY_MEDIA_S3_PRIVATE_BUCKET` | Optional separate private bucket for `digital`, `bulk` and `backup` objects. Defaults to `ARCHWAY_MEDIA_S3_BUCKET`. |
| `media.s3ForcePathStyle` | `ARCHWAY_MEDIA_S3_FORCE_PATH_STYLE` | `true` for SeaweedFS, Garage, MinIO, Cloudflare R2 and DigitalOcean Spaces. |
| `media.s3PublicUrl` | `ARCHWAY_MEDIA_S3_PUBLIC_URL` | Where the bucket is public, for example an R2 custom domain. Unset: the object URL (or `/media/<orgId>/<file>` when `ARCHWAY_MEDIA_S3_PROXY=true`). |
| (deployment only) | `ARCHWAY_MEDIA_S3_PROXY` | `true` keeps the S3 bucket completely private and serves validated `<orgId>/<uuid>.<ext>` public media through `GET /media/:orgId/:filename` with immutable cache headers, while blocking private `digital`/`bulk`/`backup` keys. |
| `media.s3AccessKeyId` | `ARCHWAY_MEDIA_S3_ACCESS_KEY_ID` | |
| `media.s3SecretAccessKey` (secret) | `ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY` | |
| `media.cloudinaryCloudName` | `ARCHWAY_MEDIA_CLOUDINARY_CLOUD_NAME` | Also used by the `cloudinary` transform. |
| `media.cloudinaryApiKey` | `ARCHWAY_MEDIA_CLOUDINARY_API_KEY` | |
| `media.cloudinaryApiSecret` (secret) | `ARCHWAY_MEDIA_CLOUDINARY_API_SECRET` | |
| `media.cloudinaryFolder` | `ARCHWAY_MEDIA_CLOUDINARY_FOLDER` | Optional folder in front of `<orgId>/<file>`. |
| `media.transform` | `ARCHWAY_IMAGE_TRANSFORM` | Unset: `none`. |
| `media.cloudflareZoneUrl` | `ARCHWAY_IMAGE_CLOUDFLARE_ZONE_URL` | The zone origin with Image Transformations on. |
| `media.imgproxyUrl` | `ARCHWAY_IMGPROXY_URL` | |
| `media.imgproxyKey` (secret) | `ARCHWAY_IMGPROXY_KEY` | Hex, the same value as imgproxy's `IMGPROXY_KEY`. |
| `media.imgproxySalt` (secret) | `ARCHWAY_IMGPROXY_SALT` | Hex, the same value as `IMGPROXY_SALT`. |
| (deployment only) | `ARCHWAY_IMAGE_AUTO_FORMAT` | `1` lets the CDN pick AVIF/WebP when no `preferredContentType` is asked. Unset: off. See [Delivery options](#delivery-options). |
| (deployment only) | `ARCHWAY_IMAGE_SNAP_WIDTHS` | `1` snaps widths up to the canonical buckets; a comma list (`320,640,1280`) names your own. Unset: off. |

`ARCHWAY_MEDIA_DIR` (default `.data/media`) is the folder of the `local` storage on this machine.

Set a shop's plain values with `PATCH /admin/v1/orgs/:orgId/settings` and `{ "media": { ... } }`. Set a secret with `POST /admin/v1/orgs/:orgId/settings/secrets` and `{ "name": "media.s3SecretAccessKey", "value": "..." }`. Both are governed (`cm.shop.settings_update`, `cm.shop.secret_set`). The settings read shows only whether each secret is set.

### When the choice cannot work

- **Local disk on a deployed engine.** Uploads answer `503` with the reason, and start-up logs `config.media_storage_local` at error level (`checkMediaStorage` in `src/ops/deployment.ts`). A deployed engine is any engine that is not on a developer's machine: Vercel production or preview, `ARCHWAY_ENV` set to anything but `local`, `NODE_ENV=production`, or a live Stripe key. Vercel keeps no disk, so before this check such an upload failed with a 500.
- **A storage without its credentials.** Uploads answer `503` and name the missing settings.
- **A transform that cannot build URLs** (its URL unset). `Image.url(transform:)` returns the original image, as Shopify's best effort does.

Files already stored keep their URLs when you change storage. Nothing is moved. In particular, setting `ARCHWAY_MEDIA_S3_PRIVATE_BUCKET` on an existing deployment requires copying existing `digital/`, `bulk/` and `backup/` objects to the new private bucket first, and turning off `ARCHWAY_MEDIA_S3_PROXY` stops serving previously stored `/media/<orgId>/<file>` URLs until they are migrated or served by another proxy.

## Image.url(transform:)

`Image.url(transform:)` takes Shopify's `ImageTransformInput` in all three GraphQL APIs: the Storefront API, the Admin GraphQL API and the Customer Account API. The deprecated `Image.transformedSrc(...)` takes the same arguments in the Storefront and Customer Account APIs (the Admin API's `Image` has no such field). All three use the same resolvers (`src/storage/image-resolvers.ts`) and the shop's same transform. A query without `transform` never reads the shop's settings.

- `maxWidth` and `maxHeight` are from 1 to 5760. Without `crop`, the image fits inside the box and is never enlarged.
- `crop` (`CENTER`, `TOP`, `BOTTOM`, `LEFT`, `RIGHT`) with both sides gives exactly that size and keeps the named region. With one side, `crop` is ignored.
- `scale` (1 to 3) multiplies both sides.
- `preferredContentType` (`JPG`, `PNG`, `WEBP`) converts when the transform can. Cloudflare cannot output PNG, so it keeps the source format.

A value out of range is a GraphQL error with code `BAD_USER_INPUT`. No transform returns the stored URL unchanged. `Image.width` and `Image.height` stay the original's size, as in Shopify.

| Transform | URL it builds |
| --- | --- |
| `none` | The stored URL. |
| `cloudflare` | `<zone>/cdn-cgi/image/width=300,height=300,fit=cover,gravity=top,format=webp/<source>` (`fit=scale-down` without crop) |
| `cloudinary` | A Cloudinary upload URL gets a `c_fill,f_webp,g_north,h_300,w_300` component after its existing ones. Any other URL goes through `image/fetch`. |
| `imgproxy` | `<imgproxy>/<signature>/rs:fill:300:300:0/g:no/<base64url source>.webp`, signed with the key and salt (`insecure` without them). |

With no content type asked, imgproxy URLs have no extension, so imgproxy answers AVIF or WebP to a browser that accepts them (with `IMGPROXY_AUTO_AVIF` and `IMGPROXY_AUTO_WEBP`, as in the recipe below). An asked `preferredContentType` is always kept exact.

### Delivery options

Two deployment-wide options make transformed URLs cheaper to serve. Both are off by default, so no URL changes until you turn them on.

| Option | Env | Cloudflare | Cloudinary | imgproxy |
| --- | --- | --- | --- | --- |
| Auto-format | `ARCHWAY_IMAGE_AUTO_FORMAT=1` | adds `format=auto` | adds `f_auto,q_auto` | no change: already negotiates through `Accept` |
| Width snapping | `ARCHWAY_IMAGE_SNAP_WIDTHS=1` | `width=` snapped | `w_` snapped | `rs:...:<width>` snapped |

- **Auto-format** applies only when the query asks no `preferredContentType`. `JPG`, `PNG` and `WEBP` stay exact. An asked `PNG` on Cloudflare still keeps the source format, as before.
- **Width snapping** rounds a width up to the next bucket. The canonical buckets are `160, 320, 480, 640, 800, 1024, 1280, 1600, 1920, 2400`. Many slightly different widths then share one cached URL, so the CDN hit ratio goes up. A width is never made smaller: a width above the largest bucket is left as asked, and no bucket goes above 5760. When both sides are asked, the height grows by the same factor, so a crop keeps its aspect ratio. A height-only request is not snapped. The browser scales the slightly larger image down with CSS.

## Self-hosted: SeaweedFS and imgproxy

This runs both services next to the engine with Docker Compose. SeaweedFS stores the files over its S3 API. imgproxy resizes them.

1. Make a key and a salt for imgproxy. Keep them out of the repository:

   ```sh
   echo "IMGPROXY_KEY=$(openssl rand -hex 32)" >> .env.media
   echo "IMGPROXY_SALT=$(openssl rand -hex 32)" >> .env.media
   ```

2. Write `s3.json`, the SeaweedFS S3 identities. Replace both values with your own random strings. The `anonymous` identity lets browsers and imgproxy read the files:

   ```json
   {
     "identities": [
       { "name": "archway", "credentials": [{ "accessKey": "REPLACE_ACCESS_KEY", "secretKey": "REPLACE_SECRET_KEY" }], "actions": ["Read", "Write", "List", "Tagging", "Admin"] },
       { "name": "anonymous", "actions": ["Read"] }
     ]
   }
   ```

3. Write `compose.media.yaml`. Pin the image tags you have tested in production:

   ```yaml
   services:
     seaweedfs:
       image: chrislusf/seaweedfs:latest
       command: server -dir=/data -s3 -s3.port=8333 -s3.config=/etc/seaweedfs/s3.json
       ports: ["8333:8333"]
       volumes:
         - seaweedfs:/data
         - ./s3.json:/etc/seaweedfs/s3.json:ro
     imgproxy:
       image: ghcr.io/imgproxy/imgproxy:latest
       env_file: .env.media            # IMGPROXY_KEY and IMGPROXY_SALT: every URL must be signed
       environment:
         # Fetch only from your own media origin.
         IMGPROXY_ALLOWED_SOURCES: "https://media.shop.example/"
         # Answer AVIF or WebP to browsers whose Accept header allows them, for URLs without an extension.
         # Older imgproxy releases call these IMGPROXY_ENABLE_AVIF_DETECTION and IMGPROXY_ENABLE_WEBP_DETECTION
         # (still accepted as deprecated aliases).
         IMGPROXY_AUTO_AVIF: "true"
         IMGPROXY_AUTO_WEBP: "true"
         # Smaller files, no EXIF or GPS data leaked from a merchant's camera.
         IMGPROXY_STRIP_METADATA: "true"
         IMGPROXY_QUALITY: "80"
         # Image-bomb limits: at most 50 megapixels, 20 MB per source, 10 s to download it.
         IMGPROXY_MAX_SRC_RESOLUTION: "50"
         IMGPROXY_MAX_SRC_FILE_SIZE: "20971520"
         IMGPROXY_DOWNLOAD_TIMEOUT: "10"
         # Cache headers for the CDN in front.
         IMGPROXY_TTL: "31536000"
       ports: ["8080:8080"]
   volumes:
     seaweedfs: {}
   ```

4. Start it and create the bucket:

   ```sh
   docker compose -f compose.media.yaml up -d
   AWS_ACCESS_KEY_ID=REPLACE_ACCESS_KEY AWS_SECRET_ACCESS_KEY=REPLACE_SECRET_KEY \
     aws --endpoint-url http://localhost:8333 s3 mb s3://media
   ```

5. Put both behind your HTTPS proxy: `https://media.shop.example` to SeaweedFS port 8333, and `https://img.shop.example` to imgproxy port 8080. The stored URLs must be reachable by shoppers and by imgproxy, so do not use `localhost` as the public URL.

   Put a CDN (Cloudflare, Fastly, CloudFront, or Varnish/nginx cache) in front of `https://img.shop.example`, and make it **cache by `Accept` (`Vary: Accept`)**. With format detection on, one URL answers AVIF to one browser and JPEG to another, and the `Accept` header is not part of the signed URL. A CDN that caches on the URL alone can serve AVIF to a browser that cannot show it. Add `Vary: Accept` at the proxy if your imgproxy version does not send it. If your CDN cannot vary on `Accept`, normalise the header into the cache key, for example to `avif`, `webp` or `other`. Signed URLs never change for the same image and size, so a long TTL is safe. To raise the hit ratio further, set `ARCHWAY_IMAGE_SNAP_WIDTHS=1`.

   For local disk on a developer machine, skip SeaweedFS. Keep `ARCHWAY_MEDIA_STORAGE=local`, and point `IMGPROXY_ALLOWED_SOURCES` at the engine's public URL. A deployed engine refuses local disk (see above). For Cloudflare R2, AWS S3, Garage or MinIO, skip SeaweedFS and set `IMGPROXY_ALLOWED_SOURCES` to the bucket's public URL.

6. Point the engine at them. For a one-shop install, set the environment:

   ```sh
   ARCHWAY_MEDIA_STORAGE=s3
   ARCHWAY_MEDIA_S3_ENDPOINT=http://localhost:8333
   ARCHWAY_MEDIA_S3_REGION=us-east-1
   ARCHWAY_MEDIA_S3_BUCKET=media
   ARCHWAY_MEDIA_S3_FORCE_PATH_STYLE=true
   ARCHWAY_MEDIA_S3_PUBLIC_URL=https://media.shop.example/media
   ARCHWAY_MEDIA_S3_ACCESS_KEY_ID=REPLACE_ACCESS_KEY
   ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY=REPLACE_SECRET_KEY
   ARCHWAY_IMAGE_TRANSFORM=imgproxy
   ARCHWAY_IMGPROXY_URL=https://img.shop.example
   ARCHWAY_IMGPROXY_KEY=<IMGPROXY_KEY from .env.media>
   ARCHWAY_IMGPROXY_SALT=<IMGPROXY_SALT from .env.media>
   ARCHWAY_IMAGE_SNAP_WIDTHS=1        # optional: fewer distinct URLs, better CDN hit ratio
   ```

   In a multi-shop deployment, set each shop's `media` settings and secrets. Use the public S3 proxy endpoint for `media.s3Endpoint`.
   Private S3 endpoints are supported through deployment configuration.

Garage and MinIO work the same way: path-style, their S3 endpoint, and a public URL in front of the bucket.

## Hosted: Cloudflare R2 and Cloudflare Images

1. Create an R2 bucket. Connect a custom domain to it (for example `media.shop.example`) so its objects are public.
2. Create an R2 API token with Object Read and Write on that bucket. Note its access key ID and secret access key.
3. On the zone that serves your site, turn on **Images > Transformations**. Allow the R2 custom domain as a source if it is on another zone.
4. Set the shop's media settings:

   ```json
   { "media": {
     "storage": "s3",
     "s3Endpoint": "https://<account-id>.r2.cloudflarestorage.com",
     "s3Region": "auto",
     "s3Bucket": "media",
     "s3PublicUrl": "https://media.shop.example",
     "s3AccessKeyId": "<access key id>",
     "transform": "cloudflare",
     "cloudflareZoneUrl": "https://shop.example"
   } }
   ```

   Then set the secret `media.s3SecretAccessKey`. For a one-shop install, use the environment names in the table instead.

Backblaze B2 works the same way with its S3 endpoint (`https://s3.<region>.backblazeb2.com`) and the bucket's public URL.

## Hosted: Cloudinary

Cloudinary stores and transforms, so one account does both.

1. In the Cloudinary console, note the cloud name, an API key and its secret.
2. Set the shop's media settings `{ "media": { "storage": "cloudinary", "cloudinaryCloudName": "<cloud>", "cloudinaryApiKey": "<key>", "cloudinaryFolder": "archway", "transform": "cloudinary" } }`, then the secret `media.cloudinaryApiSecret`.

Uploads go to `<folder>/<orgId>/<file id>` with a signed upload. The `cloudinary` transform also works for images stored elsewhere, through Cloudinary's fetch delivery. Allow fetched URLs in the Cloudinary security settings if you use that.

## Vercel Blob

Set `BLOB_READ_WRITE_TOKEN` for the deployment, or `media.storage = vercel_blob` and the secret `media.blobToken` for one shop. Vercel Blob does not transform images. Pair it with `cloudflare` or `imgproxy`, or keep `none`.

## Where the code is

- `src/storage/port.ts`: the storage port, its validation and file keys.
- `src/storage/s3.ts`, `cloudinary.ts`, `vercel-blob.ts`, `local.ts`: the storages.
- `src/storage/transform.ts`: Shopify's `ImageTransformInput` and the four transforms.
- `src/storage/config.ts`: the one place that picks a shop's storage and transform.
- `src/storage/image-resolvers.ts`: the `Image` URL fields, shared by the Storefront, Admin GraphQL and Customer Account APIs.
