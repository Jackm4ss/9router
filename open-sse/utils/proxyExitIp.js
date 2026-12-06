import net from "node:net";

const DEFAULT_IP_PROBE_URLS = [
  "https://api.ipify.org",
  "https://icanhazip.com",
  "https://checkip.amazonaws.com",
];

const DEFAULT_PROXY_EXIT_IP_TTL_MS = 30 * 1000;
const DIRECT_EXIT_IP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const EXIT_IP_CACHE_MAX = 64;

const proxyExitIpCache = new Map(); // proxyUrl -> { ip, checkedAt, expiresAt }
const inflightProxyProbes = new Map(); // proxyUrl -> Promise<string|null>

let directIpCache = null; // { ip, checkedAt, expiresAt }
let inflightDirectProbe = null;

function resolveCacheTtlMs() {
  const raw = process.env.PROXY_EXIT_IP_CACHE_MS;
  if (raw == null || raw === "") return DEFAULT_PROXY_EXIT_IP_TTL_MS;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_PROXY_EXIT_IP_TTL_MS;
}

export function isExitIpProbeEnabled() {
  const raw = String(process.env.PROXY_EXIT_IP_PROBE ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return false;
  // Never make real external IP probes during automated unit tests unless caller overrides probeUrls
  if (process.env.VITEST) return false;
  return true;
}

function parsePlainIp(text) {
  if (typeof text !== "string") return null;
  const candidate = text.trim().split(/\s+/)[0]?.trim() || "";
  return net.isIP(candidate) ? candidate : null;
}

function evictOldestIfFull() {
  if (proxyExitIpCache.size >= EXIT_IP_CACHE_MAX) {
    proxyExitIpCache.delete(proxyExitIpCache.keys().next().value);
  }
}

/**
 * Probe public exit IP through a specific proxy (or direct if proxyUrl is null).
 * Never falls back to direct when proxyUrl is provided.
 */
export async function probeExitIp({
  proxyUrl = null,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeUrls = DEFAULT_IP_PROBE_URLS,
  createDispatcher = null,
} = {}) {
  const { fetch: undiciFetch } = await import("undici");
  let dispatcher = null;
  let shouldCloseDispatcher = false;

  try {
    if (proxyUrl) {
      if (createDispatcher) {
        dispatcher = await createDispatcher(proxyUrl, {
          forceFreshSocket: true,
          connectTimeoutMs: timeoutMs,
        });
      } else {
        const { createProxyDispatcher } = await import("./proxyFetch.js");
        dispatcher = await createProxyDispatcher(proxyUrl, {
          forceFreshSocket: true,
          connectTimeoutMs: timeoutMs,
        });
      }
      shouldCloseDispatcher = true;
    } else {
      const { getDirectDispatcher } = await import("./proxyFetch.js");
      dispatcher = await getDirectDispatcher(false);
    }

    if (!dispatcher) return null;

    for (const probeUrl of probeUrls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await undiciFetch(probeUrl, {
          method: "GET",
          dispatcher,
          signal: controller.signal,
          headers: { "User-Agent": "9Router", Accept: "text/plain" },
        });
        if (!res.ok) continue;
        const ip = parsePlainIp(await res.text());
        if (ip) return ip;
      } catch {
        // Try next probe URL
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  } finally {
    if (shouldCloseDispatcher) {
      try { await dispatcher?.close?.(); } catch { /* ignore */ }
    }
  }
}

export function getCachedProxyExitIp(proxyUrl) {
  if (!proxyUrl) return null;
  const entry = proxyExitIpCache.get(String(proxyUrl));
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) return null;
  return entry.ip;
}

export function getCachedDirectExitIp() {
  if (!directIpCache) return null;
  if (Date.now() > directIpCache.expiresAt) return null;
  return directIpCache.ip;
}

export function resolveProxyExitIp(proxyUrl, {
  force = false,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeUrls = null,
  createDispatcher = null,
} = {}) {
  if (!proxyUrl) return Promise.resolve(null);
  if (!probeUrls && !isExitIpProbeEnabled()) return Promise.resolve(null);

  const key = String(proxyUrl);
  const ttlMs = resolveCacheTtlMs();
  if (!force && ttlMs > 0) {
    const cached = getCachedProxyExitIp(key);
    if (cached) return Promise.resolve(cached);
  }

  if (!force && inflightProxyProbes.has(key)) {
    return inflightProxyProbes.get(key);
  }

  const pending = probeExitIp({
    proxyUrl: key,
    timeoutMs,
    probeUrls: probeUrls || DEFAULT_IP_PROBE_URLS,
    createDispatcher,
  })
    .then((ip) => {
      if (ip && ttlMs > 0) {
        evictOldestIfFull();
        proxyExitIpCache.set(key, {
          ip,
          checkedAt: Date.now(),
          expiresAt: Date.now() + ttlMs,
        });
      }
      return ip;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightProxyProbes.get(key) === pending) {
        inflightProxyProbes.delete(key);
      }
    });

  inflightProxyProbes.set(key, pending);
  return pending;
}

export function resolveDirectExitIp({
  force = false,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  probeUrls = null,
} = {}) {
  if (!probeUrls && !isExitIpProbeEnabled()) return Promise.resolve(null);

  if (!force) {
    const cached = getCachedDirectExitIp();
    if (cached) return Promise.resolve(cached);
    if (inflightDirectProbe) return inflightDirectProbe;
  }

  const pending = probeExitIp({
    proxyUrl: null,
    timeoutMs,
    probeUrls: probeUrls || DEFAULT_IP_PROBE_URLS,
  })
    .then((ip) => {
      if (ip) {
        directIpCache = {
          ip,
          checkedAt: Date.now(),
          expiresAt: Date.now() + DIRECT_EXIT_IP_TTL_MS,
        };
      }
      return ip;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightDirectProbe === pending) {
        inflightDirectProbe = null;
      }
    });

  inflightDirectProbe = pending;
  return pending;
}

export function clearProxyExitIpCache(proxyUrl = null) {
  if (!proxyUrl) {
    proxyExitIpCache.clear();
    inflightProxyProbes.clear();
    directIpCache = null;
    inflightDirectProbe = null;
    return;
  }
  const key = String(proxyUrl);
  proxyExitIpCache.delete(key);
  inflightProxyProbes.delete(key);
}

/**
 * Format an honest, human-readable exit IP status for console logs.
 */
export function formatExitIpStatus({ exitIp, directIp } = {}) {
  if (!exitIp) return "exitIP=unavailable";
  if (directIp && exitIp === directIp) {
    return `exitIP=${exitIp} (MATCHES direct=${directIp}!)`;
  }
  if (directIp) {
    return `exitIP=${exitIp} (masked, direct=${directIp})`;
  }
  return `exitIP=${exitIp}`;
}
