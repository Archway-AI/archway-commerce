// Which deployment made a Stripe object. Local dev, a Vercel preview and production can share one Stripe account (the sandbox),
// and Stripe sends every event of the account to every webhook endpoint. Each Checkout Session and PaymentIntent therefore carries
// the environment and host that made it. A tag that names another one only marks an event as possibly not ours: the webhook then
// looks in its own database (src/webhooks/stripe.ts), processes the event when its checkout or order is there, and stores it as
// ignored when not. A tag never drops a paid session.
//
// The tag lives in Stripe metadata, so it comes back on session, payment intent and charge events alike.

export type EnvironmentTag = {
  /** `production`, `preview`, `local`, or whatever ARCHWAY_ENV says. */
  env: string;
  /** The host (with port) of this server's public URL. */
  host: string;
};

export const ENV_KEY = "archway_env";
export const HOST_KEY = "archway_host";

/** ARCHWAY_ENV when set, else what Vercel says (`production` or `preview`), else `local`. */
export function environmentName(env: NodeJS.ProcessEnv): string {
  const named = env.ARCHWAY_ENV?.trim();
  if (named) return named;
  if (env.VERCEL_ENV === "production") return "production";
  if (env.VERCEL_ENV === "preview") return "preview";
  return "local";
}

export const hostOf = (publicUrl: string): string => new URL(publicUrl).host.toLowerCase();

export const environmentTag = (env: NodeJS.ProcessEnv, publicUrl: string): EnvironmentTag => ({ env: environmentName(env), host: hostOf(publicUrl) });

/** The metadata every Checkout Session and PaymentIntent of this server carries. */
export const tagMetadata = (tag: EnvironmentTag): Record<string, string> => ({ [ENV_KEY]: tag.env, [HOST_KEY]: tag.host });

type Metadata = Record<string, string | undefined> | null | undefined;

/**
 * Why an object belongs to another environment or host, or null when it is ours or carries no tag at all.
 * Objects made before tagging existed have no tag and are treated as ours, as they always were.
 */
export function foreignTag(metadata: Metadata, here: EnvironmentTag): string | null {
  const env = metadata?.[ENV_KEY];
  if (env && env !== here.env) return `environment ${env} (this is ${here.env})`;
  const host = metadata?.[HOST_KEY];
  if (host && host.toLowerCase() !== here.host) return `host ${host} (this is ${here.host})`;
  return null;
}

/** Whether an object is tagged for this environment. Untagged objects are not: the reconcile script counts them apart. */
export const taggedFor = (metadata: Metadata, env: string, host?: string): boolean =>
  metadata?.[ENV_KEY] === env && (host === undefined || metadata?.[HOST_KEY]?.toLowerCase() === host.toLowerCase());
