import { object, UserError } from "../admin/input.ts";

export type FunctionUi = {
  enableCreate: boolean;
  paths: { create: string; details: string };
};

export type FunctionUiInput = {
  enableCreate?: boolean;
  paths?: Partial<FunctionUi["paths"]>;
};

function settings(value: unknown, field: string, keys: string[]) {
  const input = object(value, field);
  for (const key of Object.keys(input)) {
    if (!keys.includes(key)) {
      throw new UserError(400, field + "." + key + " is not supported", { field: [...field.split("."), key] });
    }
  }
  return input;
}

function route(value: unknown, name: "create" | "details"): string {
  if (value === undefined) return "/";
  const field = "ui.paths." + name;
  const invalid = () => new UserError(400, field + " must be a path rooted at / inside the app", { field });
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("//") || /[\s\\#]|%2f/i.test(value)) {
    throw invalid();
  }
  // Reject encoded traversal, controls and second decoding. Preserve the original
  // path for App Bridge, which substitutes the literal owner token in details.
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw invalid();
  }
  if (/[\u0000-\u001f\u007f-\u009f\\#%]/.test(decoded) || /(?:^|\/)\.{1,2}(?:\/|\?|$)/.test(decoded)) {
    throw invalid();
  }
  if (name === "create" && decoded.includes(":id")) {
    throw new UserError(400, field + " cannot contain :id before an owner exists", { field });
  }
  if (decoded.split(":id").length !== value.split(":id").length) {
    throw new UserError(400, field + " must use a literal :id placeholder", { field });
  }
  return value;
}

export function functionUi(value: unknown): FunctionUi {
  const ui = settings(value === undefined ? {} : value, "ui", ["enableCreate", "paths"]);
  const paths = settings(ui.paths === undefined ? {} : ui.paths, "ui.paths", ["create", "details"]);
  if (ui.enableCreate !== undefined && typeof ui.enableCreate !== "boolean") {
    throw new UserError(400, "ui.enableCreate must be true or false", { field: "ui.enableCreate" });
  }
  return {
    enableCreate: ui.enableCreate ?? true,
    paths: { create: route(paths.create, "create"), details: route(paths.details, "details") },
  };
}

export function functionMetadata(input: Record<string, unknown>) {
  const description = input.description ?? null;
  if (description !== null && (typeof description !== "string" || description.includes("\0") || !description.trim())) {
    throw new UserError(400, "description must be non-empty text", { field: "description" });
  }
  return { description, ui: functionUi(input.ui) };
}
