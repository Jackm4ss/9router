import { fetch as undiciFetch } from "undici";
import { createProxyDispatcher } from "open-sse/utils/proxyFetch.js";
import { resolveProxyExitIp, resolveDirectExitIp } from "open-sse/utils/proxyExitIp.js";

const DEFAULT_TEST_URL = "https://google.com/";
const DEFAULT_TIMEOUT_MS = 15000;

function getErrorMessage(err) {
  if (!err) return "Unknown error";
  const base = err?.message || String(err);
  const causeCode = err?.cause?.code || err?.code;
  const causeMessage = err?.cause?.message;

  if (causeMessage && causeMessage !== base) {
    return causeCode ? `${base}: ${causeMessage} (${causeCode})` : `${base}: ${causeMessage}`;
  }

  if (causeCode && !base.includes(causeCode)) {
    return `${base} (${causeCode})`;
  }

  return base;
}

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

export async function testProxyUrl({
  proxyUrl,
  testUrl,
  timeoutMs,
  insecure = false,
  exitIpProbeUrls = null,
  directIpProbeUrls = null,
} = {}) {
  const normalizedProxyUrl = normalizeString(proxyUrl);
  if (!normalizedProxyUrl) {
    return { ok: false, status: 400, error: "proxyUrl is required" };
  }

  const normalizedTestUrl = normalizeString(testUrl) || DEFAULT_TEST_URL;
  const timeoutMsRaw = Number(timeoutMs);
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0
      ? Math.min(timeoutMsRaw, 30000)
      : DEFAULT_TIMEOUT_MS;

  let dispatcher;

  try {
    try {
      dispatcher = await createProxyDispatcher(normalizedProxyUrl, {
        insecure,
        forceFreshSocket: true,
        connectTimeoutMs: normalizedTimeoutMs,
      });
      if (!dispatcher) {
        throw new Error("Empty proxy URL");
      }
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: `Invalid proxy URL: ${err?.message || String(err)}`,
      };
    }

    const controller = new AbortController();
    const startedAt = Date.now();
    const timer = setTimeout(() => controller.abort(), normalizedTimeoutMs);

    try {
      const res = await undiciFetch(normalizedTestUrl, {
        method: "HEAD",
        dispatcher,
        signal: controller.signal,
        headers: {
          "User-Agent": "9Router",
        },
      });

      const elapsedMs = Date.now() - startedAt;
      let exitIp = null;
      let directIp = null;
      if (res.ok) {
        const probeTimeout = Math.min(normalizedTimeoutMs, 6000);
        const [pIp, dIp] = await Promise.all([
          resolveProxyExitIp(normalizedProxyUrl, {
            force: true,
            timeoutMs: probeTimeout,
            probeUrls: exitIpProbeUrls,
            createDispatcher: (url, opts) => createProxyDispatcher(url, { ...opts, insecure }),
          }).catch(() => null),
          resolveDirectExitIp({
            timeoutMs: Math.min(probeTimeout, 4000),
            probeUrls: directIpProbeUrls,
          }).catch(() => null),
        ]);
        exitIp = pIp;
        directIp = dIp;
      }

      return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        url: normalizedTestUrl,
        elapsedMs,
        exitIp,
        directIp,
        masked: exitIp ? (!directIp || exitIp !== directIp) : null,
      };
    } catch (err) {
      const message =
        err?.name === "AbortError"
          ? "Proxy test timed out"
          : getErrorMessage(err);
      return { ok: false, status: 500, error: message };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    try {
      await dispatcher?.close?.();
    } catch {
      // ignore
    }
  }
}
