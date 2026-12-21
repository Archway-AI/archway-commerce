// Resources: what an agent should be able to read before it acts, fetched from the engine when asked (never cached, so a changed policy is seen at once).
//   archway://events/catalogue          every event topic with its payload schema
//   archway://events/{topic}            one topic (slashes as dots: products.update)
//   archway://shop/policies             the shop's policies (refund, shipping, privacy, terms)
//   archway://shop/policies/{kind}      one policy
//   archway://governance/actions        the action registry: level, moves_money, parameters
import type { Engine } from "./engine.ts";

export type Resource = { uri: string; name: string; description: string; mimeType: string };
type Topic = { topic: string; description: string };

const JSON_TYPE = "application/json";

export class ResourceNotFound extends Error {}

async function fetchJson(engine: Engine, path: string): Promise<any> {
  const a = await engine.call({ method: "GET", path });
  if (a.status !== 200) throw new ResourceNotFound(`the engine answered ${a.status} for ${path}`);
  return a.body;
}

export async function listResources(engine: Engine): Promise<Resource[]> {
  const catalogue = await fetchJson(engine, "/events/catalogue").catch(() => ({ topics: [] as Topic[] }));
  const policies = await fetchJson(engine, "/policies").catch(() => ({ policies: [] as { kind: string; title: string }[] }));
  return [
    { uri: "archway://events/catalogue", name: "Event catalogue", description: "Every event topic Archway Commerce emits, with the JSON Schema of its payload", mimeType: JSON_TYPE },
    ...(catalogue.topics as Topic[]).map((t) => ({ uri: `archway://events/${t.topic.replace("/", ".")}`, name: `Event ${t.topic}`, description: t.description, mimeType: JSON_TYPE })),
    { uri: "archway://shop/policies", name: "Shop policies", description: "The shop's refund, shipping, privacy and terms policies", mimeType: JSON_TYPE },
    ...(policies.policies as { kind: string; title: string }[]).map((p) => ({ uri: `archway://shop/policies/${p.kind}`, name: p.title, description: `The shop's ${p.kind.replaceAll("_", " ")} policy`, mimeType: JSON_TYPE })),
    { uri: "archway://governance/actions", name: "Governed actions", description: "Every action an agent can ask for: its default level, whether it moves money, and its parameters", mimeType: JSON_TYPE },
  ];
}

export async function readResource(engine: Engine, uri: string): Promise<{ uri: string; mimeType: string; text: string }> {
  const out = (body: unknown) => ({ uri, mimeType: JSON_TYPE, text: JSON.stringify(body, null, 2) });
  if (uri === "archway://events/catalogue") return out(await fetchJson(engine, "/events/catalogue"));
  if (uri === "archway://governance/actions") return out(await fetchJson(engine, "/manifest/actions"));
  if (uri === "archway://shop/policies") return out(await fetchJson(engine, "/policies"));
  const topic = /^archway:\/\/events\/([a-z_]+\.[a-z_]+)$/.exec(uri)?.[1];
  if (topic) {
    const found = ((await fetchJson(engine, "/events/catalogue")).topics as Topic[]).find((t) => t.topic === topic.replace(".", "/"));
    if (!found) throw new ResourceNotFound(`no event topic ${topic}`);
    return out(found);
  }
  const kind = /^archway:\/\/shop\/policies\/([a-z_]+)$/.exec(uri)?.[1];
  if (kind) {
    const found = ((await fetchJson(engine, "/policies")).policies as { kind: string }[]).find((p) => p.kind === kind);
    if (!found) throw new ResourceNotFound(`no policy ${kind}`);
    return out(found);
  }
  throw new ResourceNotFound(`unknown resource ${uri}`);
}
