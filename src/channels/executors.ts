import type { Write } from "../content/executors.ts";
import { object } from "../admin/input.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { createChannel, parseChannelCreate, parseChannelUpdate, parseProductChannels, parsePublicationInput, setProductChannels, setPublications, setResourceChannels, updateChannel } from "./channels.ts";

const body = (p: Params) => object(p.body ?? {}, "body");

export function channelExecutors(write: Write): Executors {
  return {
    "cm.channel.create": write(201, (tx, org, p) => createChannel(tx, org, parseChannelCreate(body(p)))),
    "cm.channel.update": write(200, (tx, org, p) => updateChannel(tx, org, p.id as string, parseChannelUpdate(body(p)))),
    "cm.channel.publish": write(200, async (tx, org, p) => {
      if (typeof p.productId === "string") return setProductChannels(tx, org, p.productId, parseProductChannels(body(p)));
      if (typeof p.collectionId === "string") return setResourceChannels(tx, org, "collection", p.collectionId, parseProductChannels(body(p)));
      return setPublications(tx, org, p.id as string, parsePublicationInput(body(p)));
    }),
  };
}
