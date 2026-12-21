# Content Studio publisher

Content Studio sends JSON to Commerce from its server. Create a publisher with the engine origin, shop organization ID, and that shop's agent key. The key identifies the person the agent acts for. Commerce handles authorization, approval, versions, and outbox delivery through the same admin routes its editors use. The contract test supplies an in-process HTTP transport.

## Requests

Every path below starts with `/admin/v1/orgs/{orgId}`. Send `Authorization: Bearer <agent key>`, `Content-Type: application/json`, and an `Idempotency-Key`. Reuse the key and body when retrying a request. Use a new key for the next edit. Resource IDs in paths are Commerce UUIDs. Section references in an ordered list are Shopify metaobject GIDs.

| Client method | HTTP request | JSON body |
| --- | --- | --- |
| createPage | POST /pages | `{title,handle?,body?,isPublished?,seo?,templateSuffix?}` |
| updatePage | PATCH /pages/{id} | Changed page fields and `expectedVersion` |
| createArticle | POST /articles | `{blogId,title,handle?,body?,author?:{name},summary?,image?:{url,altText?},tags?,isPublished?,publishDate?,seo?}` |
| updateArticle | PATCH /articles/{id} | Changed article fields and `expectedVersion` |
| createSection | POST /metaobjects | `{type,handle,fields:[{key,value}],capabilities?:{publishable:{status}}}` |
| updateSection | PATCH /metaobjects/{id} | Changed fields or handle and `expectedVersion` |
| setSections | PUT /landing-pages/{id}/sections | `{expectedVersion,sections:[gid,...]}` |

Set `isPublished` to false to create a draft. Use the `landing` template suffix to create an empty landing page. Section status accepts `ACTIVE` or `DRAFT`. Field values are strings. Send JSON text for lists and rich text. Read the section definitions from `GET /section-types`. Before publishing, provision the required types with `POST /metaobject-definitions` and the PAGE `archway.sections` list.metaobject_reference with `POST /metafield-definitions`. Each request follows the shop’s definition-creation policy. Wait for approval before publishing if a request is pending. To install the sample landing page, run `node scripts/seed-sections.ts <orgId>`.

The client returns the HTTP Response. A successful creation returns 201 and an edit returns 200. Both include `id`, `legacyId`, and `version`. Use the returned version on the next edit. For section ordering, build each GID as `gid://shopify/Metaobject/{legacyId}`.

A 202 response contains `status: "pending_approval"`, `requestId`, and an `approvals` URL. The change takes effect after approval. A 409 signals a conflicting edit or idempotency key. Reload the record before sending a revised edit. A 400 reports invalid input. A 401 or 403 reports an authentication or permission failure.

## Preview

Post `{kind:"page"|"article"|"blog"|"section",id}` to `/content/preview` under the same admin prefix. The first successful response returns a relative `path` on the engine origin. Fetch it to read that document for fifteen minutes. A landing preview includes its current draft sections. A blog preview includes the titles of posts due for publication. Treat the path as a credential. An expired or unknown preview returns 404. Replaying the write returns its receipt. Issue a new preview for a fresh path.

Page and article field names follow the Shopify Admin inputs. Section fields follow [MetaobjectCreateInput](https://shopify.dev/docs/api/admin-graphql/latest/input-objects/MetaobjectCreateInput) and [MetaobjectUpdateInput](https://shopify.dev/docs/api/admin-graphql/latest/input-objects/MetaobjectUpdateInput).
