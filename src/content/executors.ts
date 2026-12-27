// What each content action does when governance lets it run (src/governance/executors.ts hands this file the same one-transaction write wrapper
// the catalog executors use). Each executor reads its plain-JSON parameters and validates them again with the parsers the planners in
// routes.ts used, so a stored request cannot carry what the route would have refused.
import { sql } from "drizzle-orm";
import { object } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import type { Actor, Params } from "../governance/port.ts";
import type { ExecResult, Executor, Executors } from "../governance/run.ts";
import { resyncCollections, ruleSetOf, setCollectionRules } from "../catalog/collection-rules.ts";
import { addDefaultFilters, expectedDigestOf, replaceFilters } from "../catalog/filters.ts";
import {
  brandInput, createFile, createMetafieldDefinition, createMetaobject, createMetaobjectDefinition, deleteFile, deleteMetafieldDefinition, deleteMetafields, deleteMetaobject,
  deleteMetaobjectDefinition, fileInput, governedMetafieldInputs, setDefinitionPinned, metafieldDefinitionInput, metaobjectDefinitionInput, metaobjectInput, restDeleteMetafieldInputs, setBrand, setMetafields, updateMetafieldDefinition,
  updateMetaobject, updateMetaobjectDefinition, upsertMetaobject,
} from "./data.ts";
import { manageFiles } from "./file-batches.ts";
import { sectionExecutors } from "./sections/executors.ts";
import { articleInput, blogInput, createArticle, createBlog, deleteArticle, deleteBlog, deletePage, deleteTarget, updateArticle, updateBlog } from "./editorial.ts";
import { policyInput, setPolicy } from "./blog.ts";
import { createMenu, deleteMenu, menuInput, updateMenu } from "./menus.ts";
import { bulkDeleteRedirects, createRedirect, deleteRedirect, redirectInput, updateRedirect } from "./redirects.ts";

/** The catalog executors' write wrapper: one transaction, then the webhooks it queued are sent in the background. `requestId` is the governance request that runs it, for an action that must tell its own rows apart on a replay. */
export type Write = <Result>(
  status: 200 | 201,
  run: (tx: Tx, orgId: string, p: Params, requestId: string, requester: Actor) => Promise<Result>,
  project?: (value: Result) => Pick<ExecResult, "body" | "once">,
) => Executor;

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;
// GraphQL supplies the owner whose scope was checked. Older native requests have no owner in their parameters.
const definitionOwner = (p: Params) => body(p).ownerType as string | undefined;

/** Standalone metafield writes also announce a change to their location. Inline location writes queue their own event. */
async function notifyLocations(tx: Tx, orgId: string, fields: { ownerType: string; ownerId: string }[]) {
  const ids = fields.filter(field => field.ownerType === "LOCATION").map(field => field.ownerId);
  if (ids.length) await tx.execute(sql`
    insert into base.cm__outbox (org_id, id, topic, payload)
    select org_id, gen_random_uuid(), 'locations/update', jsonb_build_object(
      'id', id, 'name', name, 'active', active, 'address', address, 'fulfillsOnlineOrders', fulfills_online_orders)
    from base.cm__locations where org_id = ${orgId} and id = any(${sql.param(ids)}::uuid[])`);
}

export function contentExecutors(write: Write): Executors {
  const blogEdit = write(200, (tx, org, p) => updateBlog(tx, org, text(p, "id"), version(p), body(p)));
  const articleEdit = write(200, (tx, org, p) => updateArticle(tx, org, text(p, "id"), version(p), body(p)));
  return {
    "cm.blog.create": write(201, (tx, org, p) => createBlog(tx, org, blogInput(body(p)))),
    "cm.article.create": write(201, (tx, org, p) => createArticle(tx, org, articleInput(body(p)))),
    "cm.blog.update": blogEdit,
    "cm.blog.publish": blogEdit,
    "cm.blog.unpublish": blogEdit,
    "cm.blog.delete": write(200, (tx, org, p) => deleteBlog(tx, org, text(p, "id"), version(p), deleteTarget(body(p)))),
    "cm.article.update": articleEdit,
    "cm.article.publish": articleEdit,
    "cm.article.unpublish": articleEdit,
    "cm.article.delete": write(200, (tx, org, p) => deleteArticle(tx, org, text(p, "id"), version(p), deleteTarget(body(p)))),
    "cm.page.delete": write(200, (tx, org, p) => deletePage(tx, org, text(p, "id"), version(p), deleteTarget(body(p)))),
    "cm.policy.set": write(200, (tx, org, p) => setPolicy(tx, org, policyInput(body(p)))),
    "cm.menu.create": write(201, (tx, org, p) => createMenu(tx, org, menuInput(body(p)))),
    "cm.menu.update": write(200, (tx, org, p) => updateMenu(tx, org, text(p, "id"), version(p), menuInput(body(p)))),
    "cm.menu.delete": write(200, (tx, org, p) => deleteMenu(tx, org, text(p, "id"), version(p))),

    "cm.redirect.create": write(201, (tx, org, p) => createRedirect(tx, org, redirectInput(body(p)))),
    "cm.redirect.update": write(200, (tx, org, p) => updateRedirect(tx, org, text(p, "id"), version(p), redirectInput(body(p)))),
    "cm.redirect.bulk_delete": write(200, (tx, org, p, _request, actor) => bulkDeleteRedirects(tx, org, body(p).targets, actor)),
    "cm.redirect.delete": write(200, (tx, org, p) => deleteRedirect(tx, org, text(p, "id"), version(p))),

    "cm.metafield_definition.create": write(201, (tx, org, p) => createMetafieldDefinition(tx, org, metafieldDefinitionInput(body(p)))),
    "cm.metafield_definition.update": write(200, (tx, org, p) => updateMetafieldDefinition(tx, org, text(p, "id"), version(p), metafieldDefinitionInput(body(p)), definitionOwner(p))),
    "cm.metafield_definition.delete": write(200, (tx, org, p) => deleteMetafieldDefinition(tx, org, text(p, "id"), version(p), p.deleteValues === true, definitionOwner(p))),
    "cm.metafield_definition.pin": write(200, (tx, org, p) => setDefinitionPinned(tx, org, text(p, "id"), version(p), true, definitionOwner(p))),
    "cm.metafield_definition.unpin": write(200, (tx, org, p) => setDefinitionPinned(tx, org, text(p, "id"), version(p), false, definitionOwner(p))),
    "cm.metafield.set": write(200, async (tx, org, p) => {
      // The governed endpoint writes merchant data. Recheck definition ownership
      // after locking the keys, including when an approval resumes a saved request.
      const result = await setMetafields(tx, org, governedMetafieldInputs(org, body(p)), true);
      await notifyLocations(tx, org, result.metafields);
      return result;
    }, (result) => {
      // Order and customer values are shown to the caller once and never stored with the request's result (order-metafield-values.ts).
      if (!result.metafields.some((m) => m.ownerType === "ORDER" || m.ownerType === "CUSTOMER")) return { body: result };
      return {
        body: {
          metafields: result.metafields.map((m) =>
            m.ownerType === "ORDER" || m.ownerType === "CUSTOMER" ? { ...m, value: null, valueLength: m.value.length } : m,
          ),
        },
        once: result,
      };
    }),
    "cm.metafield.delete": write(200, async (tx, org, p) => {
      const result = await deleteMetafields(tx, org, restDeleteMetafieldInputs(body(p)), true);
      await notifyLocations(tx, org, result.deleted);
      return result;
    }),

    "cm.metaobject_definition.create": write(201, (tx, org, p) => createMetaobjectDefinition(tx, org, metaobjectDefinitionInput(body(p)))),
    "cm.metaobject_definition.update": write(200, (tx, org, p) => updateMetaobjectDefinition(tx, org, text(p, "id"), version(p), metaobjectDefinitionInput(body(p)))),
    "cm.metaobject_definition.delete": write(200, (tx, org, p) => deleteMetaobjectDefinition(tx, org, text(p, "id"), version(p))),
    "cm.metaobject.create": write(201, (tx, org, p) => createMetaobject(tx, org, metaobjectInput(body(p)))),
    "cm.metaobject.update": write(200, (tx, org, p) => updateMetaobject(tx, org, text(p, "id"), version(p), metaobjectInput(body(p)))),
    "cm.metaobject.upsert": write(200, (tx, org, p) => upsertMetaobject(tx, org, metaobjectInput(body(p)))),
    "cm.metaobject.delete": write(200, (tx, org, p) => deleteMetaobject(tx, org, text(p, "id"), version(p))),

    "cm.file.batch": write(200, (tx, org, p) => manageFiles(tx, org, body(p))),
    "cm.file.create": write(201, (tx, org, p) => createFile(tx, org, fileInput(body(p)))),
    "cm.file.delete": write(200, (tx, org, p) => deleteFile(tx, org, text(p, "id"))),
    "cm.brand.set": write(200, (tx, org, p) => setBrand(tx, org, brandInput(body(p)))),

    "cm.collection.set_rules": write(200, (tx, org, p) => setCollectionRules(tx, org, text(p, "id"), version(p), ruleSetOf(p))),
    "cm.collection.resync": write(200, (tx, org) => resyncCollections(tx, org)),
    ...sectionExecutors(write),
    "cm.filter.configure": write(200, async (tx, org, p) => (p.defaults === true ? addDefaultFilters(tx, org, expectedDigestOf(p.expectedDigest)) : replaceFilters(tx, org, body(p), expectedDigestOf(p.expectedDigest)))),
  };
}
