// Settings → Background work → Provider order in the demo: a small in-memory box, so a move behaves like a move (the list keeps what it was
// sent and the models below follow it). Providers, models and state are made up.

import type { HiddenWorkRow, ProviderOrderList, ProviderOrderRow, ProviderOrderSaveResult } from "../../shared/types.js";

const PROVIDERS: ProviderOrderRow[] = [
  { id: "anthropic", name: "Claude", billing: "subscription", state: "ready" },
  { id: "openai", name: "ChatGPT", billing: "subscription", state: "ready" },
  { id: "opencode-go", name: "OpenCode Go", billing: "subscription", state: "ready" },
  { id: "openrouter", name: "OpenRouter", billing: "pay-per-token", state: "ready" },
];

type Strength = HiddenWorkRow["strength"];
const MODELS: Record<string, Partial<Record<Strength, string>>> = {
  anthropic: { light: "Haiku 5.5", standard: "Sonnet 5.5", strong: "Opus 5.6" },
  openai: { light: "GPT-6.3 mini", standard: "GPT-6.3", strong: "GPT-6.3 pro" },
  "opencode-go": { light: "DeepSeek V4 Flash", standard: "GLM-5.2" },
  openrouter: { light: "Gemini 3 Flash", strong: "Gemini 3 Pro" },
};

const JOBS: [string, string, Strength][] = [
  ["notes", "Learning from finished work", "light"],
  ["curation", "Tidying project notes", "standard"],
  ["rules", "Writing rules and skills", "strong"],
  ["agent-checks", "Checking changes to agents", "strong"],
  ["rule-checks", "Checking learned preferences", "standard"],
  ["grading", "Grading test runs", "standard"],
  ["outside", "Checking what a failed task already did", "standard"],
];

export function createDemoProviderOrderApi() {
  let providers = PROVIDERS;
  let custom = false;
  let version = 1;

  const work = (): HiddenWorkRow[] =>
    JOBS.map(([id, name, strength]) => {
      // every strength is offered by one of the first two providers, so there is always a model
      const at = providers.findIndex((p) => MODELS[p.id][strength]);
      const { id: providerID } = providers[at];
      const model = MODELS[providerID][strength]!;
      return {
        id,
        name,
        strength,
        model: { key: `${providerID}/${model}`, name: model, providerID },
        passedOver: providers.slice(0, at).map((p) => ({ providerID: p.id, reason: "not-strong-enough" as const })),
      };
    });

  return {
    providersOrderList(): Promise<ProviderOrderList> {
      return Promise.resolve({ providers, work: work(), custom, version: String(version) });
    },
    providersOrderSave({ order }: { order: string[]; version?: string }): Promise<ProviderOrderSaveResult> {
      providers = order.map((id) => providers.find((p) => p.id === id)!);
      custom = true;
      version += 1;
      return Promise.resolve({ ok: true, version: String(version) });
    },
  };
}
