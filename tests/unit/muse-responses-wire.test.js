/**
 * Muse Spark (Meta Model API) is served by the Responses API. A model that only
 * declares `supportedFormats: ["openai-responses"]` must still be reachable by an
 * OpenAI-format client: the transport must follow the translated body's wire
 * format, otherwise the Responses body (`input`) is POSTed to the default Chat
 * Completions URL and Meta rejects it with `unknown parameter `input``.
 *
 * Second half of the same bug: thinking for the Responses wire must be nested as
 * reasoning.effort, not the Chat-shaped top-level reasoning_effort (Meta rejects
 * `unknown parameter `reasoning_effort``).
 *
 * Repro model: muse/muse-spark-1.3-contributor(xhigh)
 * Ref: https://github.com/decolua/9router/pull/3757
 */
import { describe, expect, it } from "vitest";

import { getModelTargetFormat, getModelSupportedFormats, getModelUpstreamId, PROVIDER_ID_TO_ALIAS } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

// Mirrors the transport selection in open-sse/handlers/chatCore.js so the
// invariant (body wire === endpoint wire) can be asserted without the full
// handler harness.
function selectTransport(provider, model, sourceFormat) {
  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport;
  const targetFormat = useTransport?.format || modelTargetFormat || null;
  return { targetFormat, useTransport };
}

describe("Muse Responses wire routing", () => {
  it("routes an OpenAI client to the Responses transport, matching the translated body", () => {
    const { targetFormat, useTransport } = selectTransport("muse", "muse-spark-1.3-contributor(xhigh)", FORMATS.OPENAI);
    expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.format).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.baseUrl).toBe("https://api.meta.ai/v1/responses");
  });

  it("keeps the upstream id after stripping only the thinking suffix", () => {
    expect(getModelTargetFormat("muse", "muse-spark-1.3-contributor(xhigh)")).toBe(FORMATS.OPENAI_RESPONSES);
    expect(getModelSupportedFormats("muse", "muse-spark-1.3-contributor(xhigh)")).toEqual([FORMATS.OPENAI_RESPONSES]);
    expect(getModelUpstreamId("muse", "muse-spark-1.3-contributor(xhigh)")).toBe("muse-spark-1.3-contributor(xhigh)");
  });

  it("lets a native Responses client stay on the Responses transport", () => {
    const { targetFormat, useTransport } = selectTransport("muse", "muse-spark-1.3-contributor(xhigh)", FORMATS.OPENAI_RESPONSES);
    expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.baseUrl).toBe("https://api.meta.ai/v1/responses");
  });
});

describe("Muse Responses thinking wire shape", () => {
  it("writes reasoning.effort (not top-level reasoning_effort) for the Responses wire", () => {
    const body = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-spark-1.3-contributor(xhigh)", body, "muse", { mode: "level", level: "xhigh" });
    expect(body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("clamps max to xhigh for the Responses wire", () => {
    const body = { input: [] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-spark-1.3", body, "muse", { mode: "level", level: "max" });
    expect(body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("keeps Chat Completions clients on the Chat wire (top-level reasoning_effort)", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    applyThinking(FORMATS.OPENAI, "muse-spark-1.3", body, "muse", { mode: "level", level: "high" });
    expect(body.reasoning_effort).toBe("high");
    expect(body.reasoning).toBeUndefined();
  });
});

describe("Muse Ember 1.1 specs, routing, thinking, and pricing", () => {
  it("routes OpenAI and Responses clients for muse-ember-1.1 to the Responses transport", () => {
    for (const sourceFormat of [FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES]) {
      const { targetFormat, useTransport } = selectTransport("muse", "muse-ember-1.1(max)", sourceFormat);
      expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
      expect(useTransport?.format).toBe(FORMATS.OPENAI_RESPONSES);
      expect(useTransport?.baseUrl).toBe("https://api.meta.ai/v1/responses");
    }
    expect(getModelTargetFormat("muse", "muse-ember-1.1")).toBe(FORMATS.OPENAI_RESPONSES);
    expect(getModelSupportedFormats("muse", "muse-ember-1.1")).toEqual([FORMATS.OPENAI_RESPONSES]);
  });

  it("reports 1M context, 512K max output, full multimodal input, and non-disableable reasoning", () => {
    for (const id of ["muse-ember-1.1", "muse-ember-1.1(max)"]) {
      const caps = getCapabilitiesForModel("muse", id);
      expect(caps.contextWindow).toBe(1048576);
      expect(caps.maxOutput).toBe(524288);
      expect(caps.vision).toBe(true);
      expect(caps.pdf).toBe(true);
      expect(caps.audioInput).toBe(true);
      expect(caps.videoInput).toBe(true);
      expect(caps.reasoning).toBe(true);
      expect(caps.thinkingFormat).toBe("openai");
      expect(caps.thinkingCanDisable).toBe(false);
    }
  });

  it("advertises minimal..max thinking levels (without none) without affecting muse-spark", () => {
    expect(getThinkingLevels("muse", "muse-ember-1.1")).toEqual([
      "minimal", "low", "medium", "high", "xhigh", "max",
    ]);
    expect(getThinkingLevels("muse", "muse-ember-1.1(max)")).toEqual([
      "minimal", "low", "medium", "high", "xhigh", "max",
    ]);
    expect(getThinkingLevels("muse", "muse-spark-1.3")).not.toContain("max");
    expect(getThinkingLevels("muse", "muse-spark-1.3-contributor")).not.toContain("max");
  });

  it("passes max effort through on Responses and Chat wires and clamps none to minimal", () => {
    const respMax = { input: [] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-ember-1.1", respMax, "muse", { mode: "level", level: "max" });
    expect(respMax.reasoning).toEqual({ effort: "max", summary: "auto" });
    expect(respMax.reasoning_effort).toBeUndefined();

    const respSuffix = { input: [] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-ember-1.1(max)", respSuffix, "muse");
    expect(respSuffix.reasoning).toEqual({ effort: "max", summary: "auto" });
    expect(respSuffix.reasoning_effort).toBeUndefined();

    const respNone = { input: [] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-ember-1.1", respNone, "muse", { mode: "none" });
    expect(respNone.reasoning).toEqual({ effort: "minimal", summary: "auto" });

    const chatMax = { messages: [{ role: "user", content: "hi" }] };
    applyThinking(FORMATS.OPENAI, "muse-ember-1.1", chatMax, "muse", { mode: "level", level: "max" });
    expect(chatMax.reasoning_effort).toBe("max");
    expect(chatMax.reasoning).toBeUndefined();

    const chatNone = { messages: [{ role: "user", content: "hi" }] };
    applyThinking(FORMATS.OPENAI, "muse-ember-1.1", chatNone, "muse", { mode: "none" });
    expect(chatNone.reasoning_effort).toBe("minimal");
  });

  it("resolves official Meta Model API pricing for muse-ember-1.1", () => {
    expect(getPricingForModel("muse", "muse-ember-1.1")).toEqual({
      input: 0.07,
      output: 0.35,
      cached: 0.002,
      reasoning: 0.35,
      cache_creation: 0,
    });
  });
});
