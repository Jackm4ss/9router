/**
 * Antigravity IDE sends ProtoJSON schema representations that strict
 * downstreams (Meta/Codex/Anthropic) reject:
 * 1. Protobuf Type enum integers (6=OBJECT, 3=INTEGER, 1=STRING) instead of
 *    type strings — Meta: "3 is not valid under any of the schemas listed
 *    in the 'anyOf' keyword".
 * 2. String-encoded numeric constraints ("minLength": "1") — Codex: "1" is
 *    not of type "integer". Ref: decolua/9router#5081.
 * The antigravity→openai translator must decode both to JSON Schema.
 */
import { describe, expect, it } from "vitest";

import { antigravityToOpenAIRequest } from "../../open-sse/translator/request/antigravity-to-openai.js";

function toolRequest(parameters) {
  return {
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    tools: [{ functionDeclarations: [{ name: "read_file", description: "", parameters }] }],
  };
}

describe("antigravity ProtoJSON schema decoding (#5081)", () => {
  it("maps protobuf Type enum integers to JSON Schema type strings", () => {
    // Raw IDE schema for read_file (from MITM debug capture):
    // {"type":6,"properties":{"Path":{"type":1},"StartLine":{"type":3},...}}
    const out = antigravityToOpenAIRequest(
      "m",
      toolRequest({
        type: 6,
        properties: {
          ByteOffset: { type: 3, description: "Byte offset into the line range." },
          EndLine: { type: 3, description: "End line to read (inclusive)." },
          Path: { type: 1, description: "The absolute path of the file to read." },
          StartLine: { type: 3, description: "Start line to read (inclusive)." },
        },
        required: ["Path"],
      }),
      true
    );
    const params = out.tools[0].function.parameters;
    expect(params.type).toBe("object");
    expect(params.properties.Path.type).toBe("string");
    expect(params.properties.StartLine.type).toBe("integer");
    expect(params.properties.EndLine.type).toBe("integer");
    expect(params.properties.ByteOffset.type).toBe("integer");
  });

  it("decodes string-encoded ints to numbers, recursing into nested schemas", () => {
    const out = antigravityToOpenAIRequest(
      "m",
      toolRequest({
        type: "OBJECT",
        minProperties: "1",
        properties: {
          message: { type: "STRING", minLength: "1", maxLength: "10" },
          tags: { type: "ARRAY", minItems: "2", items: { type: "STRING" } },
        },
        required: ["message"],
      }),
      true
    );
    const params = out.tools[0].function.parameters;
    expect(params.type).toBe("object");
    expect(params.minProperties).toBe(1);
    expect(params.properties.message.minLength).toBe(1);
    expect(params.properties.message.maxLength).toBe(10);
    expect(params.properties.tags.minItems).toBe(2);
  });

  it("decodes numeric keywords (minimum/multipleOf) and leaves enum values alone", () => {
    const out = antigravityToOpenAIRequest(
      "m",
      toolRequest({
        type: "object",
        properties: {
          n: { type: "integer", minimum: "3", multipleOf: "1.5" },
          mode: { type: "string", enum: ["1", "2"] },
        },
      }),
      true
    );
    const props = out.tools[0].function.parameters.properties;
    expect(props.n.minimum).toBe(3);
    expect(props.n.multipleOf).toBe(1.5);
    expect(props.mode.enum).toEqual(["1", "2"]);
  });

  it("preserves unsafe integers as strings instead of rounding", () => {
    const out = antigravityToOpenAIRequest(
      "m",
      toolRequest({ type: "object", properties: { n: { type: "integer", maxLength: "9007199254740993" } } }),
      true
    );
    expect(out.tools[0].function.parameters.properties.n.maxLength).toBe("9007199254740993");
  });

  it("ignores non-numeric strings", () => {
    const out = antigravityToOpenAIRequest(
      "m",
      toolRequest({ type: "object", properties: { s: { type: "string", minLength: "abc" } } }),
      true
    );
    expect(out.tools[0].function.parameters.properties.s.minLength).toBe("abc");
  });
});
