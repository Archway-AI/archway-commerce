# @archway-ai/content-studio-publisher

`@archway-ai/content-studio-publisher` is optional companion tooling in this workspace, licensed under Apache-2.0 and kept workspace-private. You do not need it to run the core Archway Commerce engine or merchant admin.

## What it does

`packages/content-studio/index.ts` exports `createStudioPublisher`, a thin server-side HTTP client that publishes pages, blog articles, landing-page sections, and section layouts to a shop's Admin REST API. You pass the engine `origin`, shop `orgId`, that shop's `agentKey`, and an optional `fetch` implementation. Commerce enforces authentication, governance approvals, optimistic versioning, and outbox delivery through its standard admin routes.

## Use locally

Install workspace dependencies from the repository root with Node 26 and pnpm.

```sh
pnpm install --frozen-lockfile
```

Import `createStudioPublisher` directly from `packages/content-studio/index.ts` (or `@archway-ai/content-studio-publisher` within this pnpm workspace).

```ts
import { createStudioPublisher } from "@archway-ai/content-studio-publisher";

const publisher = createStudioPublisher({
  origin: "http://127.0.0.1:4318",
  orgId: "00000000-0000-4000-8000-000000000001",
  agentKey: process.env.ARCHWAY_AGENT_KEY!,
});

const response = await publisher.createPage(
  { title: "Spring Launch", handle: "spring-launch", isPublished: false, templateSuffix: "landing" },
  "page-spring-launch-v1",
);
```

To seed the sample landing page and section definitions on a local shop, run the root seed helper.

```sh
node scripts/seed-sections.ts <orgId>
```

## Requests

Every path starts with `/admin/v1/orgs/{orgId}`. The client sends `Authorization: Bearer <agentKey>`, `Content-Type: application/json`, and `Idempotency-Key`. Reuse the same key and body when retrying one edit, and pass a fresh key for the next edit. Resource IDs in paths are Commerce UUIDs, and section references in `setSections` are Shopify metaobject GIDs (`gid://shopify/Metaobject/{legacyId}`).

| Client method | HTTP request | JSON body |
| --- | --- | --- |
| `createPage` | `POST /pages` | `{title,handle?,body?,isPublished?,seo?,templateSuffix?}` |
| `updatePage` | `PATCH /pages/{id}` | Changed page fields and `expectedVersion` |
| `createArticle` | `POST /articles` | `{blogId,title,handle?,body?,author?:{name},summary?,image?:{url,altText?},tags?,isPublished?,publishDate?,seo?}` |
| `updateArticle` | `PATCH /articles/{id}` | Changed article fields and `expectedVersion` |
| `createSection` | `POST /metaobjects` | `{type,handle,fields:[{key,value}],capabilities?:{publishable:{status}}}` |
| `updateSection` | `PATCH /metaobjects/{id}` | Changed fields or handle and `expectedVersion` |
| `setSections` | `PUT /landing-pages/{id}/sections` | `{expectedVersion,sections:[gid,...]}` |

Set `isPublished` to `false` to create a draft, and use `templateSuffix: "landing"` for a landing page. Section status accepts `ACTIVE` or `DRAFT`, and field values are strings (send JSON text for lists and rich text). Read supported section types from `GET /section-types`. Before publishing sections, create the required definitions with `POST /metaobject-definitions` and the `PAGE` `archway.sections` `list.metaobject_reference` metafield definition with `POST /metafield-definitions`. Each request follows the shop's governance policy.

Every method returns the raw `Response`.

- `201` (create) and `200` (update) return `id`, `legacyId`, and `version`. Pass the returned `version` as `expectedVersion` on the next update.
- `202` returns `status: "pending_approval"`, `requestId`, and an `approvals` URL.
- `409` indicates a version conflict or conflicting idempotency key. Reload the record before retrying.
- `400`, `401`, and `403` report invalid input, authentication failures, and permission refusals.

## Preview

Post `{kind:"page"|"article"|"blog"|"section",id}` to `/admin/v1/orgs/{orgId}/content/preview`. The first successful response returns a relative `path` on the engine origin that stays readable for 15 minutes. Landing previews include current draft sections, and blog previews include titles of posts scheduled for publication. Treat the preview path as a bearer credential. Expired or unknown previews return `404`. Replaying the write returns its receipt, so issue a new preview request when you need a fresh path.

Page and article fields follow Shopify Admin inputs. Section fields follow [MetaobjectCreateInput](https://shopify.dev/docs/api/admin-graphql/latest/input-objects/MetaobjectCreateInput) and [MetaobjectUpdateInput](https://shopify.dev/docs/api/admin-graphql/latest/input-objects/MetaobjectUpdateInput).
