/**
 * Antigravity <-> Muse Responses continuity:
 * - model-aware max_output ceiling (no generic 64K clamp for Muse models)
 * - tool-call id preservation + unique FIFO pairing
 * - response.incomplete finish mapping + reasoning_tokens usage
 * - MuseExecutor include/restore/capture of reasoning.encrypted_content
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { antigravityToOpenAIRequest } from "../../open-sse/translator/request/antigravity-to-openai.js";
import { openaiToAntigravityResponse } from "../../open-sse/translator/response/openai-to-antigravity.js";
import { openaiResponsesToOpenAIResponse } from "../../open-sse/translator/response/openai-responses.js";
import {
  storeMuseReasoning,
  restoreMuseReasoningInput,
  clearMuseReasoningStore,
} from "../../open-sse/services/museReasoningStore.js";
import { MuseExecutor } from "../../open-sse/executors/muse.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

const BINDING = { provider: "muse", model: "muse-spark-1.3-contributor(xhigh)", connectionId: "conn-a" };
const ENC = "enc_blob_123";

function antigravityBody(maxOutputTokens, contents = [], tools) {
  return {
    request: {
      generationConfig: { maxOutputTokens },
      contents,
      ...(tools ? { tools } : {}),
    },
  };
}

describe("antigravityToOpenAIRequest max output ceiling", () => {
  it("keeps 131072 for muse-spark-1.3-contributor instead of clamping to 64000", () => {
    const out = antigravityToOpenAIRequest(
      "muse-spark-1.3-contributor(xhigh)",
      antigravityBody(131072),
      true
    );
    expect(out.max_tokens).toBe(131072);
  });

  it("keeps 524288 for muse-ember-1.1(max) instead of clamping to 64000", () => {
    const out = antigravityToOpenAIRequest(
      "muse-ember-1.1(max)",
      antigravityBody(524288),
      true
    );
    expect(out.max_tokens).toBe(524288);
  });

  it("still clamps an oversized value to the model's own ceiling", () => {
    const out = antigravityToOpenAIRequest(
      "muse-spark-1.3-contributor(xhigh)",
      antigravityBody(999999, [], [{ functionDeclarations: [{ name: "search" }] }]),
      true
    );
    expect(out.max_tokens).toBe(131072);
  });
});

describe("tool-call id preservation and FIFO pairing", () => {
  it("preserves explicit functionCall ids through antigravity -> openai", () => {
    const out = antigravityToOpenAIRequest("muse-spark-1.3-contributor(xhigh)", {
      request: {
        contents: [
          {
            role: "model",
            parts: [
              { functionCall: { id: "call_alpha", name: "search", args: { q: "x" } } },
              { functionCall: { id: "call_beta", name: "search", args: { q: "y" } } },
            ],
          },
          {
            role: "user",
            parts: [
              { functionResponse: { id: "call_alpha", name: "search", response: { result: "A" } } },
              { functionResponse: { id: "call_beta", name: "search", response: { result: "B" } } },
            ],
          },
        ],
      },
    }, true);

    const calls = out.messages.find((m) => m.role === "assistant")?.tool_calls || [];
    expect(calls.map((c) => c.id)).toEqual(["call_alpha", "call_beta"]);
    const results = out.messages.filter((m) => m.role === "tool");
    expect(results.map((r) => r.tool_call_id)).toEqual(["call_alpha", "call_beta"]);
  });

  it("assigns unique FIFO ids when functionCall/functionResponse omit ids", () => {
    const out = antigravityToOpenAIRequest("muse-spark-1.3-contributor(xhigh)", {
      request: {
        contents: [
          {
            role: "model",
            parts: [
              { functionCall: { name: "search", args: { q: "x" } } },
              { functionCall: { name: "search", args: { q: "y" } } },
            ],
          },
          {
            role: "user",
            parts: [
              { functionResponse: { name: "search", response: { result: "A" } } },
              { functionResponse: { name: "search", response: { result: "B" } } },
            ],
          },
        ],
      },
    }, true);

    const calls = out.messages.find((m) => m.role === "assistant")?.tool_calls || [];
    expect(calls.map((c) => c.id)).toEqual(["call_search_1", "call_search_2"]);
    const results = out.messages.filter((m) => m.role === "tool");
    expect(results.map((r) => r.tool_call_id)).toEqual(["call_search_1", "call_search_2"]);
  });

  it("openaiToAntigravityResponse emits functionCall.id from the accumulated tool call", () => {
    const chunk = {
      id: "chatcmpl-1",
      model: "muse-spark-1.3-contributor",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_search_1",
                type: "function",
                function: { name: "search", arguments: "{\"q\":\"x\"}" },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
    const out = openaiToAntigravityResponse(chunk, {});
    const parts = out.response.candidates[0].content.parts;
    const fc = parts.find((p) => p.functionCall);
    expect(fc?.functionCall.id).toBe("call_search_1");
    expect(fc?.functionCall.name).toBe("search");
  });
});

describe("openaiResponsesToOpenAIResponse response.incomplete", () => {
  function chatState() {
    return { started: true, chatId: "chatcmpl-test", created: 1700000000, model: "muse-spark-1.3-contributor" };
  }

  it("maps max_output_tokens incomplete to finish_reason length with reasoning usage", () => {
    const state = chatState();
    const chunk = {
      type: "response.incomplete",
      response: {
        id: "resp_1",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          total_tokens: 1500,
          input_tokens_details: { cached_tokens: 800 },
          output_tokens_details: { reasoning_tokens: 300 },
        },
      },
    };
    const out = openaiResponsesToOpenAIResponse(chunk, state);
    expect(out.choices[0].finish_reason).toBe("length");
    expect(out.usage.prompt_tokens).toBe(1000);
    expect(out.usage.completion_tokens).toBe(500);
    expect(out.usage.completion_tokens_details.reasoning_tokens).toBe(300);
    expect(out.usage.prompt_tokens_details.cached_tokens).toBe(800);
  });

  it("maps content_filter incomplete to finish_reason content_filter", () => {
    const state = chatState();
    const chunk = {
      type: "response.incomplete",
      response: {
        id: "resp_2",
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
        usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
      },
    };
    const out = openaiResponsesToOpenAIResponse(chunk, state);
    expect(out.choices[0].finish_reason).toBe("content_filter");
  });
});

describe("museReasoningStore restore/strip", () => {
  beforeEach(() => clearMuseReasoningStore());

  it("strips synthetic reasoning without encrypted_content when nothing is stored", () => {
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "old thinking" }] },
      {
        type: "function_call",
        call_id: "call_1",
        name: "search",
        arguments: "{}",
      },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ];
    const { input: next, restoredKeys } = restoreMuseReasoningInput({ input, ...BINDING });
    expect(restoredKeys).toEqual([]);
    expect(next.some((i) => i.type === "reasoning")).toBe(false);
    expect(next).toHaveLength(3);
  });

  it("restores stored encrypted reasoning before the matching function_call on the same connection", () => {
    expect(storeMuseReasoning({
      outputItems: [
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: ENC },
        { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
      ],
      ...BINDING,
    })).toBe(true);

    const input = [
      { type: "reasoning", summary: [{ type: "summary_text", text: "stale" }] },
      { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ];
    const { input: next, restoredKeys } = restoreMuseReasoningInput({ input, ...BINDING });
    expect(restoredKeys).toEqual(["call:call_1"]);
    expect(next[0]).toEqual(
      expect.objectContaining({ type: "reasoning", encrypted_content: ENC })
    );
    expect(next[1].type).toBe("function_call");
  });

  it("does not restore on a different connection", () => {
    storeMuseReasoning({
      outputItems: [
        { type: "reasoning", encrypted_content: ENC },
        { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
      ],
      ...BINDING,
    });
    const { input: next, restoredKeys } = restoreMuseReasoningInput({
      input: [{ type: "function_call", call_id: "call_1", name: "search", arguments: "{}" }],
      ...BINDING,
      connectionId: "conn-b",
    });
    expect(restoredKeys).toEqual([]);
    expect(next.some((i) => i.type === "reasoning")).toBe(false);
  });

  it("restores text-only turns keyed by assistant text hash on the same connection", () => {
    storeMuseReasoning({
      outputItems: [
        { type: "reasoning", encrypted_content: ENC },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "hello world" }],
        },
      ],
      ...BINDING,
    });
    const { input: next, restoredKeys } = restoreMuseReasoningInput({
      input: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello world" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
      ],
      ...BINDING,
    });
    expect(restoredKeys).toHaveLength(1);
    expect(restoredKeys[0]).toMatch(/^text:/);
    expect(next[0]).toEqual(expect.objectContaining({ type: "reasoning", encrypted_content: ENC }));
  });

  it("leaves turns that already carry encrypted reasoning untouched", () => {
    const input = [
      { type: "reasoning", encrypted_content: "native_blob" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
    ];
    const { input: next, restoredKeys } = restoreMuseReasoningInput({ input, ...BINDING });
    expect(restoredKeys).toEqual([]);
    expect(next).toEqual(input);
  });
});

describe("MuseExecutor include, capture, and 400 recovery", () => {
  beforeEach(() => clearMuseReasoningStore());
  afterEach(() => vi.restoreAllMocks());

  const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const flush = () => new Promise((r) => setTimeout(r, 20));

  const toolTurnEvents = [
    { type: "response.created", response: { id: "resp_1", model: "muse-spark-1.3-contributor" } },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "reasoning",
        id: "rs_1",
        summary: [{ type: "summary_text", text: "plan" }],
        encrypted_content: ENC,
      },
    },
    {
      type: "response.output_item.done",
      output_index: 1,
      item: { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        model: "muse-spark-1.3-contributor",
        status: "completed",
        output: [
          { type: "reasoning", encrypted_content: ENC },
          { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
        ],
      },
    },
  ];

  const args = (extra = {}) => ({
    model: "muse-spark-1.3-contributor(xhigh)",
    body: { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] },
    stream: true,
    credentials: { connectionId: "conn-a", apiKey: "sk-test" },
    ...extra,
  });

  it("injects reasoning.encrypted_content include without mutating the caller input", () => {
    const executor = new MuseExecutor();
    const body = {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "reasoning", summary: [{ type: "summary_text", text: "stale thinking" }] },
        { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
      ],
    };
    const out = executor.transformRequest("muse-spark-1.3-contributor(xhigh)", structuredClone(body), true, {
      connectionId: "conn-a",
      apiKey: "sk-test",
    });
    expect(out.include).toContain("reasoning.encrypted_content");
    // Synthetic reasoning without a stored blob is stripped from the wire body.
    expect(out.input.some((i) => i.type === "reasoning")).toBe(false);
    expect(out.input).toHaveLength(2);
  });

  it("captures encrypted_content from SSE without altering the client stream, then restores it next turn", async () => {
    const bodyText = sse(toolTurnEvents);
    vi.spyOn(DefaultExecutor.prototype, "execute").mockResolvedValue({
      response: new Response(bodyText, { headers: { "content-type": "text/event-stream" } }),
      transformedBody: { input: [], include: ["reasoning.encrypted_content"] },
      url: "https://api.meta.ai/v1/responses",
      headers: {},
    });

    const executor = new MuseExecutor();
    const { response } = await executor.execute(args());
    expect(await response.text()).toBe(bodyText);
    await flush();

    const nextInput = [
      { type: "reasoning", summary: [{ type: "summary_text", text: "stale" }] },
      { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ];
    const { input, restoredKeys } = restoreMuseReasoningInput({
      input: nextInput,
      provider: "muse",
      model: "muse-spark-1.3-contributor(xhigh)",
      connectionId: "conn-a",
    });
    expect(restoredKeys).toEqual(["call:call_1"]);
    expect(input[0]).toEqual(expect.objectContaining({ type: "reasoning", encrypted_content: ENC }));
  });

  it("on HTTP 400 rejecting encrypted_content, forgets stored reasoning and resends without it", async () => {
    storeMuseReasoning({
      outputItems: [
        { type: "reasoning", encrypted_content: ENC },
        { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
      ],
      ...BINDING,
    });

    const errBody = JSON.stringify({
      error: { message: "reasoning encrypted_content was not issued to this caller" },
    });
    const okBody = sse([
      { type: "response.completed", response: { id: "resp_2", status: "completed", output: [] } },
    ]);
    const executor = new MuseExecutor();
    const rawBody = {
      input: [
        { type: "function_call", call_id: "call_1", name: "search", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "done" },
      ],
    };
    // Drive the real transformRequest so restoredKeysByBody is populated,
    // then hand that exact object back as transformedBody (BaseExecutor does
    // the same: transformRequest -> fetch of that body).
    const firstTransformed = executor.transformRequest(
      "muse-spark-1.3-contributor(xhigh)",
      structuredClone(rawBody),
      true,
      { connectionId: "conn-a", apiKey: "sk-test" }
    );
    expect(firstTransformed.input[0]).toEqual(
      expect.objectContaining({ type: "reasoning", encrypted_content: ENC })
    );
    const spy = vi.spyOn(DefaultExecutor.prototype, "execute")
      .mockResolvedValueOnce({
        response: new Response(errBody, { status: 400, headers: { "content-type": "application/json" } }),
        transformedBody: firstTransformed,
        url: "https://api.meta.ai/v1/responses",
        headers: {},
      })
      .mockResolvedValueOnce({
        response: new Response(okBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
        transformedBody: { input: [] },
        url: "https://api.meta.ai/v1/responses",
        headers: {},
      });

    const { response } = await executor.execute(args({ body: rawBody }));
    expect(response.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    const retryBody = spy.mock.calls[1][0].body;
    expect(retryBody.input.some((i) => i.type === "reasoning")).toBe(false);
    // Stored blob was forgotten after rejection.
    const { restoredKeys } = restoreMuseReasoningInput({
      input: [{ type: "function_call", call_id: "call_1", name: "search", arguments: "{}" }],
      ...BINDING,
    });
    expect(restoredKeys).toEqual([]);
  });
});
