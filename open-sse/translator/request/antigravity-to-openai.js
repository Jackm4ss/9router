import { register } from "../index.js";
import { FORMATS } from "../formats.js";
import { adjustMaxTokens } from "../formats/maxTokens.js";
import { encodeDataUri } from "../concerns/image.js";
import { ROLE, GEMINI_ROLE, OPENAI_BLOCK } from "../schema/index.js";
import { budgetToEffort } from "../concerns/thinking.js";
import { collapseTextParts } from "../concerns/message.js";
import { AntigravityInlineDataError } from "../errors.js";
import { getCapabilitiesForModel } from "../../providers/capabilities.js";
import { DEFAULT_MAX_TOKENS } from "../../config/runtimeConfig.js";

// Convert Antigravity request to OpenAI format
// Antigravity body: { project, model, userAgent, requestType, requestId, request: { contents, systemInstruction, tools, toolConfig, generationConfig, sessionId } }
export function antigravityToOpenAIRequest(model, body, stream) {
  const req = body.request || body;
  const result = {
    model: model,
    messages: [],
    stream: stream
  };

  // Generation config
  if (req.generationConfig) {
    const config = req.generationConfig;
    if (config.maxOutputTokens) {
      // Clamp to the destination model's real output ceiling (Muse Spark
      // 131K, Muse Ember 512K) instead of the generic 64K default, which
      // truncates long reasoning+tool turns prematurely.
      const modelCaps = model ? getCapabilitiesForModel(null, model) : null;
      const ceiling = Math.max(DEFAULT_MAX_TOKENS, modelCaps?.maxOutput || DEFAULT_MAX_TOKENS);
      const tempBody = { max_tokens: config.maxOutputTokens, tools: req.tools };
      result.max_tokens = adjustMaxTokens(tempBody, ceiling);
    }
    if (config.temperature !== undefined) {
      result.temperature = config.temperature;
    }
    if (config.topP !== undefined) {
      result.top_p = config.topP;
    }
    if (config.topK !== undefined) {
      result.top_k = config.topK;
    }

    // Thinking config → reasoning_effort
    if (config.thinkingConfig) {
      const effort = budgetToEffort(config.thinkingConfig.thinkingBudget || 0);
      if (effort) result.reasoning_effort = effort;
    }
  }

  // System instruction
  if (req.systemInstruction) {
    const systemText = extractText(req.systemInstruction);
    if (systemText) {
      result.messages.push({ role: ROLE.SYSTEM, content: systemText });
    }
  }

  // Convert contents to messages
  if (req.contents && Array.isArray(req.contents)) {
    // Pair functionCalls ↔ functionResponses per tool name FIFO so repeated
    // calls to the same tool keep distinct call ids (strict Responses
    // upstreams key function_call_output by call_id).
    const idState = { pendingByName: new Map(), seq: 0 };
    for (const content of req.contents) {
      const converted = convertContent(content, idState);
      if (converted) {
        if (Array.isArray(converted)) {
          result.messages.push(...converted);
        } else {
          result.messages.push(converted);
        }
      }
    }
  }

  // Tools
  if (req.tools && Array.isArray(req.tools)) {
    result.tools = [];
    for (const tool of req.tools) {
      if (tool.functionDeclarations) {
        for (const func of tool.functionDeclarations) {
          result.tools.push({
            type: OPENAI_BLOCK.FUNCTION,
            function: {
              name: func.name,
              description: func.description || "",
              parameters: normalizeSchemaTypes(func.parameters) || { type: "object", properties: {} }
            }
          });
        }
      }
    }
  }

  return result;
}

// Recursively convert Antigravity schema types to lowercase, strip unsupported
// fields like enumDescriptions, and decode ProtoJSON representations:
// 1. Uppercase type names ("OBJECT" → "object").
// 2. Protobuf Type enum integers (google.ai.generativelanguage.v1beta.Schema.Type:
//    1=STRING, 2=NUMBER, 3=INTEGER, 4=BOOLEAN, 5=ARRAY, 6=OBJECT). The IDE sends
//    these raw; strict downstreams (Meta/Codex/Anthropic) reject them
//    ("3 is not valid under any of the schemas listed in the 'anyOf' keyword").
//    Ref: decolua/9router#5081.
// 3. String-encoded numeric constraints ("minLength": "1" → 1): the Schema proto
//    declares these as int64, which ProtoJSON encodes as JSON strings.
const SCHEMA_TYPE_ENUM = { 1: "string", 2: "number", 3: "integer", 4: "boolean", 5: "array", 6: "object" };
const SCHEMA_INT_KEYS = new Set([
  "minLength", "maxLength", "minItems", "maxItems",
  "minProperties", "maxProperties", "minContains", "maxContains",
]);
const SCHEMA_NUMERIC_KEYS = new Set([
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
]);
// Value keys, not subschemas — never recurse into these.
const SCHEMA_VALUE_KEYS = new Set(["enum", "const", "default", "examples"]);
function normalizeSchemaTypes(schema) {
  if (!schema || typeof schema !== "object") return schema;

  const result = Array.isArray(schema) ? [...schema] : { ...schema };

  if (typeof result.type === "string") {
    result.type = result.type.toLowerCase();
  } else if (typeof result.type === "number" && SCHEMA_TYPE_ENUM[result.type]) {
    result.type = SCHEMA_TYPE_ENUM[result.type];
  }

  // Strip enumDescriptions — not supported by upstream APIs
  delete result.enumDescriptions;

  for (const [key, val] of Object.entries(result)) {
    if (SCHEMA_VALUE_KEYS.has(key)) continue;
    if (typeof val === "string" && (SCHEMA_INT_KEYS.has(key) || SCHEMA_NUMERIC_KEYS.has(key))) {
      if (/^-?\d+(\.\d+)?$/.test(val)) {
        const num = Number(val);
        // Preserve unsafe integers as strings instead of silently rounding.
        // exclusiveMinimum/Maximum booleans (draft-04) are not strings — untouched.
        if (Number.isSafeInteger(num) || !Number.isInteger(num)) result[key] = num;
      }
      continue;
    }
    if (val !== null && typeof val === "object") {
      if (Array.isArray(val)) result[key] = val.map((v) => normalizeSchemaTypes(v));
      else result[key] = normalizeSchemaTypes(val);
    }
  }

  return result;
}

// Convert Antigravity content to OpenAI message
// Handles: text, thought, thoughtSignature, functionCall, functionResponse, inlineData
function convertContent(content, idState) {
  const role = content.role === GEMINI_ROLE.MODEL ? ROLE.ASSISTANT : content.role === GEMINI_ROLE.USER ? ROLE.USER : content.role;

  if (!content.parts || !Array.isArray(content.parts)) {
    return null;
  }

  const textParts = [];
  const toolCalls = [];
  const toolResults = [];
  let reasoningContent = "";

  for (const part of content.parts) {
    // Thinking content (thought: true)
    if (part.thought === true && part.text) {
      reasoningContent += part.text;
      continue;
    }

    // Text with thoughtSignature = regular text after thinking
    if (part.thoughtSignature && part.text !== undefined) {
      if (part.text) {
        textParts.push({ type: OPENAI_BLOCK.TEXT, text: part.text });
      }
      continue;
    }

    // Regular text
    if (part.text !== undefined && part.text !== "") {
      textParts.push({ type: OPENAI_BLOCK.TEXT, text: part.text });
    }

    // Inline data (text or images)
    if (part.inlineData) {
      const { mimeType, data } = part.inlineData;
      const mime = typeof mimeType === "string" ? mimeType.split(";")[0].trim().toLowerCase() : "";
      const isText = mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json")
        || mime === "application/xml" || mime.endsWith("+xml") || mime === "application/yaml" || mime === "application/x-yaml";

      if (typeof data !== "string") throw new AntigravityInlineDataError("Invalid inline data payload");
      if (mime.startsWith("image/")) {
        textParts.push({ type: OPENAI_BLOCK.IMAGE_URL, image_url: { url: encodeDataUri(mime, data) } });
      } else if (isText) {
        try {
          const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(mimeType)?.[1] || "utf-8";
          const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
          textParts.push({ type: OPENAI_BLOCK.TEXT, text: new TextDecoder(charset, { fatal: true }).decode(bytes) });
        } catch {
          throw new AntigravityInlineDataError("Invalid inline text data or charset");
        }
      } else {
        throw new AntigravityInlineDataError("Unsupported inline data media type");
      }
    }

    // Function call
    if (part.functionCall) {
      const name = part.functionCall.name;
      let callId = part.functionCall.id;
      if (callId) {
        if (idState) {
          let queue = idState.pendingByName.get(name);
          if (!queue) {
            queue = [];
            idState.pendingByName.set(name, queue);
          }
          queue.push(callId);
        }
      } else if (idState) {
        callId = `call_${name}_${++idState.seq}`;
        let queue = idState.pendingByName.get(name);
        if (!queue) {
          queue = [];
          idState.pendingByName.set(name, queue);
        }
        queue.push(callId);
      } else {
        callId = `call_${name}`;
      }
      toolCalls.push({
        id: callId,
        type: OPENAI_BLOCK.FUNCTION,
        function: {
          name,
          arguments: JSON.stringify(part.functionCall.args || {})
        }
      });
    }

    // Function response → collect all, each becomes a separate tool message
    if (part.functionResponse) {
      const name = part.functionResponse.name;
      let callId = part.functionResponse.id;
      const queue = idState?.pendingByName.get(name);
      if (callId) {
        if (queue) {
          const at = queue.indexOf(callId);
          if (at >= 0) queue.splice(at, 1);
        }
      } else if (queue?.length > 0) {
        callId = queue.shift();
      } else {
        callId = `call_${name}`;
      }
      toolResults.push({
        role: ROLE.TOOL,
        tool_call_id: callId,
        content: JSON.stringify(part.functionResponse.response?.result || part.functionResponse.response || {})
      });
    }
  }

  // Content with functionResponses — return array of tool result messages,
  // plus an assistant message for any co-located tool calls / text.
  if (toolResults.length > 0) {
    if (toolCalls.length > 0 || textParts.length > 0 || reasoningContent) {
      const assistantMsg = { role: ROLE.ASSISTANT };
      if (textParts.length > 0) {
        assistantMsg.content = collapseTextParts(textParts);
      }
      if (reasoningContent) {
        assistantMsg.reasoning_content = reasoningContent;
      }
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      return [...toolResults, assistantMsg];
    }
    return toolResults;
  }

  // Assistant with tool calls
  if (toolCalls.length > 0) {
    const msg = { role: ROLE.ASSISTANT };
    if (textParts.length > 0) {
      msg.content = collapseTextParts(textParts);
    }
    if (reasoningContent) {
      msg.reasoning_content = reasoningContent;
    }
    msg.tool_calls = toolCalls;
    return msg;
  }

  // Regular message
  if (textParts.length > 0 || reasoningContent) {
    const msg = { role };
    if (textParts.length > 0) {
      msg.content = collapseTextParts(textParts);
    }
    if (reasoningContent) {
      msg.reasoning_content = reasoningContent;
    }
    return msg;
  }

  return null;
}

// Extract text from systemInstruction
function extractText(instruction) {
  if (typeof instruction === "string") return instruction;
  if (instruction.parts && Array.isArray(instruction.parts)) {
    return instruction.parts.map(p => p.text || "").join("");
  }
  return "";
}

// Register
register(FORMATS.ANTIGRAVITY, FORMATS.OPENAI, antigravityToOpenAIRequest, null);
