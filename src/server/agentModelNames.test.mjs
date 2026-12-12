// The rule that keeps model names out of what the Architect writes for an agent (src/server/agentModelNames.mjs): pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { modelNameIn, modelNamedIn } from "./agentModelNames.mjs";

test("caught: provider-qualified ids, versioned ids, and a family named as the thing to use", () => {
  for (const [text, found] of [
    ["Use anthropic/claude-sonnet-5-5 for hard problems", "anthropic/claude-sonnet-5-5"],
    ["Default to openai/gpt-5.", "openai/gpt-5"],
    ["Ask google/gemini-2.5-pro", "google/gemini-2.5-pro"],
    ["openrouter/qwen3-coder is the reviewer", "openrouter/qwen3-coder"],
    ["Switch to gpt-5 when stuck", "gpt-5"],
    ["Escalate to GPT-4o", "GPT-4o"],
    ["claude-opus-4-1 reviews the diff", "claude-opus-4-1"],
    ["llama-3.1-70b is cheap", "llama-3.1-70b"],
    ["Use Opus for refactors", "Use Opus"],
    ["run on Sonnet", "run on Sonnet"],
    ["Prefer Haiku for small edits", "Prefer Haiku"],
    ["Delegate to Gemini for images", "Delegate to Gemini"],
    // model-selection statements in ordinary wording (the reviewer's measured misses)
    ["Default model: Opus", "model: Opus"],
    ["For difficult reviews, Sonnet is the preferred model.", "Sonnet is the preferred"],
    ["The model to use is Haiku.", "model to use is Haiku"],
    ["Model = Sonnet", "Model = Sonnet"],
    ["Opus is the default.", "Opus is the default"],
    ["Run it with the Opus model.", "Opus model"],
    ["Your model should be Gemini for this.", "model should be Gemini"],
  ]) {
    assert.ok(modelNameIn(text)?.toLowerCase().includes(found.toLowerCase()), `${text} → ${modelNameIn(text)}`);
  }
});

test("passed: a family named in passing, a repository, a word that is only also a model name, a model-free text", () => {
  for (const text of [
    "Claude Code reads CLAUDE.md files; follow them.",
    "Use Claude Code to run the tests.",
    "Anthropic's research found short rules work better.",
    "Look at openai/openai-agents-python for the pattern.",
    "A sonnet is a poem of fourteen lines; an opus is a long work.",
    "Use neither word in names.",
    "The user may have picked any model; don't say which one you are.",
    "Write the test first. Then the code. Report every choice you had to make.",
    "gpt-style prompts are not needed here",
    // incidental mentions: a sentence about a source, a copied skill's passing mention
    "The source compares Opus and Sonnet on code review tasks; its numbers are in the table.",
    "Claude Code can switch model with the /model command; nothing here depends on it.",
    "Anthropic's post on models says to keep rules short.",
    "Pick a default branch name that matches the repository's own.",
    "",
  ]) {
    assert.equal(modelNameIn(text), null, text);
  }
});

test("modelNamedIn looks at instructions, the brief and the skill files the Architect wrote — not at copied files", () => {
  assert.match(modelNamedIn({ instructions: "Use Opus." }), /The instructions names a model \("Use Opus"\)/);
  assert.match(modelNamedIn({ brief: "Use openai/gpt-5." }), /The project brief names a model/);
  assert.match(modelNamedIn({ skills: [{ name: "tdd", files: [{ path: "SKILL.md", content: "Use gpt-5.", origin: "written" }] }] }), /Skill tdd, SKILL\.md, names a model/);
  assert.equal(modelNamedIn({ skills: [{ name: "tdd", files: [{ path: "SKILL.md", content: "Use gpt-5.", origin: "copied", sourceId: "src_a" }] }] }), null);
  assert.equal(modelNamedIn({ instructions: "You write code." }), null);
  assert.equal(modelNamedIn({}), null);
  assert.equal(modelNamedIn(), null);
});
