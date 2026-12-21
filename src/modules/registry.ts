import { ModuleError } from "../../packages/sdk/index.ts";
import type { ModulePrivacy, ModuleAction, ModuleRead, ModuleSubscription } from "../../packages/sdk/index.ts";
import type { TopicDef } from "../events/catalogue.ts";
import { installedModules } from "./installed.ts";

type InstalledModule = (typeof installedModules)[number];
type ActionOf<Module> = Module extends InstalledModule ? `cm.${Module["name"]}.${keyof Module["actions"] & string}` : never;
type ModuleActionName = ActionOf<InstalledModule>;
type RegisteredAction = ModuleAction & { module: string; path: string };
type RegisteredSubscription = Omit<ModuleSubscription, "action"> & { module: string; name: string; action: ModuleActionName };

const namePattern = /^[a-z][a-z_]{0,39}$/;
function checkName(name: string) {
  if (!namePattern.test(name)) throw new Error(`Invalid module name, action, event or subscription: ${name}`);
}

/** The request is stored for replay and shown in approval responses, so a field the action does not declare is refused, not kept. */
function declaredOnly(definition: ModuleAction): ModuleAction["parse"] {
  const declared = Object.keys(definition.params.properties ?? {});
  return input => {
    if (input && typeof input === "object" && !Array.isArray(input)) {
      const extra = Object.keys(input).filter(key => !declared.includes(key));
      if (extra.length) throw new ModuleError(400, [extra[0]], `Unexpected field: ${extra.join(", ")}`, "INVALID");
    }
    return definition.parse(input);
  };
}

const actions: [ModuleActionName, RegisteredAction][] = [];
const reads: (ModuleRead & { path: string; module: string })[] = [];
const subscriptions: RegisteredSubscription[] = [];
const topics: Record<`${string}/${string}`, TopicDef> = {};
const names = new Set<string>();
const privacy: (ModulePrivacy & { module: string })[] = [];

for (const module of installedModules) {
  checkName(module.name);
  if (names.has(module.name)) throw new Error(`Duplicate module: ${module.name}`);
  names.add(module.name);
  const actionName = (verb: string) => `cm.${module.name}.${verb}` as ModuleActionName;
  const prefix = `/modules/${module.name}/`;
  for (const [verb, definition] of Object.entries(module.actions)) {
    checkName(verb);
    actions.push([actionName(verb), { ...definition, parse: declaredOnly(definition), module: module.name, path: `${prefix}${verb}` }]);
  }
  if (module.privacy) privacy.push({ ...module.privacy, module: module.name });
  for (const [path, read] of Object.entries(module.reads ?? {})) {
    if (!path.split("/").every(part => namePattern.test(part))) throw new Error(`Invalid module read path: ${prefix}${path}`);
    reads.push({ ...read, module: module.name, path: `${prefix}${path}` });
  }
  for (const [name, subscription] of Object.entries(module.subscriptions ?? {})) {
    checkName(name);
    if (!Object.hasOwn(module.actions, subscription.action)) throw new Error(`Unknown action for ${module.name}/${name}: ${subscription.action}`);
    subscriptions.push({ ...subscription, module: module.name, name, action: actionName(subscription.action) });
  }
  for (const [verb, event] of Object.entries(module.events ?? {})) {
    checkName(verb);
    if (event.emittedBy.some(action => !Object.hasOwn(module.actions, action))) throw new Error(`Unknown emitter for ${module.name}/${verb}`);
    topics[`${module.name}/${verb}`] = { ...event, emittedBy: event.emittedBy.map(actionName), status: "emitted" };
  }
}

export const moduleActions = Object.fromEntries(actions) as Record<ModuleActionName, RegisteredAction>;
export const moduleReads = reads;
export const moduleSubscriptions = subscriptions;
export const moduleTopics = topics;
export const modulePrivacy = privacy;
