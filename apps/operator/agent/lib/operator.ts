import { defineAgent, type EveLanguageModel } from "eve";

export function storeOperator(model: string | EveLanguageModel) {
  return defineAgent({ defaultTools: false, model });
}
