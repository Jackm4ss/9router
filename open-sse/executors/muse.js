import { DefaultExecutor } from "./default.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import {
  storeMuseReasoning,
  restoreMuseReasoningInput,
  buildMuseReasoningRecoveryBody,
} from "../services/museReasoningStore.js";

// Meta Muse Responses API is store=false: multi-turn reasoning continuity
// needs reasoning.encrypted_content replayed in `input`. Clients that cannot
// carry it (Antigravity IDE, Chat Completions) lose it, so keep it
// server-side bound to provider + model + connection and restore on the next
// turn; resend once without restored blobs when Meta rejects them.

const restoredKeysByBody = new WeakMap();

export class MuseExecutor extends DefaultExecutor {
  constructor() {
    super("muse");
  }

  transformRequest(model, body, stream, credentials) {
    const transformed = super.transformRequest(model, body, stream, credentials);
    if (!transformed || typeof transformed !== "object" || !Array.isArray(transformed.input)) {
      return transformed;
    }
    const include = Array.isArray(transformed.include) ? [...transformed.include] : [];
    if (!include.includes("reasoning.encrypted_content")) {
      include.push("reasoning.encrypted_content");
    }
    const { input, restoredKeys } = restoreMuseReasoningInput({
      input: transformed.input,
      provider: this.provider,
      model,
      connectionId: credentials?.connectionId,
    });
    const next = { ...transformed, include, input };
    if (restoredKeys.length > 0) restoredKeysByBody.set(next, restoredKeys);
    return next;
  }

  async execute(args) {
    let result = await super.execute(args);
    if (result.response?.status === HTTP_STATUS.BAD_REQUEST) {
      const restoredKeys = restoredKeysByBody.get(result.transformedBody) || [];
      const recoveryBody = await buildMuseReasoningRecoveryBody(result.response, args.body, restoredKeys);
      if (recoveryBody) {
        args.log?.warn?.(
          "THINKING",
          `muse/${args.model} rejected restored reasoning encrypted_content, resending without it`
        );
        result = await super.execute({ ...args, body: recoveryBody });
      }
    }
    if (!result.response?.ok || !result.response.body || !Array.isArray(result.transformedBody?.input)) {
      return result;
    }
    const binding = {
      provider: this.provider,
      model: args.model,
      connectionId: args.credentials?.connectionId,
    };
    return { ...result, response: captureMuseReasoning(result.response, binding) };
  }
}

// Tee the response so the client stream is untouched while reasoning blobs
// are harvested in the background (best-effort).
function captureMuseReasoning(response, binding) {
  if (!response.body) return response;
  const [clientBranch, captureBranch] = response.body.tee();
  const isStream = (response.headers.get("content-type") || "").includes("text/event-stream");
  collect(captureBranch, isStream)
    .then(({ model, outputItems }) => {
      if (!outputItems) return;
      storeMuseReasoning({ outputItems, ...binding, model: model || binding.model });
    })
    .catch(() => { /* capture is best-effort; the client response is unaffected */ });
  return new Response(clientBranch, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function collect(stream, isStream) {
  const text = await new Response(stream).text();
  return isStream ? assembleFromSse(text) : parseJsonBody(text);
}

function parseJsonBody(text) {
  try {
    const parsed = JSON.parse(text);
    return { model: parsed?.model || null, outputItems: Array.isArray(parsed?.output) ? parsed.output : null };
  } catch {
    return { model: null, outputItems: null };
  }
}

// Rebuild the Responses output array from SSE events. Terminal response
// output wins when present; otherwise collect output_item.done by index.
function assembleFromSse(text) {
  const byIndex = new Map();
  let model = null;
  let terminalOutput = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev;
    try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
    if (ev?.type === "response.output_item.done" && ev.item && Number.isInteger(ev.output_index)) {
      byIndex.set(ev.output_index, ev.item);
      if (!model && typeof ev.item?.model === "string") model = ev.item.model;
    } else if (
      (ev?.type === "response.completed" || ev?.type === "response.incomplete")
      && Array.isArray(ev.response?.output)
    ) {
      if (!model && typeof ev.response.model === "string") model = ev.response.model;
      if (ev.response.output.length > 0) terminalOutput = ev.response.output;
    }
  }
  const collected = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
  const outputItems = terminalOutput && terminalOutput.length > 0 ? terminalOutput : collected;
  return { model, outputItems: outputItems.length > 0 ? outputItems : null };
}
