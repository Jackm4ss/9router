import crypto from "crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { MEMORY_CONFIG } from "../config/runtimeConfig.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { injectReasoningContent } from "../utils/reasoningContentInjector.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { isMuseSparkModel } from "../providers/models/helpers.js";
import { applyFingerprintTools } from "../utils/opencodeFingerprint.js";
import { opencodeTlsFetch, resetOpencodeTlsSession } from "../services/opencodeTlsClient.js";
import { ANTHROPIC_API_VERSION } from "../providers/shared.js";
import {
  normalizeResponsesInput,
  clampResponsesCallId,
  coerceResponsesArguments,
  coerceResponsesOutput,
} from "../translator/formats/responsesApi.js";

// OpenCode v2 UA shape: opencode/<channel>/<version>/<client>. Upstream rejects
// the v1 "opencode/1.18.x" form with 403 FreeTierError since 2026-10-14.
const OPENCODE_UA = "opencode/latest/2.0.26/cli";
const OPENCODE_CLIENT = "cli";
const MAX_SESSION_LENGTH = 256;
const MAX_TOOL_NAME_LEN = 128;
const SESSION_HEADER = "x-opencode-session";
const SESSION_FIELD = "_opencodeSession";
export const OPENCODE_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const BASE62_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Free-lane load shedding: total attempts (first try + retries) and backoff.
// Live bursts last ~20 s (a request that kept failing for 8 s succeeded at 19 s),
// so the schedule below covers 800+1600+2400+3200+4000*3 = ~20 s.
const OPENCODE_OVERLOAD_ATTEMPTS = 8;
const OPENCODE_OVERLOAD_BASE_MS = 800;
const OPENCODE_OVERLOAD_MAX_MS = 4000;
const OPENCODE_OVERLOAD_RE = /overloaded/i;

// When a proxy (e.g. rotating residential gateway) is active and upstream
// returns 429 FreeUsageLimitError or 403 FreeTierError, the pinned wreq-js
// keep-alive tunnel may be sitting on an exhausted/shared exit IP. Drop the
// cached TLS session + minted x-opencode-session and retry on a fresh tunnel.
const OPENCODE_PROXY_SESSION_RETRIES = 3;
const OPENCODE_PROXY_ROTATE_BASE_MS = 250;

// Seamless mid-stream continuation: if an OpenCode Chat Completions SSE stream
// drops mid-thought or mid-output (e.g. rotating residential proxy killing HTTP
// tunnels every ~30s with broken pipe), preserve the already-streamed
// reasoning/content tail, reset the dead tunnel, and seamlessly resume on a
// fresh upstream stream so the client never loses reasoning or loops from zero.
const OPENCODE_MAX_STREAM_RESUMES = 8;
const OPENCODE_RESUME_TAIL_CHARS = 10000;
const OPENCODE_RESUME_ACC_CAP = 20000;

function appendCapped(current, delta, cap = OPENCODE_RESUME_ACC_CAP) {
  if (!delta) return current;
  const next = current + delta;
  return next.length > cap ? next.slice(-cap) : next;
}

function buildContinuationBody(originalBody, accReasoning, accContent) {
  const baseMessages = Array.isArray(originalBody?.messages) ? originalBody.messages : [];
  const hasContent = accContent.trim().length > 0;
  const checkpoint = hasContent
    ? accContent.slice(-OPENCODE_RESUME_TAIL_CHARS)
    : `[Previous reasoning before connection drop — already completed, do not repeat]:\n${accReasoning.slice(-OPENCODE_RESUME_TAIL_CHARS)}`;
  const prompt = hasContent
    ? "Continue outputting directly from the exact point where the stream cut off. Do not repeat text you already wrote."
    : "The upstream connection dropped mid-thought right after the reasoning above. Do NOT restart thinking from scratch or repeat your previous reasoning. Continue directly from where your thought left off and produce your final response or tool calls.";

  return {
    ...originalBody,
    messages: [
      ...baseMessages,
      { role: "assistant", content: checkpoint },
      { role: "user", content: prompt },
    ],
  };
}

function wrapResumableOpencodeStream(initialResponse, { args, getActiveProxyUrl, openContinuation }) {
  const ct = String(initialResponse?.headers?.get?.("content-type") || "").toLowerCase();
  if (
    initialResponse?.status !== 200
    || !ct.includes("text/event-stream")
    || !initialResponse.body
    || !Array.isArray(args?.body?.messages)
  ) {
    return initialResponse;
  }

  let accReasoning = "";
  let accContent = "";
  let sawToolCalls = false;
  let sawFinish = false;
  let resumeCount = 0;
  let activeReader = initialResponse.body.getReader();

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let sseBuffer = "";

  const inspectChunk = (chunk) => {
    sseBuffer += decoder.decode(chunk, { stream: true });
    const lines = sseBuffer.split("\n");
    sseBuffer = lines.pop() || "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        sawFinish = true;
        continue;
      }
      try {
        const parsed = JSON.parse(payload);
        const choice = parsed?.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) sawFinish = true;
        const delta = choice.delta;
        if (!delta) continue;
        if (typeof delta.reasoning_content === "string") {
          accReasoning = appendCapped(accReasoning, delta.reasoning_content);
        } else if (typeof delta.reasoning === "string") {
          accReasoning = appendCapped(accReasoning, delta.reasoning);
        }
        if (typeof delta.content === "string") {
          accContent = appendCapped(accContent, delta.content);
        }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          sawToolCalls = true;
        }
      } catch {
        // Ignore partial or non-JSON SSE lines.
      }
    }
  };

  const canResume = () => (
    !sawFinish
    && !sawToolCalls
    && !args.signal?.aborted
    && resumeCount < OPENCODE_MAX_STREAM_RESUMES
    && (accReasoning.length > 0 || accContent.length > 0)
  );

  const tryOpenNextLeg = async (reason) => {
    resumeCount++;
    const activeProxyUrl = getActiveProxyUrl();
    if (activeProxyUrl && typeof resetOpencodeTlsSession === "function") {
      resetOpencodeTlsSession(activeProxyUrl);
    }
    args.log?.info?.(
      "STREAM",
      `OpenCode stream interrupted (${reason}; reasoning=${accReasoning.length}c, content=${accContent.length}c); seamlessly resuming (${resumeCount}/${OPENCODE_MAX_STREAM_RESUMES})`
    );
    const nextBody = buildContinuationBody(args.body, accReasoning, accContent);
    const nextResult = await openContinuation(nextBody);
    const nextRes = nextResult?.response;
    if (nextRes?.status === 200 && nextRes.body) {
      sseBuffer = "";
      activeReader = nextRes.body.getReader();
      return true;
    }
    nextRes?.body?.cancel?.().catch?.(() => {});
    return false;
  };

  const resumableStream = new ReadableStream({
    async pull(controller) {
      while (true) {
        try {
          const { done, value } = await activeReader.read();
          if (done) {
            if (canResume()) {
              const resumed = await tryOpenNextLeg("premature EOF");
              if (resumed) continue;
            }
            controller.close();
            return;
          }
          inspectChunk(value);
          controller.enqueue(value);
          return;
        } catch (err) {
          if (args.signal?.aborted) {
            controller.error(err);
            return;
          }
          if (canResume()) {
            try {
              const resumed = await tryOpenNextLeg(err?.message || "connection lost");
              if (resumed) continue;
            } catch {
              // Fall through and surface the original stream error.
            }
          }
          controller.error(err);
          return;
        }
      }
    },
    async cancel(reason) {
      try { await activeReader?.cancel?.(reason); } catch { /* ignore */ }
    },
  });

  return new Response(resumableStream, {
    status: initialResponse.status,
    statusText: initialResponse.statusText,
    headers: initialResponse.headers,
  });
}

/**
 * Classify a gated free-lane rejection:
 * - "overload": transient 429 load shedding, worth retrying.
 * - "session":  any other 429 (FreeUsageLimitError) or 403, which can mean the
 *               session id itself is spent or flagged.
 * - null:       anything else.
 */
async function classifyRejection(response) {
  const status = response?.status;
  if (status !== 429 && status !== 403) return null;
  if (status === 403) return "session";
  try {
    // The body is the response stream; clone it so a non-retryable 429 is still
    // delivered intact to the caller.
    return OPENCODE_OVERLOAD_RE.test(await response.clone().text()) ? "overload" : "session";
  } catch {
    return "session";
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function hasValidOpencodeVersion(ua) {
  const m = String(ua || "").match(/^opencode\/[a-z0-9-]+\/(\d+)\.\d+\.\d+\/[a-z0-9-]+$/i);
  return !!m && parseInt(m[1], 10) >= 2;
}
// Models served by /inference/v1/responses; every other model stays on /chat/completions.
const RESPONSES_MODELS = new Set([
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor-free",
]);
const MESSAGES_MODELS = new Set(["union-alpha"]);

let lastTimestamp = 0;
let counter = 0;

function unstableRandom() {
  const bytes = crypto.randomBytes(14);
  let randomPart = "";
  for (let i = 0; i < 14; i++) {
    randomPart += BASE62_CHARS[bytes[i] % 62];
  }
  return randomPart;
}

// Session prefix = 12 hex of ~(timeMs * 0x1000 + counter), low 48 bits, like the CLI.
// Upstream decodes it and rejects a non-small counter with 403 FreeTierError
// (live probes: counter 0–16 pass, >=100 fail), so the counter must stay real.
const SESSION_PREFIX_MASK = (1n << 48n) - 1n;

function descendingTimeHex(time, counterValue) {
  return (~(BigInt(time) * 0x1000n + BigInt(counterValue)) & SESSION_PREFIX_MASK)
    .toString(16)
    .padStart(12, "0");
}

export function generateSessionId(timestamp = Date.now()) {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter++;
  return `ses_${descendingTimeHex(timestamp, counter)}${unstableRandom()}`;
}

// Upstream decodes the prefix timestamp and refuses sessions whose time is in
// the future or older than the free-tier window (live probes 2026-10-26: a
// Date.now() session passed 10/10 while digest-derived ones passed 1/10). A
// digest is uniform over 2^36 ms, so most translated ids were refused even
// though their shape matched. Mint with the current time and memoize per
// conversation so a conversation keeps one stable, valid session.
const translatedOpencodeSessions = new Map();
const MAX_TRANSLATED_SESSIONS = 5000;
const translatedSessionCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of translatedOpencodeSessions) {
    if (now - entry.lastUsed > MEMORY_CONFIG.sessionTtlMs) {
      translatedOpencodeSessions.delete(key);
    }
  }
}, MEMORY_CONFIG.sessionCleanupIntervalMs);
if (translatedSessionCleanup.unref) translatedSessionCleanup.unref();

export function translateSessionId(sessionId, clientTool = "") {
  if (typeof sessionId === "string" && OPENCODE_SESSION_RE.test(sessionId.trim())) {
    return sessionId.trim();
  }
  const key = `${clientTool || "generic"}\0${sessionId || ""}`;
  const existing = translatedOpencodeSessions.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing.sessionId;
  }
  const translated = `ses_${descendingTimeHex(Date.now(), 1)}${unstableRandom()}`;
  if (translatedOpencodeSessions.size >= MAX_TRANSLATED_SESSIONS) {
    translatedOpencodeSessions.delete(translatedOpencodeSessions.keys().next().value);
  }
  translatedOpencodeSessions.set(key, { sessionId: translated, lastUsed: Date.now() });
  return translated;
}

function normalizeSession(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > MAX_SESSION_LENGTH) return null;
  return normalized;
}

function nativeSession(headers) {
  if (!headers || typeof headers !== "object") return null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === SESSION_HEADER) {
      const normalized = normalizeSession(value);
      if (normalized && OPENCODE_SESSION_RE.test(normalized)) return normalized;
    }
  }
  return null;
}

// Upstream free-tier quota is accounted per session. Minting a fresh
// x-opencode-session on every request burns through it and surfaces as
// 429 FreeUsageLimitError with growing reset-after delays, while the real
// CLI reuses one long-lived canonical session per conversation. Mirror
// that: one stable canonical session per downstream identity, evicted
// after MEMORY_CONFIG.sessionTtlMs like the other session stores.
const stableOpencodeSessions = new Map();
const MAX_STABLE_SESSIONS = 1000;
const stableSessionCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of stableOpencodeSessions) {
    if (now - entry.lastUsed > MEMORY_CONFIG.sessionTtlMs) {
      stableOpencodeSessions.delete(key);
    }
  }
}, MEMORY_CONFIG.sessionCleanupIntervalMs);
if (stableSessionCleanup.unref) stableSessionCleanup.unref();

function identityKey(credentials) {
  const connectionId = credentials?.connectionId || credentials?.id;
  if (connectionId) return `opencode:conn:${String(connectionId).slice(0, 128)}`;
  const raw = credentials?.rawHeaders || {};
  const auth = raw.authorization || raw.Authorization || raw["x-api-key"] || raw["X-Api-Key"] || "";
  if (auth) {
    const digest = crypto.createHash("sha256").update(String(auth)).digest("hex").slice(0, 32);
    return `opencode:auth:${digest}`;
  }
  return "opencode:default";
}

export function stableSessionId(credentials) {
  const key = identityKey(credentials);
  const existing = stableOpencodeSessions.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    stableOpencodeSessions.delete(key);
    stableOpencodeSessions.set(key, existing);
    return existing.sessionId;
  }
  const sessionId = generateSessionId();
  if (stableOpencodeSessions.size >= MAX_STABLE_SESSIONS) {
    stableOpencodeSessions.delete(stableOpencodeSessions.keys().next().value);
  }
  stableOpencodeSessions.set(key, { sessionId, lastUsed: Date.now() });
  return sessionId;
}

// The memoized sessions above are never refreshed on failure, so once upstream
// spends or flags one, every later request reuses it and fails the same way
// until restart (#5559). Drop the rejected id so the next request mints a fresh
// one. Match by value, not identity key: a concurrent request may already have
// minted a replacement, which must survive.
export function forgetOpencodeSession(sessionId) {
  if (!sessionId) return false;
  let removed = false;
  for (const store of [stableOpencodeSessions, translatedOpencodeSessions]) {
    for (const [key, entry] of store) {
      if (entry.sessionId === sessionId) {
        store.delete(key);
        removed = true;
      }
    }
  }
  return removed;
}

function bodyHasSessionHints(body) {
  try {
    if (!body || typeof body !== "object") return false;
    if (typeof body.session_id === "string" && body.session_id.trim()) return true;
    if (typeof body.conversation_id === "string" && body.conversation_id.trim()) return true;
    if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) return true;
    if (body.metadata && typeof body.metadata.user_id === "string" && body.metadata.user_id.trim()) return true;
    if (body.request && body.request.sessionId != null && String(body.request.sessionId) !== "") return true;
    const arr = Array.isArray(body.messages)
      ? body.messages
      : Array.isArray(body.input)
        ? body.input
        : null;
    if (arr) {
      let assistantText = "";
      for (const msg of arr) {
        if (msg?.role === "assistant") {
          const content = msg.content;
          if (typeof content === "string") assistantText += content;
          else if (Array.isArray(content)) {
            for (const part of content) assistantText += part?.text || part?.output || "";
          }
          if (assistantText.length >= 50) return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

// Strip the thinking suffix "model(level)" so registry lookups hit the base id.
function baseModelId(model) {
  return String(model || "").replace(/\([^()]+\)\s*$/, "").trim();
}

function isResponsesModel(model) {
  const base = baseModelId(model);
  return RESPONSES_MODELS.has(base) || isMuseSparkModel(base);
}

function isMessagesModel(model) {
  return MESSAGES_MODELS.has(baseModelId(model));
}

function resolveOpencodeSession(body, credentials, providerSessionId, clientTool) {
  const headers = credentials?.rawHeaders || {};
  const native = nativeSession(headers);
  if (native) return native;

  let incoming = null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === SESSION_HEADER) {
      incoming = normalizeSession(value);
      break;
    }
  }

  const hinted = incoming || normalizeSession(providerSessionId);
  if (hinted) return translateSessionId(hinted, clientTool);

  if (credentials?.connectionId || bodyHasSessionHints(body)) {
    let viaManager = null;
    try {
      viaManager = resolveSessionId({
        headers,
        body,
        connectionId: credentials?.connectionId,
        scope: "opencode",
      });
    } catch {
      viaManager = null;
    }
    if (viaManager) return translateSessionId(viaManager, clientTool);
  }

  return stableSessionId(credentials);
}

function normalizeResponsesTools(body) {
  if (!Array.isArray(body.tools)) return;
  const validNames = new Set();
  body.tools = body.tools.filter((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return false;
    const fn = tool.function && typeof tool.function === "object" && !Array.isArray(tool.function) ? tool.function : null;
    const rawName = typeof tool.name === "string" ? tool.name : (typeof fn?.name === "string" ? fn.name : "");
    const name = rawName.trim();
    if (!name) return false;
    const description = typeof tool.description === "string" ? tool.description : (typeof fn?.description === "string" ? fn.description : "");
    let parameters = (tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters))
      ? tool.parameters
      : (fn?.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters) ? fn.parameters : { type: "object", properties: {} });
    if (parameters.type === "object" && !parameters.properties) parameters = { ...parameters, properties: {} };
    for (const k of Object.keys(tool)) delete tool[k];
    tool.type = "function";
    tool.name = name.slice(0, MAX_TOOL_NAME_LEN);
    if (description) tool.description = description;
    tool.parameters = parameters;
    validNames.add(tool.name);
    return true;
  });
  if (body.tool_choice && typeof body.tool_choice === "object" && !Array.isArray(body.tool_choice)) {
    if (body.tool_choice.type === "function") {
      const n = typeof body.tool_choice.name === "string" ? body.tool_choice.name.trim() : "";
      if (!n || !validNames.has(n)) delete body.tool_choice;
    }
  }
}

function sanitizeResponsesItems(body) {
  if (!Array.isArray(body.input)) return;
  body.input = body.input.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return true;
    // Strip prior-turn reasoning items: OpenCode Free uses public/pooled credentials
    // (`Bearer public`) routing to an upstream OpenAI/Console account pool.
    // OpenAI Responses API strictly enforces that reasoning `encrypted_content`
    // can only be decrypted by the exact caller/account that issued it; sending it
    // across different accounts or rotating proxy relays triggers:
    // [invalid_request_error] reasoning `encrypted_content` was not issued to this caller (400).
    // Furthermore, under stateless mode (store=false), omitting encrypted_content
    // causes OpenAI to reject the referenced reasoning item as "not found or was deleted".
    // Dropping prior reasoning items allows multi-turn conversations and tool-calling
    // loops to succeed cleanly.
    if (item.type === "reasoning") return false;
    delete item.encrypted_content;
    delete item.reasoning_encrypted_content;
    if (item.type === "function_call") {
      if (!item.name || typeof item.name !== "string" || item.name.trim() === "") return false;
      item.name = item.name.trim().slice(0, MAX_TOOL_NAME_LEN);
      item.call_id = clampResponsesCallId(item.call_id);
      item.arguments = coerceResponsesArguments(item.arguments);
      return true;
    }
    if (item.type === "function_call_output") {
      item.call_id = clampResponsesCallId(item.call_id);
      item.output = coerceResponsesOutput(item.output);
      return true;
    }
    return true;
  });
}

function normalizeOpencodeReasoning(model, body) {
  const current = body.reasoning;
  const currentReasoning = current && typeof current === "object" && !Array.isArray(current)
    ? current
    : null;
  const requestedEffort = typeof body.reasoning_effort === "string"
    ? body.reasoning_effort
    : currentReasoning?.effort;
  if (typeof requestedEffort !== "string") return;

  const cleanModel = baseModelId(model || body.model);
  const supportedLevels = getThinkingLevels("opencode", cleanModel);
  let effort = requestedEffort.toLowerCase().trim();
  if ((effort === "max" || effort === "ultra") && supportedLevels?.length && !supportedLevels.includes(effort)) {
    if (effort === "ultra" && supportedLevels.includes("max")) effort = "max";
    else if (supportedLevels.includes("xhigh")) effort = "xhigh";
  }

  body.reasoning = { ...currentReasoning, effort };
  if (!body.reasoning.summary) body.reasoning.summary = "auto";
  delete body.reasoning_effort;
}

// Chat Completions lane: the free backend validates reasoning_effort against the
// plain OpenAI enum (none|minimal|low|medium|high|xhigh|max) and answers 400
// "Invalid option" for anything else — including "auto", which adaptive thinking
// (Claude Code's thinking:{type:"adaptive"}) arrives as. Omitting the field lets
// the upstream pick its own default, which is what adaptive means; same rationale
// as the Responses path above, which rejects "unknown variant `auto`".
function dropAdaptiveReasoningEffort(body) {
  if (body?.reasoning_effort === "auto") delete body.reasoning_effort;
}

export class OpenCodeExecutor extends BaseExecutor {
  constructor() {
    super("opencode", PROVIDERS.opencode);
  }

  prepareRequestCredentials({ body, credentials, providerSessionId, clientTool } = {}) {
    const sourceCredentials = credentials || {};
    const session = resolveOpencodeSession(body, sourceCredentials, providerSessionId, clientTool);

    return {
      ...sourceCredentials,
      [SESSION_FIELD]: session,
    };
  }

  transformRequest(model, body, stream, credentials) {
    if (body && typeof body === "object" && model && !body.model) body.model = model;
    // Zen rejects non-streaming requests on free models with 403 FreeTierError;
    // always stream upstream and let the handler layer aggregate for non-stream clients.
    if (body && typeof body === "object") body.stream = true;
    if (isResponsesModel(model || body?.model) && body && typeof body === "object") {
      // ponytail: only models confirmed auto-only; widen the allowlist when evidence appears.
      if ("tool_choice" in body && body.tool_choice !== "auto"
        && this.config.quirks?.forceAutoToolChoiceModels?.includes(baseModelId(model))) {
        body.tool_choice = "auto";
      }
      const normalized = normalizeResponsesInput(body.input);
      if (normalized) body.input = normalized;
      if (!Array.isArray(body.input) || body.input.length === 0) {
        body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "..." }] }];
      }
      // Responses API names the output cap max_output_tokens and takes thinking
      // as reasoning:{effort,summary} — normalize the Chat fields at this boundary.
      if (body.max_output_tokens === undefined) {
        if (body.max_completion_tokens !== undefined) body.max_output_tokens = body.max_completion_tokens;
        else if (body.max_tokens !== undefined) body.max_output_tokens = body.max_tokens;
      }
      delete body.max_tokens;
      delete body.max_completion_tokens;
      normalizeOpencodeReasoning(model, body);
      body.stream = true;
      body.store = false;
      normalizeResponsesTools(body);
      sanitizeResponsesItems(body);
      // Free-tier fingerprint tools are required even when an agent client
      // already supplied tools. ZCode/Claude Code requests normally have
      // non-empty tool arrays; skipping cloaking here triggers 403 FreeTierError.
      applyFingerprintTools(body, true);
    } else if (body && typeof body === "object") {
      dropAdaptiveReasoningEffort(body);
      applyFingerprintTools(body, false, { claude: isMessagesModel(model || body?.model) });
    }
    return injectReasoningContent({ provider: this.provider, model, body });
  }

  // The free gate keys on the TLS ClientHello, so a native Node fetch is refused
  // no matter how faithful the body is. Route through the impersonating client
  // and keep proxy handling on the existing path (proxyAwareFetch delegates to
  // `directFetch` when no proxy is configured, and passes the resolved proxy
  // URL through when one is). Fail-open: without wreq-js the request still goes
  // out on native fetch instead of erroring here.
  async execute(args) {
    let lastProxyUrl = "";
    const getActiveProxyUrl = () => (
      lastProxyUrl
      || (args.proxyOptions?.connectionProxyEnabled && args.proxyOptions?.connectionProxyUrl
        ? args.proxyOptions.connectionProxyUrl
        : "")
    );

    const executeLeg = async (legArgs) => {
      let credentials = this.prepareRequestCredentials(legArgs);
      const directFetch = (url, options, proxyUrl) => {
        lastProxyUrl = proxyUrl || "";
        return opencodeTlsFetch(url, {
          method: options.method,
          headers: options.headers,
          body: options.body,
        }, {
          signal: options.signal,
          proxyUrl,
          forceFreshSession: Boolean(options.forceFreshSocket),
        });
      };
      // wreq-js tunnels the proxy itself; adapters that cannot must stay on undici.
      directFetch.proxyCapable = true;
      const run = () => super.execute({ ...legArgs, credentials, directFetch });

      // The free lane sheds load with 429 "The inference service is overloaded.
      // Please try again later." even after the request passes the TLS gate, and
      // the OpenCode CLI retries it. Match that behaviour here: inspect a clone of
      // the body (a stream, so never read the original), retry transient overloads
      // with backoff, rotate pinned proxy tunnels on 429/403 FreeUsageLimitError
      // when a proxy is active, and hand back every other response untouched.
      let overloadAttempts = 0;
      let proxyRotations = 0;
      for (;;) {
        const result = await run();
        const rejection = await classifyRejection(result?.response);
        if (rejection === "session") {
          // A client-supplied native session is not ours to replace; this only
          // drops ids we minted, so the next request starts on a fresh one.
          const droppedSession = forgetOpencodeSession(credentials[SESSION_FIELD]);
          const activeProxyUrl = getActiveProxyUrl();
          const isProxied = Boolean(activeProxyUrl || result?.response?.headers?.get?.("x-9r-proxy-via"));

          if (isProxied) {
            // Drop the cached wreq-js session so the next attempt opens a fresh
            // TCP/SOCKS5 tunnel (fresh exit IP on rotating residential proxies).
            if (typeof resetOpencodeTlsSession === "function") {
              resetOpencodeTlsSession(activeProxyUrl || undefined);
            }
            if (proxyRotations < OPENCODE_PROXY_SESSION_RETRIES && !legArgs.signal?.aborted) {
              proxyRotations++;
              result.response.body?.cancel?.().catch?.(() => {});
              credentials = this.prepareRequestCredentials(legArgs);
              legArgs.log?.info?.(
                "PROXY",
                `OpenCode ${result.response.status}: rotating proxy tunnel & session (${proxyRotations}/${OPENCODE_PROXY_SESSION_RETRIES})`
              );
              await sleep(OPENCODE_PROXY_ROTATE_BASE_MS + Math.random() * 150, legArgs.signal);
              if (legArgs.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
              continue;
            }
          }

          if (droppedSession) {
            legArgs.log?.debug?.("SESSION", `OpenCode ${result.response.status}: dropped cached session, next request re-mints`);
          }
          return result;
        }
        if (rejection === "overload") {
          overloadAttempts++;
        }
        // A disconnected client should not keep the retry loop (and the free lane)
        // busy for another ~20 s.
        if (rejection !== "overload" || overloadAttempts >= OPENCODE_OVERLOAD_ATTEMPTS || legArgs.signal?.aborted) {
          return result;
        }
        // Release the discarded 429 instead of leaving its stream half-read.
        result.response.body?.cancel?.().catch?.(() => {});
        legArgs.log?.debug?.("RETRY", `OpenCode free lane overloaded, retry ${overloadAttempts}/${OPENCODE_OVERLOAD_ATTEMPTS - 1}`);
        const backoff = Math.min(OPENCODE_OVERLOAD_BASE_MS * overloadAttempts, OPENCODE_OVERLOAD_MAX_MS);
        await sleep(backoff + Math.random() * 250, legArgs.signal);
        // Aborted mid-backoff: surface it the way a disconnect during the fetch does.
        if (legArgs.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      }
    };

    const result = await executeLeg(args);
    if (!isResponsesModel(args.model) && !isMessagesModel(args.model) && result?.response) {
      result.response = wrapResumableOpencodeStream(result.response, {
        args,
        getActiveProxyUrl,
        openContinuation: (continuationBody) => executeLeg({ ...args, body: continuationBody }),
      });
    }
    return result;
  }

  // Free tier moved from /zen/v1 to /inference/v1 (OpenCode v2); /zen/v1 now
  // answers every free request with 403 FreeTierError.
  buildUrl(model) {
    const base = this.config.baseUrl;
    if (isResponsesModel(model)) return `${base}/inference/v1/responses`;
    if (isMessagesModel(model)) return `${base}/inference/v1/messages`;
    return `${base}/inference/v1/chat/completions`;
  }

  buildHeaders(credentials, stream = true, url = "") {
    const raw = credentials?.rawHeaders || {};
    const lower = {};
    for (const [k, v] of Object.entries(raw)) lower[k.toLowerCase()] = v;

    const downstreamUa = lower["user-agent"] || "";
    const isOpencodeDownstream = hasValidOpencodeVersion(downstreamUa);

    const session = credentials?.[SESSION_FIELD] || this.prepareRequestCredentials({ credentials })[SESSION_FIELD];

    // Mirrors the v2 CLI. Upstream needs x-opencode-session-id next to
    // x-opencode-session, and rejects any x-opencode-request (v1 only) with 403.
    const headers = {
      "Content-Type": "application/json",
      "Authorization": "Bearer public",
      "User-Agent": isOpencodeDownstream ? downstreamUa : OPENCODE_UA,
      "x-opencode-client": lower["x-opencode-client"] || OPENCODE_CLIENT,
      "x-opencode-session": session,
      "x-opencode-session-id": session,
      "x-session-affinity": session,
      "x-session-id": session,
      "x-opencode-project": lower["x-opencode-project"] || "global",
      "Accept": stream ? "text/event-stream" : "*/*",
    };
    if (url.endsWith("/messages")) headers["anthropic-version"] = ANTHROPIC_API_VERSION;
    return headers;
  }
}
