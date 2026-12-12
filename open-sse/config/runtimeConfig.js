// HTTP status codes
export const HTTP_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  NOT_ACCEPTABLE: 406,
  REQUEST_TIMEOUT: 408,
  RATE_LIMITED: 429,
  SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504
};

// Re-export error config (backward compat)
export { ERROR_TYPES, DEFAULT_ERROR_MESSAGES, BACKOFF_CONFIG, COOLDOWN_MS } from "./errorConfig.js";

// Cache TTLs (seconds)
export const CACHE_TTL = {
  userInfo: 300,    // 5 minutes
  modelAlias: 3600  // 1 hour
};

// Memory management config
export const MEMORY_CONFIG = {
  sessionTtlMs: 2 * 60 * 60 * 1000,
  sessionCleanupIntervalMs: 30 * 60 * 1000,
  dnsCacheTtlMs: 5 * 60 * 1000,
  proxyDispatchersMaxSize: 20,
};

// Parse a positive integer env override, falling back to a default.
function envMs(name, def) {
  const raw = process.env[name];
  if (raw == null || raw === "") return def;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

function envUrl(name, def) {
  const raw = process.env[name]?.trim();
  return raw || def;
}

// SearXNG endpoint used by the unauthenticated web-search provider.
// Configure this for a separate Docker service or remote SearXNG instance.
export const SEARXNG_URL = envUrl("SEARXNG_URL", "http://localhost:8888/search");

// Inter-chunk stall timeout (once tokens are flowing). Generous headroom so
// slow reasoning models aren't aborted mid-stream. Env: STREAM_STALL_TIMEOUT_MS.
export const STREAM_STALL_TIMEOUT_MS = envMs("STREAM_STALL_TIMEOUT_MS", 360 * 1000);

// Idle deadline for Responses SSE buffered into a non-streaming reply.
export const RESPONSES_JSON_IDLE_TIMEOUT_MS = envMs("RESPONSES_JSON_IDLE_TIMEOUT_MS", 120 * 1000);

// Time-to-first-token timeout (prompt prefill). Env: STREAM_FIRST_CHUNK_TIMEOUT_MS.
export const STREAM_FIRST_CHUNK_TIMEOUT_MS = envMs("STREAM_FIRST_CHUNK_TIMEOUT_MS", 200 * 1000);

// Combo empty-content failover: how long a 2xx stream may be held while waiting for its first
// content-bearing frame before committing to that model (fail-open on expiry).
// Env: EMPTY_PEEK_DEADLINE_MS.
export const EMPTY_PEEK_DEADLINE_MS = envMs("EMPTY_PEEK_DEADLINE_MS", 45 * 1000);

// Fetch connect timeout: abort if upstream doesn't return response headers within this duration
export const FETCH_CONNECT_TIMEOUT_MS = envMs("FETCH_CONNECT_TIMEOUT_MS", 60 * 1000);

// MiniMax Code gateways can delay headers until generation has finished.
export const MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS = envMs(
  "MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS",
  FETCH_CONNECT_TIMEOUT_MS
);

// Keep-alive socket TTL. Cap it below upstream/edge idle windows (Cloudflare, AWS Global
// Accelerator / NVIDIA NIM) that drop idle sockets without a TCP RST. keepAliveMaxTimeout is
// clamped to the same value so an upstream `Keep-Alive` header cannot extend it to 600s.
export const DEFAULT_KEEPALIVE_TIMEOUT_MS = 4 * 1000;
export const FRESH_RETRY_KEEPALIVE_TIMEOUT_MS = 1;
export const FETCH_KEEPALIVE_TIMEOUT_MS = envMs("FETCH_KEEPALIVE_TIMEOUT_MS", DEFAULT_KEEPALIVE_TIMEOUT_MS);

// Proxy transport tuning:
// - TCP keep-alive probes every 10s (vs Node/undici's 60s default) prevent residential
//   proxy gateways and NAT routers from dropping silent SSE reasoning streams at ~30s.
// - SOCKS handshake/CONNECT timeout defaults to 20s (vs undici's hardcoded 5s) so slower
//   residential exit nodes don't spuriously time out during peer allocation.
// - Body timeout stays safely above STREAM_STALL_TIMEOUT_MS so undici doesn't cut off
//   long streams ahead of 9Router's own stall watchdog.
export const PROXY_TCP_KEEPALIVE_MS = envMs("PROXY_TCP_KEEPALIVE_MS", 10 * 1000);
export const PROXY_CONNECT_TIMEOUT_MS = envMs("PROXY_CONNECT_TIMEOUT_MS", 20 * 1000);
export const PROXY_BODY_TIMEOUT_MS = Math.max(300 * 1000, STREAM_STALL_TIMEOUT_MS + 60 * 1000);

// Idle TTL for the Claude Code TLS transport pool (api.anthropic.com). Env: CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS.
export const CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS = envMs("CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS", 90 * 1000);

export function resolveKeepAliveTimeouts() {
  const timeout = envMs("FETCH_KEEPALIVE_TIMEOUT_MS", DEFAULT_KEEPALIVE_TIMEOUT_MS);
  return { keepAliveTimeout: timeout, keepAliveMaxTimeout: timeout };
}

function isLoopbackProxyHost(proxyUrl) {
  try {
    const rawHost = new URL(String(proxyUrl)).hostname.toLowerCase();
    const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.startsWith("127.");
  } catch {
    return false;
  }
}

// Remote proxies (especially rotating residential gateways) drop idle tunnels aggressively
// and can pin multiple accounts onto the same aging exit node if sockets are pooled.
// Default remote proxies to fresh per-request tunnels (1ms idle TTL) while keeping capped
// 4s reuse for local loopback proxies (e.g. Clash/v2ray on 127.0.0.1). Override with
// PROXY_KEEPALIVE_TIMEOUT_MS if needed.
export function resolveProxyKeepAliveTimeouts(proxyUrl, forceFreshSocket = false) {
  if (forceFreshSocket) {
    return {
      keepAliveTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    };
  }
  const explicitRaw = process.env.PROXY_KEEPALIVE_TIMEOUT_MS;
  if (explicitRaw != null && explicitRaw !== "") {
    const parsed = parseInt(explicitRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { keepAliveTimeout: parsed, keepAliveMaxTimeout: parsed };
    }
  }
  if (isLoopbackProxyHost(proxyUrl)) {
    return resolveKeepAliveTimeouts();
  }
  return {
    keepAliveTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
  };
}

// Escape hatch: FETCH_FRESH_RETRY=off disables the transport-level replay, leaving only the
// executor's own retry path (which still forces a fresh socket). Defaults to on.
export function isFreshSocketReplayEnabled() {
  const raw = String(process.env.FETCH_FRESH_RETRY ?? "").trim().toLowerCase();
  return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
}

// Dead keep-alive sockets and transient pre-connect SOCKS tunnel failures surface as these
// codes/substrings; DNS, connect-refused, auth and TLS failures are excluded so real
// unreachable hosts or bad proxy credentials are never mistaken for a stale/dead peer.
export const STALE_SOCKET_ERROR_CODES = new Set([
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_HEADERS_TIMEOUT",
  "SOCKS_TIMEOUT",
  "SOCKS_TUNNEL_CLOSED",
  "SOCKS5_REPLY_1", // General SOCKS server failure (common on rotating residential peer drops)
  "SOCKS5_REPLY_3", // Network unreachable on exit peer
  "SOCKS5_REPLY_4", // Host unreachable on exit peer
  "SOCKS5_REPLY_5", // Connection refused on exit peer
  "SOCKS5_REPLY_6", // TTL expired on exit peer
]);

export const NON_STALE_SOCKET_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_INVALID_ARG",
  "SOCKS5_AUTH_FAILED",
  "SOCKS5_AUTH_REJECTED",
  "SOCKS5_AUTH_METHOD",
  "SOCKS5_VERSION",
  "SOCKS4_REJECTED",
]);

// Deliberately excludes a bare "fetch failed": with no error code the upstream may already
// hold the request, and replaying it would send (and bill) the same completion twice.
export const STALE_SOCKET_ERROR_SUBSTRINGS = [
  "other side closed",
  "socket hang up",
];

// Gemini native TTS fetch timeout: abort if Google does not return response headers in time.
export const GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS = envMs("GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS", 45 * 1000);

// Default token limits
export const DEFAULT_MAX_TOKENS = 64000;
export const DEFAULT_MIN_TOKENS = 32000;

export const TOKEN_SAVER_HEADER = "x-9router-token-saver";

// Retry config for 429 responses (legacy - kept for backward compatibility)
export const RETRY_CONFIG = {
  maxAttempts: 2,
  delayMs: 2000
};

// Default retry config by status code: { attempts, delayMs }
// Backward compat: if value is a number, treated as attempts with RETRY_CONFIG.delayMs
export const DEFAULT_RETRY_CONFIG = {
  429: { attempts: 0, delayMs: 0 },
  502: { attempts: 3, delayMs: 3000 },
  503: { attempts: 3, delayMs: 2000 },
  504: { attempts: 2, delayMs: 3000 }
};

// Normalize a retry entry to { attempts, delayMs }
export function resolveRetryEntry(entry) {
  if (entry == null) return { attempts: 0, delayMs: RETRY_CONFIG.delayMs };
  if (typeof entry === "number") return { attempts: entry, delayMs: RETRY_CONFIG.delayMs };
  return {
    attempts: entry.attempts || 0,
    delayMs: entry.delayMs != null ? entry.delayMs : RETRY_CONFIG.delayMs
  };
}

// Requests containing these texts will bypass provider
export const SKIP_PATTERNS = [
  "Please write a 5-10 word title for the following conversation:"
];
