import { createHash } from "node:crypto";
import type { SQL } from "drizzle-orm";
import type { Schema } from "./schema.ts";

export type { Schema } from "./schema.ts";

type Level = 0 | 1 | 2 | 3;
type Params = Record<string, unknown>;

export type ModuleReadContext = {
  orgId: string;
  query<Row extends Record<string, unknown>>(statement: SQL): Promise<Row[]>;
};

export type ModuleActionContext = ModuleReadContext & {
  requestId: string;
  emit(verb: string, payload: Params): Promise<void>;
};

type ActionSpec = {
  level: Level;
  movesMoney: boolean;
  summary: string;
  params: Schema;
  status?: 200 | 201;
};

export type ModuleAction = ActionSpec & {
  parse(input: unknown): Params;
  execute(context: ModuleActionContext, input: unknown): Promise<Params>;
};

export function defineAction<Input extends Params>(definition: ActionSpec & {
  parse(input: unknown): Input;
  execute(context: ModuleActionContext, input: NoInfer<Input>): Promise<Params>;
}): ModuleAction {
  return { ...definition, execute: (context, input) => definition.execute(context, definition.parse(input)) };
}

export type ModuleEvent<Topic extends string = string> = {
  id: string;
  orgId: string;
  topic: Topic;
  payload: unknown;
};

export type ModuleSubscription<Action extends string = string> = {
  topic: `${string}/${string}`;
  action: Action;
  input(event: ModuleEvent): Params | null;
};

/** Runs inside the core privacy transaction. `customerId` is the customer's internal id; the context is scoped to one shop. */
export type ModulePrivacyContext = ModuleReadContext & { customerId: string };

/** What a module holds about a person: `export` is added to their data request, `redact` runs in the same transaction as the core redaction. */
export type ModulePrivacy = {
  export(context: ModulePrivacyContext): Promise<unknown>;
  redact(context: ModulePrivacyContext): Promise<void>;
};

export type ModuleRead = {
  summary: string;
  /** The query parameters the read takes, as an object schema. The operator manifest shows it so an agent can call the read. */
  query?: Schema;
  read(context: ModuleReadContext, query: Readonly<Record<string, string>>): Promise<unknown>;
};

type ModuleDefinition<Name extends string, Actions extends Record<string, ModuleAction>> = {
  name: Name;
  actions: Actions;
  migrations?: URL;
  subscriptions?: Record<string, ModuleSubscription<keyof NoInfer<Actions> & string>>;
  reads?: Record<string, ModuleRead>;
  privacy?: ModulePrivacy;
  events?: Record<string, { description: string; payload: Schema; emittedBy: readonly (keyof NoInfer<Actions> & string)[] }>;
};

export function defineModule<const Name extends string, const Actions extends Record<string, ModuleAction>>(
  definition: ModuleDefinition<Name, Actions>,
): ModuleDefinition<Name, Actions> {
  return definition;
}

const moduleError = Symbol.for("@archway/commerce-sdk/ModuleError");

export class ModuleError extends Error {
  readonly [moduleError] = true;
  readonly status: 400 | 404 | 409;
  readonly field: string[];
  readonly code: string;

  constructor(status: ModuleError["status"], field: string[], message: string, code: string) {
    super(message);
    this.status = status;
    this.field = field;
    this.code = code;
  }

  static is(error: unknown): error is ModuleError {
    return error instanceof Error && moduleError in error && error[moduleError] === true;
  }
}

export function eventIdempotencyKey(module: string, subscription: string, event: Pick<ModuleEvent, "orgId" | "id">): string {
  const identity = JSON.stringify([module, subscription, event.orgId, event.id]);
  return `module-event:${createHash("sha256").update(identity).digest("hex")}`;
}
