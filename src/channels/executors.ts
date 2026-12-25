import type { Write } from "../content/executors.ts";
import { object } from "../admin/input.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { createChannel, parseChannelCreate, parseChannelUpdate, parseProductChannels, parsePublicationInput, setProductChannels, setPublications, updateChannel } from "./channels.ts";

const body = (p: Params) => object(p.body ?? {}, "body");

export function channelExecutors(write: Write): Executors {
  return {
    "cm.channel.create": write(201, (tx, org, p) => createChannel(tx, org, parseChannelCreate(body(p)))),
    "cm.channel.update": write(200, (tx, org, p) => updateChannel(tx, org, p.id as string, parseChannelUpdate(body(p)))),
    // One action for both shapes: a channel's batch of products or collections, or one product's channel matrix.
    "cm.channel.publish": write(200, async (tx, org, p) => typeof p.productId === "string"
      ? setProductChannels(tx, org, p.productId, parseProductChannels(body(p)))
      : setPublications(tx, org, p.id as string, parsePublicationInput(body(p)))),
  };
}
