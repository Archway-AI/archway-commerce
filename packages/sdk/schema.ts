export type SchemaType = "object" | "array" | "string" | "integer" | "number" | "boolean" | "null";

export type Schema = {
  type?: SchemaType | SchemaType[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  enum?: (string | number | boolean | null)[];
  minimum?: number;
  maximum?: number;
  format?: string;
  /** A value emptied on webhook deliveries without personal data. */
  "x-personal"?: true;
};
