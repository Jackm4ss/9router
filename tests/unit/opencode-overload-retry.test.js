// The free lane sheds load with 429 "The inference service is overloaded.
// Please try again later." even after a request passes the TLS gate. The
// OpenCode CLI retries that transient 429; 9router used to surface it. These
// tests pin the executor-side retry so the CLI gets a response, while a real
// free-tier quota 429 is still delivered without delay.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Keep the retry loop under test in isolation: no network, no credentials.
const { baseExecuteMock, resetOpencodeTlsSessionMock } = vi.hoisted(() => ({
  baseExecuteMock: vi.fn(),
  resetOpencodeTlsSessionMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/base.js", () => ({
  BaseExecutor: class {
    async execute(args) {
      return baseExecuteMock(args);
    }
  },
}));

vi.mock("../../open-sse/services/opencodeTlsClient.js", () => ({
  opencodeTlsFetch: vi.fn(),
  resetOpencodeTlsSession: resetOpencodeTlsSessionMock,
}));

const { OpenCodeExecutor, forgetOpencodeSession } = await import("../../open-sse/executors/opencode.js");

const OVERLOAD = JSON.stringify({
  error: {
    type: "server_error",
    message: "The inference service is overloaded. Please try again later.",
  },
});

// The other 429 on this route: the free-tier gate, which is not transient. It
// also says "try again later", so the classifier must key on "overloaded".
const FREE_USAGE = JSON.stringify({
  type: "error",
  error: { type: "FreeUsageLimitError", message: "Free usage limit reached. Please try again later." },
});

function upstream(status, body) {
  return {
    response: new Response(body, {
      status,
      headers: { "content-type": "application/json" },
    }),
  };
}

async function run(executor, log, credentials = {}) {
  const pending = executor.execute({
    model: "deepseek-v4.1-flash-free",
    body: { messages: [{ role: "user", content: "say OK" }] },
    stream: true,
    credentials,
    log,
  });
  // Let every backoff timer fire (8 attempts, ~20 s of backoff).
  await vi.advanceTimersByTimeAsync(60_000);
  return pending;
}

describe("OpenCodeExecutor overload retry", () => {
  beforeEach(() => {
    baseExecuteMock.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries the transient free-lane 429 and returns the recovered stream", async () => {
    baseExecuteMock
      .mockResolvedValueOnce(upstream(429, OVERLOAD))
      .mockResolvedValueOnce(upstream(429, OVERLOAD))
      .mockResolvedValueOnce(upstream(200, "data: ok\n\n"));
    const log = { debug: vi.fn() };

    const result = await run(new OpenCodeExecutor("opencode", {}), log);

    expect(baseExecuteMock).toHaveBeenCalledTimes(3);
    expect(result.response.status).toBe(200);
    expect(await result.response.text()).toBe("data: ok\n\n");
    // The retry is observable to --debug users, like the base retry path.
    expect(log.debug).toHaveBeenCalledWith("RETRY", expect.stringContaining("overload"));
  });

  it("stops after eight attempts and hands the last 429 back intact", async () => {
    baseExecuteMock.mockImplementation(async () => upstream(429, OVERLOAD));

    const result = await run(new OpenCodeExecutor("opencode", {}));

    expect(baseExecuteMock).toHaveBeenCalledTimes(8);
    expect(result.response.status).toBe(429);
    // Reading the cloned body to classify the retry must not consume the
    // response the caller finally receives.
    expect(await result.response.text()).toBe(OVERLOAD);
  });

  it("does not retry a free-tier quota 429", async () => {
    baseExecuteMock.mockResolvedValue(upstream(429, FREE_USAGE));

    const result = await run(new OpenCodeExecutor("opencode", {}));

    expect(baseExecuteMock).toHaveBeenCalledTimes(1);
    expect(result.response.status).toBe(429);
  });

  it("does not retry other upstream failures", async () => {
    baseExecuteMock.mockResolvedValue(upstream(500, '{"error":"boom"}'));

    const result = await run(new OpenCodeExecutor("opencode", {}));

    expect(baseExecuteMock).toHaveBeenCalledTimes(1);
    expect(result.response.status).toBe(500);
  });

  it("stops at once when the caller has already aborted", async () => {
    baseExecuteMock.mockResolvedValue(upstream(429, OVERLOAD));
    const controller = new AbortController();
    controller.abort();

    const result = await new OpenCodeExecutor("opencode", {}).execute({
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "say OK" }] },
      stream: true,
      credentials: {},
      signal: controller.signal,
    });

    expect(baseExecuteMock).toHaveBeenCalledTimes(1);
    expect(result.response.status).toBe(429);
  });

  it("aborts during backoff instead of sleeping out the schedule", async () => {
    baseExecuteMock.mockResolvedValue(upstream(429, OVERLOAD));
    const controller = new AbortController();

    const pending = new OpenCodeExecutor("opencode", {}).execute({
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "say OK" }] },
      stream: true,
      credentials: {},
      signal: controller.signal,
    });
    const settled = pending.then(() => "resolved", (e) => e.name);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(await settled).toBe("AbortError");
    expect(baseExecuteMock).toHaveBeenCalledTimes(1);
  });
});

// #5559: a minted session that upstream has spent or flagged used to be reused
// until restart. A non-transient rejection must drop it so the next request
// re-mints, while overload retries keep the same session.
describe("OpenCodeExecutor session invalidation", () => {
  const sessionOf = (call) => call[0].credentials._opencodeSession;
  // Unique identity per test so the module-level session cache does not leak.
  let creds;
  let n = 0;

  beforeEach(() => {
    baseExecuteMock.mockReset();
    vi.useFakeTimers();
    creds = { rawHeaders: { authorization: `Bearer test-${n++}` } };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses one stable session across successful requests", async () => {
    baseExecuteMock.mockImplementation(async () => upstream(200, "data: ok\n\n"));
    const executor = new OpenCodeExecutor("opencode", {});

    await run(executor, undefined, creds);
    await run(executor, undefined, creds);

    const [a, b] = baseExecuteMock.mock.calls.map(sessionOf);
    expect(a).toMatch(/^ses_/);
    expect(b).toBe(a);
  });

  it.each([
    ["429 FreeUsageLimitError", 429, FREE_USAGE],
    ["403 FreeTierError", 403, '{"type":"error","error":{"type":"FreeTierError"}}'],
  ])("drops the session after %s so the next request re-mints", async (_label, status, body) => {
    baseExecuteMock
      .mockResolvedValueOnce(upstream(status, body))
      .mockResolvedValueOnce(upstream(200, "data: ok\n\n"));
    const executor = new OpenCodeExecutor("opencode", {});

    const first = await run(executor, undefined, creds);
    expect(first.response.status).toBe(status);
    await run(executor, undefined, creds);

    const [a, b] = baseExecuteMock.mock.calls.map(sessionOf);
    expect(b).toMatch(/^ses_/);
    expect(b).not.toBe(a);
  });

  it("keeps the session through overload retries", async () => {
    baseExecuteMock
      .mockResolvedValueOnce(upstream(429, OVERLOAD))
      .mockResolvedValueOnce(upstream(200, "data: ok\n\n"))
      .mockResolvedValueOnce(upstream(200, "data: ok\n\n"));
    const executor = new OpenCodeExecutor("opencode", {});

    await run(executor, undefined, creds);
    await run(executor, undefined, creds);

    const sessions = baseExecuteMock.mock.calls.map(sessionOf);
    expect(new Set(sessions).size).toBe(1);
  });

  it("drops a translated per-conversation session too", async () => {
    baseExecuteMock
      .mockResolvedValueOnce(upstream(429, FREE_USAGE))
      .mockResolvedValueOnce(upstream(200, "data: ok\n\n"));
    const executor = new OpenCodeExecutor("opencode", {});
    const convo = { ...creds, rawHeaders: { ...creds.rawHeaders, "x-session-id": `conv-${n}` } };

    const call = (c) => {
      const p = executor.execute({
        model: "deepseek-v4.1-flash-free",
        body: { messages: [{ role: "user", content: "hi" }] },
        stream: true,
        credentials: c,
        providerSessionId: `conv-${n}`,
      });
      return vi.advanceTimersByTimeAsync(60_000).then(() => p);
    };
    await call(convo);
    await call(convo);

    const [a, b] = baseExecuteMock.mock.calls.map(sessionOf);
    expect(b).not.toBe(a);
  });

  it("never touches a client-supplied native session", async () => {
    const native = "ses_0123456789abABCDEFGHIJKLMN";
    baseExecuteMock.mockResolvedValue(upstream(429, FREE_USAGE));
    const executor = new OpenCodeExecutor("opencode", {});
    const c = { rawHeaders: { "x-opencode-session": native } };

    await run(executor, undefined, c);
    await run(executor, undefined, c);

    expect(baseExecuteMock.mock.calls.map(sessionOf)).toEqual([native, native]);
  });

  it("forgetOpencodeSession ignores ids it never minted", () => {
    expect(forgetOpencodeSession("ses_unknown")).toBe(false);
    expect(forgetOpencodeSession(undefined)).toBe(false);
  });

  it("rotates proxy tunnel and re-mints session on proxied 429 FreeUsageLimitError", async () => {
    resetOpencodeTlsSessionMock.mockReset();
    baseExecuteMock
      .mockResolvedValueOnce(upstream(429, FREE_USAGE))
      .mockResolvedValueOnce(upstream(200, "data: ok\n\n"));
    const log = { info: vi.fn(), debug: vi.fn() };
    const executor = new OpenCodeExecutor("opencode", {});
    const proxyUrl = "socks5://res-any:secret@gate.example.com:1080";

    const pending = executor.execute({
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "say OK" }] },
      stream: true,
      credentials: creds,
      proxyOptions: { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl },
      log,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;

    expect(result.response.status).toBe(200);
    expect(baseExecuteMock).toHaveBeenCalledTimes(2);
    expect(resetOpencodeTlsSessionMock).toHaveBeenCalledWith(proxyUrl);
    const [s1, s2] = baseExecuteMock.mock.calls.map(sessionOf);
    expect(s1).toMatch(/^ses_/);
    expect(s2).toMatch(/^ses_/);
    expect(s2).not.toBe(s1);
    expect(log.info).toHaveBeenCalledWith("PROXY", expect.stringContaining("rotating proxy tunnel"));
  });

  it("caps proxied 429 FreeUsageLimitError rotations at 3 retries (4 total attempts)", async () => {
    resetOpencodeTlsSessionMock.mockReset();
    baseExecuteMock.mockImplementation(async () => upstream(429, FREE_USAGE));
    const executor = new OpenCodeExecutor("opencode", {});
    const proxyUrl = "socks5://res-any:secret@gate.example.com:1080";

    const pending = executor.execute({
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "say OK" }] },
      stream: true,
      credentials: creds,
      proxyOptions: { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;

    expect(result.response.status).toBe(429);
    expect(baseExecuteMock).toHaveBeenCalledTimes(4);
    expect(resetOpencodeTlsSessionMock).toHaveBeenCalledTimes(4);
  });

  it("seamlessly resumes a mid-thought SSE stream drop without losing reasoning", async () => {
    resetOpencodeTlsSessionMock.mockReset();
    const enc = new TextEncoder();
    let leg1Pulls = 0;
    const firstLegStream = new ReadableStream({
      pull(controller) {
        if (leg1Pulls++ === 0) {
          controller.enqueue(enc.encode(
            'data: {"id":"1","choices":[{"index":0,"delta":{"reasoning_content":"Step 1: design updateArc(now)..."}}]}\n\n'
          ));
          return;
        }
        controller.error(new Error("socket hang up"));
      },
    });
    const secondLegStream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(
          'data: {"id":"2","choices":[{"index":0,"delta":{"content":"Done! Here is the code."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        ));
        controller.close();
      },
    });

    baseExecuteMock
      .mockResolvedValueOnce({
        response: new Response(firstLegStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      })
      .mockResolvedValueOnce({
        response: new Response(secondLegStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      });

    const log = { info: vi.fn(), debug: vi.fn() };
    const executor = new OpenCodeExecutor("opencode", {});
    const proxyUrl = "socks5://res-any:secret@gate.example.com:1080";
    const result = await executor.execute({
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "build arc" }], reasoning_effort: "max" },
      stream: true,
      credentials: creds,
      proxyOptions: { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl },
      log,
    });

    const text = await result.response.text();
    expect(text).toContain("Step 1: design updateArc(now)...");
    expect(text).toContain("Done! Here is the code.");
    expect(text).toContain("[DONE]");
    expect(baseExecuteMock).toHaveBeenCalledTimes(2);
    expect(resetOpencodeTlsSessionMock).toHaveBeenCalledWith(proxyUrl);

    const continuationMessages = baseExecuteMock.mock.calls[1][0].body.messages;
    expect(continuationMessages.at(-2).role).toBe("assistant");
    expect(continuationMessages.at(-2).content).toContain("Step 1: design updateArc(now)...");
    expect(continuationMessages.at(-1).role).toBe("user");
    expect(continuationMessages.at(-1).content).toMatch(/Do NOT restart thinking/i);
    expect(baseExecuteMock.mock.calls[1][0].body.reasoning_effort).toBe("max");
    expect(log.info).toHaveBeenCalledWith("STREAM", expect.stringContaining("seamlessly resuming (1/8)"));
  });

  it("does not auto-resume after tool_calls have already started streaming", async () => {
    const enc = new TextEncoder();
    let pulls = 0;
    const brokenToolStream = new ReadableStream({
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(enc.encode(
            'data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"write","arguments":"{\\"a"}}]}}]}\n\n'
          ));
          return;
        }
        controller.error(new Error("socket hang up"));
      },
    });
    baseExecuteMock.mockResolvedValueOnce({
      response: new Response(brokenToolStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    });

    const executor = new OpenCodeExecutor("opencode", {});
    const result = await executor.execute({
      model: "deepseek-v4.1-flash-free",
      body: { messages: [{ role: "user", content: "write file" }] },
      stream: true,
      credentials: creds,
    });

    await expect(result.response.text()).rejects.toThrow("socket hang up");
    expect(baseExecuteMock).toHaveBeenCalledTimes(1);
  });
});
