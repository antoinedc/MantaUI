// agentModelNames.mjs — an agent is written for ANY model: what the Architect writes as an agent's instructions, its project brief or a skill
// it authored never names a model (the agent's own `model` setting in its profile is the user's, and is not looked at here).
//
// A deterministic, deliberately small rule (pure, no model call). Text is refused when it holds
//   A. a provider-qualified model id            `anthropic/claude-sonnet-5-5`, `openai/gpt-5`, `google/gemini-2.5-pro`
//   B. a versioned model id, anywhere           `gpt-5`, `claude-opus-4-1`, `gemini-2.5-pro`, `llama-3.1-70b`
//   C. a model family named as the thing to use  `use Opus for refactors`, `run on Sonnet`, `prefer Haiku`, `ask Gemini`
//   D. a model-selection statement in ordinary wording: a family next to the word "model" as the choice (`Default model: Opus`,
//      `the model to use is Haiku`, `the Opus model`), or declared the preferred / default / best one (`Sonnet is the preferred model`)
// and passes everything else: a family named in passing (`Anthropic's research`, `Claude Code reads CLAUDE.md`), a repository
// (`openai/openai-agents-python`), or a word that is only also a model name (`a sonnet is a poem`). The cheapest rule that catches
// "use model X" without a model name list to keep current; the price is a rare false positive, which the refusal sentence lets the
// Architect reword.
//
// Not applied: evidence quotes (they are not instructions), the agent's `model` field, and the text of a skill COPIED from upstream or
// adopted from one installed on the box (that is the upstream's wording, not something the Architect wrote).

const PROVIDERS = "anthropic|openai|google|x-ai|xai|mistralai|mistral|deepseek|meta-llama|cohere|openrouter|opencode|amazon|azure|bedrock|vertex|groq";
const FAMILIES = "claude|opus|sonnet|haiku|gpt|chatgpt|gemini|grok|llama|mixtral|mistral|deepseek|qwen";
const VERSIONED_FAMILIES = "claude|gpt|gemini|grok|llama|mixtral|mistral|deepseek|qwen";
const VERBS = "use|using|switch(?:ing)? to|run(?:ning)? (?:on|with)|prefer|default(?:ing)? to|call|ask|delegate(?:s)? to|route(?:s)? to|hand(?:s)? off to|pick|choose|select|rely on|stick with";

// A. `provider/id` where the id has a digit or names a family (so a repository like openai/openai-agents-python is not a model)
const PROVIDER_ID = new RegExp(`(?<![\\w/.-])(?:${PROVIDERS})\\/(?=[a-z0-9._:-]*(?:\\d|${FAMILIES}))[a-z0-9][a-z0-9._:-]*`, "i");
// B. a family, up to three name words (opus, pro, flash…) and a version number
const VERSIONED_ID = new RegExp(`(?<![\\w-])(?:${VERSIONED_FAMILIES})(?:[- ]?[a-z]{2,12}){0,3}[- ]?\\d[\\w.-]*`, "i");
// C. an instruction verb, then a family (not Claude Code, the tool)
const USE_FAMILY = new RegExp(`(?<![\\w-])(?:${VERBS})\\s+(?:the\\s+)?(?:${FAMILIES})(?![\\w-])(?!\\s+code\\b)`, "i");

// D. "model" then a colon / "is" / "should be" / "to use is" and a family; or a family declared the preferred one; or "<family> model"
const MODEL_CHOICE = new RegExp(`(?<![\\w-])models?\\s*(?:to use|choice)?\\s*(?:[:=]|-|–|is|are|should be|must be)\\s*(?:the\\s+)?(?:${FAMILIES})(?![\\w-])(?!\\s+code\\b)`, "i");
const FAMILY_PREFERRED = new RegExp(`(?<![\\w-])(?:${FAMILIES})(?![\\w-])(?!\\s+code\\b)\\s+(?:is|are|should be)\\s+(?:the\\s+|our\\s+|your\\s+)?(?:preferred|default|recommended|best|chosen|primary|right|ideal)\\b`, "i");
const FAMILY_MODEL = /(?<![\w-])(?:opus|sonnet|haiku|gpt|chatgpt|gemini|grok|llama|mixtral|deepseek|qwen)\s+model\b/i;

/** The first model name in `text` as it was found (a short string), or null. */
export function modelNameIn(text) {
  const t = String(text ?? "");
  for (const re of [PROVIDER_ID, VERSIONED_ID, USE_FAMILY, MODEL_CHOICE, FAMILY_PREFERRED, FAMILY_MODEL]) {
    const m = re.exec(t);
    if (m) return m[0].trim().replace(/\s+/g, " ").slice(0, 60);
  }
  return null;
}

const sentence = (found, where) =>
  `${where} names a model ("${found}"). An agent works with whichever model it is given — its model is a setting of its own, not something its instructions choose; take the model out of ${where === "The instructions" ? "the instructions" : where === "The project brief" ? "the brief" : "that file"} and say what to do in terms of the task instead`;

/**
 * `modelNamedIn({ instructions, brief, skills })` → a sentence (the refusal) or null. `skills`: the checked skill ops; only a file with
 * origin "written" is looked at (a copied file is upstream's text; an adopted installed skill carries no files here).
 */
export function modelNamedIn({ instructions, brief, skills = [] } = {}) {
  if (typeof instructions === "string") {
    const found = modelNameIn(instructions);
    if (found) return sentence(found, "The instructions");
  }
  if (typeof brief === "string") {
    const found = modelNameIn(brief);
    if (found) return sentence(found, "The project brief");
  }
  for (const op of Array.isArray(skills) ? skills : []) {
    for (const file of Array.isArray(op?.files) ? op.files : []) {
      if (file?.origin !== "written" || typeof file.content !== "string") continue;
      const found = modelNameIn(file.content);
      if (found) return sentence(found, `Skill ${op.name}, ${file.path},`);
    }
  }
  return null;
}
