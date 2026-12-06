import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import net from "node:net";
import https from "node:https";
import http from "node:http";
import forge from "node-forge";

// Keep ambient proxy env vars out of unit tests
const ENV_KEYS = [
  "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy",
  "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy",
  "PROXY_KEEPALIVE_TIMEOUT_MS", "FETCH_KEEPALIVE_TIMEOUT_MS", "FETCH_FRESH_RETRY",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function clearProxyEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

function makeSelfSignedCert() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 86400000 * 30);
  const attrs = [{ name: "commonName", value: "127.0.0.1" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    {
      name: "subjectAltName",
      altNames: [
        { type: 7, ip: "127.0.0.1" },
        { type: 2, value: "localhost" },
      ],
    },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
  };
}

function startSocks5Server({
  expectedUser = null,
  expectedPass = null,
  connectDelayMs = 0,
  failFirstConnectReply = null,
} = {}) {
  const stats = {
    connections: 0,
    closedSockets: 0,
    authAttempts: [],
    connectTargets: [],
  };
  let connectIndex = 0;

  const server = net.createServer((client) => {
    stats.connections++;
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    let upstream = null;

    client.on("error", () => {});
    client.on("close", () => {
      stats.closedSockets++;
      upstream?.destroy();
    });

    client.on("data", (chunk) => {
      if (stage === "relay") {
        upstream?.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);

      if (stage === "greeting") {
        if (buf.length < 2) return;
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        const methods = [...buf.subarray(2, 2 + nmethods)];
        buf = buf.subarray(2 + nmethods);
        if (expectedUser !== null && methods.includes(0x02)) {
          stage = "auth";
          client.write(Buffer.from([0x05, 0x02]));
        } else if (expectedUser === null && methods.includes(0x00)) {
          stage = "request";
          client.write(Buffer.from([0x05, 0x00]));
        } else {
          client.write(Buffer.from([0x05, 0xff]));
          client.end();
          return;
        }
      }

      if (stage === "auth") {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const user = buf.subarray(2, 2 + ulen).toString("utf8");
        const plen = buf[2 + ulen];
        if (buf.length < 2 + ulen + 1 + plen) return;
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
        buf = buf.subarray(3 + ulen + plen);
        stats.authAttempts.push({ user, pass });
        if (user === expectedUser && pass === expectedPass) {
          stage = "request";
          client.write(Buffer.from([0x01, 0x00]));
        } else {
          client.write(Buffer.from([0x01, 0x01]));
          client.end();
          return;
        }
      }

      if (stage === "request") {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host;
        let port;
        let reqLen;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = [...buf.subarray(4, 8)].join(".");
          port = buf.readUInt16BE(8);
          reqLen = 10;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const dlen = buf[4];
          if (buf.length < 5 + dlen + 2) return;
          host = buf.subarray(5, 5 + dlen).toString("utf8");
          port = buf.readUInt16BE(5 + dlen);
          reqLen = 5 + dlen + 2;
        } else {
          client.end();
          return;
        }

        const leftover = buf.subarray(reqLen);
        buf = Buffer.alloc(0);
        stats.connectTargets.push({ host, port, atyp });
        const attemptNum = ++connectIndex;

        const finishConnect = () => {
          if (client.destroyed) return;
          if (failFirstConnectReply !== null && attemptNum === 1) {
            client.write(Buffer.from([0x05, failFirstConnectReply, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            client.end();
            return;
          }
          const connectHost = host === "localhost" ? "127.0.0.1" : host;
          upstream = net.connect(port, connectHost, () => {
            if (client.destroyed) {
              upstream.destroy();
              return;
            }
            stage = "relay";
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (leftover.length) upstream.write(leftover);
          });
          upstream.on("data", (d) => client.write(d));
          upstream.on("error", () => client.destroy());
          upstream.on("close", () => client.destroy());
        };

        if (connectDelayMs > 0) setTimeout(finishConnect, connectDelayMs);
        else finishConnect();
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, stats });
    });
  });
}

function startSocks4Server() {
  const stats = { connections: 0, targets: [] };
  const server = net.createServer((client) => {
    stats.connections++;
    let stage = "request";
    let buf = Buffer.alloc(0);
    let upstream = null;

    client.on("error", () => {});
    client.on("close", () => upstream?.destroy());
    client.on("data", (chunk) => {
      if (stage === "relay") {
        upstream?.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 9 || buf[0] !== 0x04 || buf[1] !== 0x01) return;
      const userNull = buf.indexOf(0x00, 8);
      if (userNull === -1) return;

      const port = buf.readUInt16BE(2);
      const ip = [...buf.subarray(4, 8)];
      const isSocks4a = ip[0] === 0 && ip[1] === 0 && ip[2] === 0 && ip[3] !== 0;

      let host;
      let reqEnd;
      if (isSocks4a) {
        const domainNull = buf.indexOf(0x00, userNull + 1);
        if (domainNull === -1) return;
        host = buf.subarray(userNull + 1, domainNull).toString("utf8");
        reqEnd = domainNull + 1;
      } else {
        host = ip.join(".");
        reqEnd = userNull + 1;
      }

      const leftover = buf.subarray(reqEnd);
      buf = Buffer.alloc(0);
      stats.targets.push({ host, port, isSocks4a });

      const connectHost = host === "localhost" ? "127.0.0.1" : host;
      upstream = net.connect(port, connectHost, () => {
        stage = "relay";
        client.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
        if (leftover.length) upstream.write(leftover);
      });
      upstream.on("data", (d) => client.write(d));
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => client.destroy());
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, stats });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

let httpsServer;
let httpsPort;
let httpServer;
let httpPort;
const alpnSeen = [];

beforeAll(async () => {
  clearProxyEnv();
  const cert = makeSelfSignedCert();
  httpsServer = https.createServer(
    { ...cert, ALPNProtocols: ["h2", "http/1.1"] },
    (req, res) => {
      alpnSeen.push(req.socket.alpnProtocol);
      res.writeHead(200, { "content-type": "application/json", "keep-alive": "timeout=60" });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(JSON.stringify({ ok: true, alpn: req.socket.alpnProtocol, path: req.url }));
    }
  );
  await new Promise((r) => httpsServer.listen(0, "127.0.0.1", r));
  httpsPort = httpsServer.address().port;

  httpServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, plainHttp: true, path: req.url }));
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  httpPort = httpServer.address().port;
});

afterAll(async () => {
  Object.assign(process.env, savedEnv);
  await Promise.all([closeServer(httpsServer), closeServer(httpServer)]);
});

beforeEach(() => {
  clearProxyEnv();
  alpnSeen.length = 0;
});

afterEach(() => {
  Object.assign(process.env, savedEnv);
});

describe("SOCKS proxy URL parsing and proxy keep-alive resolution", () => {
  it("parses socks/socks5/socks5h/socks4/socks4a and decodes percent-encoded credentials", async () => {
    const { isSocksProxyUrl, parseSocksProxyUrl } = await import("../../open-sse/utils/socksDispatcher.js");

    expect(isSocksProxyUrl("socks5://res-any:gp_123@gate.ghostproxies.net:1080")).toBe(true);
    expect(isSocksProxyUrl("socks5h://u:p@proxy.example.com:1080")).toBe(true);
    expect(isSocksProxyUrl("socks4://proxy.example.com:1080")).toBe(true);
    expect(isSocksProxyUrl("socks4a://proxy.example.com:1080")).toBe(true);
    expect(isSocksProxyUrl("http://127.0.0.1:7897")).toBe(false);

    const parsed = parseSocksProxyUrl(`socks5://res-any:${encodeURIComponent("p@ss:word#1")}@gate.ghostproxies.net`);
    expect(parsed).toMatchObject({
      protocol: "socks5:",
      version: 5,
      remoteDns: true,
      host: "gate.ghostproxies.net",
      port: 1080,
      username: "res-any",
      password: "p@ss:word#1",
    });

    const ipv6 = parseSocksProxyUrl("socks5h://[::1]:1081");
    expect(ipv6.host).toBe("::1");
    expect(ipv6.port).toBe(1081);

    expect(() => parseSocksProxyUrl("http://127.0.0.1:8080")).toThrow(/Unsupported SOCKS/);
  });

  it("uses 1ms fresh-tunnel keep-alive for remote proxies and capped 4s for loopback proxies", async () => {
    const { resolveProxyKeepAliveTimeouts } = await import("../../open-sse/config/runtimeConfig.js");

    expect(resolveProxyKeepAliveTimeouts("socks5://res-any:pw@gate.ghostproxies.net:1080", false)).toEqual({
      keepAliveTimeout: 1,
      keepAliveMaxTimeout: 1,
    });
    expect(resolveProxyKeepAliveTimeouts("http://res-any:pw@gate.ghostproxies.net:8080", false)).toEqual({
      keepAliveTimeout: 1,
      keepAliveMaxTimeout: 1,
    });
    expect(resolveProxyKeepAliveTimeouts("socks5://127.0.0.1:1080", false)).toEqual({
      keepAliveTimeout: 4000,
      keepAliveMaxTimeout: 4000,
    });
    expect(resolveProxyKeepAliveTimeouts("socks5://127.0.0.1:1080", true)).toEqual({
      keepAliveTimeout: 1,
      keepAliveMaxTimeout: 1,
    });

    process.env.PROXY_KEEPALIVE_TIMEOUT_MS = "2500";
    expect(resolveProxyKeepAliveTimeouts("socks5://res-any:pw@gate.ghostproxies.net:1080", false)).toEqual({
      keepAliveTimeout: 2500,
      keepAliveMaxTimeout: 2500,
    });
  });
});

describe("Native SOCKS dispatcher and proxyAwareFetch integration", () => {
  it("supports percent-encoded SOCKS5 passwords, negotiates http/1.1 ALPN, and handles HTTPS", async () => {
    const socks = await startSocks5Server({ expectedUser: "res-any", expectedPass: "p@ss:word#1" });
    try {
      const { createProxyDispatcher } = await import("../../open-sse/utils/proxyFetch.js");
      const { fetch: undiciFetch } = await import("undici");
      const proxyUrl = `socks5://res-any:${encodeURIComponent("p@ss:word#1")}@127.0.0.1:${socks.port}`;
      const dispatcher = await createProxyDispatcher(proxyUrl, { insecure: true });

      const res = await undiciFetch(`https://localhost:${httpsPort}/hello`, { dispatcher });
      const body = await res.json();
      await dispatcher.close();

      expect(res.status).toBe(200);
      expect(body).toEqual({ ok: true, alpn: "http/1.1", path: "/hello" });
      expect(socks.stats.authAttempts).toEqual([{ user: "res-any", pass: "p@ss:word#1" }]);
      expect(socks.stats.connectTargets[0]).toMatchObject({ host: "localhost", port: httpsPort, atyp: 0x03 });
    } finally {
      await closeServer(socks.server);
    }
  });

  it("supports socks5h://, socks4://, and socks4a:// schemes", async () => {
    const socks5 = await startSocks5Server({ expectedUser: "u", expectedPass: "p" });
    const socks4 = await startSocks4Server();
    try {
      const { createProxyDispatcher } = await import("../../open-sse/utils/proxyFetch.js");
      const { fetch: undiciFetch } = await import("undici");

      const d5h = await createProxyDispatcher(`socks5h://u:p@127.0.0.1:${socks5.port}`, { insecure: true });
      const r5h = await undiciFetch(`https://localhost:${httpsPort}/5h`, { dispatcher: d5h });
      expect((await r5h.json()).path).toBe("/5h");
      await d5h.close();

      const d4 = await createProxyDispatcher(`socks4://127.0.0.1:${socks4.port}`);
      const r4 = await undiciFetch(`http://127.0.0.1:${httpPort}/4`, { dispatcher: d4 });
      expect((await r4.json()).path).toBe("/4");
      await d4.close();

      const d4a = await createProxyDispatcher(`socks4a://127.0.0.1:${socks4.port}`, { insecure: true });
      const r4a = await undiciFetch(`https://localhost:${httpsPort}/4a`, { dispatcher: d4a });
      expect((await r4a.json()).path).toBe("/4a");
      expect(socks4.stats.targets.some((t) => t.isSocks4a && t.host === "localhost")).toBe(true);
      await d4a.close();
    } finally {
      await Promise.all([closeServer(socks5.server), closeServer(socks4.server)]);
    }
  });

  it("enforces connectTimeoutMs cleanly and destroys the socket without leaking", async () => {
    const slowSocks = await startSocks5Server({ connectDelayMs: 500 });
    try {
      const { createProxyDispatcher } = await import("../../open-sse/utils/proxyFetch.js");
      const { fetch: undiciFetch } = await import("undici");

      const dispatcher = await createProxyDispatcher(`socks5://127.0.0.1:${slowSocks.port}`, {
        insecure: true,
        connectTimeoutMs: 60,
      });

      let caught;
      try {
        await undiciFetch(`https://127.0.0.1:${httpsPort}/slow`, { dispatcher });
      } catch (err) {
        caught = err;
      }
      await dispatcher.close();

      expect(caught?.cause?.code).toBe("SOCKS_TIMEOUT");
      // Wait briefly for server-side close event to observe client socket destroy
      await new Promise((r) => setTimeout(r, 40));
      expect(slowSocks.stats.closedSockets).toBe(1);
    } finally {
      await closeServer(slowSocks.server);
    }
  });

  it("replays once on a fresh SOCKS5 tunnel when a rotating exit peer returns general failure (0x01)", async () => {
    const flakySocks = await startSocks5Server({
      expectedUser: "res-any",
      expectedPass: "gp_token",
      failFirstConnectReply: 0x01, // General SOCKS failure on attempt 1, succeeds on attempt 2
    });
    try {
      const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
      resetDirectDispatchersForTests();

      const res = await proxyAwareFetch(
        `http://127.0.0.1:${httpPort}/retry-ok`,
        { method: "GET" },
        {
          enabled: true,
          url: `socks5://res-any:gp_token@127.0.0.1:${flakySocks.port}`,
          strictProxy: true,
        }
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, plainHttp: true, path: "/retry-ok" });
      expect(flakySocks.stats.connections).toBe(2);
    } finally {
      await closeServer(flakySocks.server);
    }
  });

  it("does NOT replay on SOCKS5 authentication failure and honors strictProxy", async () => {
    const authSocks = await startSocks5Server({ expectedUser: "res-any", expectedPass: "real-secret" });
    try {
      const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
      resetDirectDispatchersForTests();

      await expect(
        proxyAwareFetch(
          `http://127.0.0.1:${httpPort}/bad-auth`,
          { method: "GET" },
          {
            enabled: true,
            url: `socks5://res-any:wrong-secret@127.0.0.1:${authSocks.port}`,
            strictProxy: true,
          }
        )
      ).rejects.toThrow(/strictProxy/);

      expect(authSocks.stats.connections).toBe(1);
    } finally {
      await closeServer(authSocks.server);
    }
  });

  it("testProxyUrl succeeds for socks5:// (with encoded credentials) and socks5h://, and rejects invalid URLs", async () => {
    const socks = await startSocks5Server({ expectedUser: "res-any", expectedPass: "gp@key:1" });
    try {
      const { testProxyUrl } = await import("../../src/lib/network/proxyTest.js");

      const res1 = await testProxyUrl({
        proxyUrl: `socks5://res-any:${encodeURIComponent("gp@key:1")}@127.0.0.1:${socks.port}`,
        testUrl: `https://localhost:${httpsPort}/health`,
        timeoutMs: 5000,
        insecure: true,
      });
      expect(res1.ok).toBe(true);
      expect(res1.status).toBe(200);

      const res2 = await testProxyUrl({
        proxyUrl: `socks5h://res-any:${encodeURIComponent("gp@key:1")}@127.0.0.1:${socks.port}`,
        testUrl: `https://localhost:${httpsPort}/health`,
        timeoutMs: 5000,
        insecure: true,
      });
      expect(res2.ok).toBe(true);

      const bad = await testProxyUrl({ proxyUrl: "ftp://invalid.example:21" });
      expect(bad.ok).toBe(false);
      expect(bad.status).toBe(400);
    } finally {
      await closeServer(socks.server);
    }
  });

  it("evictProxyDispatcher removes and closes cached proxy dispatchers", async () => {
    const socks = await startSocks5Server();
    const { proxyAwareFetch, evictProxyDispatcher, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();
    const proxyUrl = `socks5://127.0.0.1:${socks.port}`;
    try {
      const res1 = await proxyAwareFetch(`http://127.0.0.1:${httpPort}/a`, {}, { enabled: true, url: proxyUrl });
      expect(res1.status).toBe(200);
      await res1.text();

      evictProxyDispatcher(proxyUrl);

      const res2 = await proxyAwareFetch(`http://127.0.0.1:${httpPort}/b`, {}, { enabled: true, url: proxyUrl });
      expect(res2.status).toBe(200);
      await res2.text();

      // Loopback proxy pools keep-alive sockets for 4s, so eviction forces a fresh 2nd tunnel.
      expect(socks.stats.connections).toBe(2);
    } finally {
      evictProxyDispatcher(proxyUrl);
      await closeServer(socks.server);
    }
  });
});

describe("streamHandler terminated error cause logging and graceful close", () => {
  it("logs underlying error.cause on TypeError: terminated and closes cleanly with terminal payload", async () => {
    const { createStreamController, createDisconnectAwareStream } = await import("../../open-sse/utils/streamHandler.js");

    const logged = [];
    const log = {
      errorLine: (_tag, _sym, msg) => logged.push(msg),
      line: () => {},
    };
    const controller = createStreamController({ log, provider: "grok-cli", model: "grok-4.6-high" });

    const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    const terminatedErr = new TypeError("terminated", { cause });

    const brokenReadable = new ReadableStream({
      pull(ctrl) {
        ctrl.error(terminatedErr);
      },
    });
    const fakeTransform = {
      readable: brokenReadable,
      writable: { getWriter: () => ({ abort: () => Promise.resolve() }) },
    };

    const encoder = new TextEncoder();
    const outStream = createDisconnectAwareStream(
      fakeTransform,
      controller,
      () => encoder.encode('data: {"error":"upstream connection lost"}\n\n')
    );

    const reader = outStream.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(new TextDecoder().decode(value));
    }

    expect(chunks.join("")).toContain("upstream connection lost");
    expect(logged.length).toBe(1);
    expect(logged[0]).toContain("ERROR: terminated (cause: UND_ERR_SOCKET: other side closed)");
  });
});

describe("Proxy routing verification and exit IP probing", () => {
  it("reports mode=proxy on verified SOCKS5 routing and mode=direct-fallback when falling back", async () => {
    const socks = await startSocks5Server({ expectedUser: "res-any", expectedPass: "secret" });
    try {
      const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
      resetDirectDispatchersForTests();

      const routes = [];
      const okRes = await proxyAwareFetch(
        `http://127.0.0.1:${httpPort}/verified`,
        { method: "GET" },
        {
          enabled: true,
          url: `socks5://res-any:secret@127.0.0.1:${socks.port}`,
          strictProxy: true,
          onProxyRoute: (r) => routes.push(r),
        }
      );
      expect(okRes.status).toBe(200);
      await okRes.text();
      expect(routes[0]).toMatchObject({
        mode: "proxy",
        transport: "socks5",
        proxy: `socks5://127.0.0.1:${socks.port}`,
        strictProxy: true,
        status: 200,
      });

      // Wrong auth + strictProxy=false -> falls back to direct and reports direct-fallback!
      const fbRes = await proxyAwareFetch(
        `http://127.0.0.1:${httpPort}/leaked`,
        { method: "GET" },
        {
          enabled: true,
          url: `socks5://res-any:wrong@127.0.0.1:${socks.port}`,
          strictProxy: false,
          onProxyRoute: (r) => routes.push(r),
        }
      );
      expect(fbRes.status).toBe(200);
      await fbRes.text();
      expect(routes[1]).toMatchObject({
        mode: "direct-fallback",
        transport: "direct",
        strictProxy: false,
        status: 200,
      });
    } finally {
      await closeServer(socks.server);
    }
  });

  it("probes proxy exit IP via testProxyUrl and formats masked vs leak status accurately", async () => {
    const ipServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(req.url === "/direct" ? "103.10.20.30\n" : "73.142.88.19\n");
    });
    await new Promise((r) => ipServer.listen(0, "127.0.0.1", r));
    const ipPort = ipServer.address().port;

    const socks = await startSocks5Server({ expectedUser: "res-any", expectedPass: "secret" });
    try {
      const { testProxyUrl } = await import("../../src/lib/network/proxyTest.js");
      const { formatExitIpStatus, clearProxyExitIpCache } = await import("../../open-sse/utils/proxyExitIp.js");
      clearProxyExitIpCache();

      const res = await testProxyUrl({
        proxyUrl: `socks5://res-any:secret@127.0.0.1:${socks.port}`,
        testUrl: `https://localhost:${httpsPort}/health`,
        timeoutMs: 5000,
        insecure: true,
        exitIpProbeUrls: [`http://127.0.0.1:${ipPort}/proxy`],
        directIpProbeUrls: [`http://127.0.0.1:${ipPort}/direct`],
      });

      expect(res.ok).toBe(true);
      expect(res.exitIp).toBe("73.142.88.19");
      expect(res.directIp).toBe("103.10.20.30");
      expect(res.masked).toBe(true);

      expect(formatExitIpStatus({ exitIp: "73.142.88.19", directIp: "103.10.20.30" }))
        .toBe("exitIP=73.142.88.19 (masked, direct=103.10.20.30)");
      expect(formatExitIpStatus({ exitIp: "103.10.20.30", directIp: "103.10.20.30" }))
        .toBe("exitIP=103.10.20.30 (MATCHES direct=103.10.20.30!)");
    } finally {
      await Promise.all([closeServer(socks.server), closeServer(ipServer)]);
    }
  });
});
