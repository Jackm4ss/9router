import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import {
  PROXY_TCP_KEEPALIVE_MS,
  PROXY_CONNECT_TIMEOUT_MS,
  PROXY_BODY_TIMEOUT_MS,
} from "../config/runtimeConfig.js";

const SOCKS_PROTOCOLS = new Set(["socks:", "socks5:", "socks5h:", "socks4:", "socks4a:"]);

const SOCKS5_VERSION = 0x05;
const SOCKS4_VERSION = 0x04;
const SOCKS_CMD_CONNECT = 0x01;

const SOCKS5_AUTH_NO_AUTH = 0x00;
const SOCKS5_AUTH_USERPASS = 0x02;
const SOCKS5_AUTH_NO_ACCEPTABLE = 0xff;

const SOCKS5_ATYP_IPV4 = 0x01;
const SOCKS5_ATYP_DOMAIN = 0x03;
const SOCKS5_ATYP_IPV6 = 0x04;

const SOCKS5_REPLY_MESSAGES = {
  0x01: "General SOCKS server failure",
  0x02: "Connection not allowed by ruleset",
  0x03: "Network unreachable",
  0x04: "Host unreachable",
  0x05: "Connection refused",
  0x06: "TTL expired",
  0x07: "Command not supported",
  0x08: "Address type not supported",
};

const SOCKS4_REPLY_GRANTED = 0x5a;
const SOCKS4_REPLY_MESSAGES = {
  0x5b: "Request rejected or failed",
  0x5c: "Request rejected because SOCKS server cannot connect to identd",
  0x5d: "Request rejected because client program and identd report different user-ids",
};

const noop = () => {};

function safeDecodeURIComponent(value) {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function makeSocksError(message, code) {
  const err = new Error(message);
  err.name = "SocksProxyError";
  err.code = code;
  return err;
}

function stripIpv6Brackets(hostname) {
  if (typeof hostname === "string" && hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

export function isSocksProxyUrl(proxyUrl) {
  if (!proxyUrl) return false;
  try {
    const parsed = proxyUrl instanceof URL ? proxyUrl : new URL(String(proxyUrl));
    return SOCKS_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

export function parseSocksProxyUrl(proxyUrl) {
  const parsed = proxyUrl instanceof URL ? proxyUrl : new URL(String(proxyUrl));
  const protocol = parsed.protocol.toLowerCase();
  if (!SOCKS_PROTOCOLS.has(protocol)) {
    throw makeSocksError(`Unsupported SOCKS proxy protocol: ${protocol}`, "UND_ERR_INVALID_ARG");
  }

  const host = stripIpv6Brackets(parsed.hostname);
  if (!host) {
    throw makeSocksError("SOCKS proxy hostname is required", "UND_ERR_INVALID_ARG");
  }

  const port = parsed.port ? parseInt(parsed.port, 10) : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw makeSocksError(`Invalid SOCKS proxy port: ${parsed.port}`, "UND_ERR_INVALID_ARG");
  }

  const version = protocol === "socks4:" || protocol === "socks4a:" ? 4 : 5;
  // SOCKS5/5h/socks/4a resolve target hostnames remotely on the proxy (prevents local DNS leaks
  // and ISP DNS spoofing). Only explicit socks4:// resolves IPv4 locally per protocol spec.
  const remoteDns = protocol !== "socks4:";

  return {
    protocol,
    version,
    remoteDns,
    host,
    port,
    username: safeDecodeURIComponent(parsed.username),
    password: safeDecodeURIComponent(parsed.password),
  };
}

function encodeIpv4(ip) {
  const parts = ip.split(".").map((n) => parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw makeSocksError(`Invalid IPv4 address: ${ip}`, "UND_ERR_INVALID_ARG");
  }
  return Buffer.from(parts);
}

function encodeIpv6(ip) {
  const buf = Buffer.alloc(16);
  let normalized = ip;

  // Expand IPv4-embedded tail (e.g. ::ffff:127.0.0.1)
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    const v4 = encodeIpv4(normalized.slice(lastColon + 1));
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColon = normalized.indexOf("::");
  if (doubleColon !== -1) {
    const left = normalized.slice(0, doubleColon);
    const right = normalized.slice(doubleColon + 2);
    const leftParts = left ? left.split(":") : [];
    const rightParts = right ? right.split(":") : [];
    let offset = 0;
    for (const part of leftParts) {
      buf.writeUInt16BE(parseInt(part, 16), offset);
      offset += 2;
    }
    offset = 16 - rightParts.length * 2;
    for (const part of rightParts) {
      buf.writeUInt16BE(parseInt(part, 16), offset);
      offset += 2;
    }
  } else {
    const parts = normalized.split(":");
    for (let i = 0; i < 8; i++) {
      buf.writeUInt16BE(parseInt(parts[i] || "0", 16), i * 2);
    }
  }
  return buf;
}

function buildSocks5ConnectPacket(targetHost, targetPort) {
  let atyp;
  let addrBuf;

  if (net.isIPv4(targetHost)) {
    atyp = SOCKS5_ATYP_IPV4;
    addrBuf = encodeIpv4(targetHost);
  } else if (net.isIPv6(targetHost)) {
    atyp = SOCKS5_ATYP_IPV6;
    addrBuf = encodeIpv6(targetHost);
  } else {
    const domainBytes = Buffer.from(targetHost, "utf8");
    if (domainBytes.length === 0 || domainBytes.length > 255) {
      throw makeSocksError("Target hostname length invalid for SOCKS5", "UND_ERR_INVALID_ARG");
    }
    atyp = SOCKS5_ATYP_DOMAIN;
    addrBuf = Buffer.concat([Buffer.from([domainBytes.length]), domainBytes]);
  }

  const packet = Buffer.allocUnsafe(4 + addrBuf.length + 2);
  packet[0] = SOCKS5_VERSION;
  packet[1] = SOCKS_CMD_CONNECT;
  packet[2] = 0x00;
  packet[3] = atyp;
  addrBuf.copy(packet, 4);
  packet.writeUInt16BE(targetPort, 4 + addrBuf.length);
  return packet;
}

/**
 * Buffered byte reader over a net.Socket during SOCKS handshake.
 * Detaches every temporary listener when done and returns any unread trailing bytes.
 */
function createHandshakeReader(socket) {
  let buf = Buffer.alloc(0);
  let closed = false;
  let pendingError = null;
  let waiter = null;

  const wake = () => {
    if (!waiter) return;
    const { minBytes, resolve, reject } = waiter;
    if (buf.length >= minBytes) {
      waiter = null;
      resolve(buf);
      return;
    }
    if (pendingError) {
      const err = pendingError;
      waiter = null;
      reject(err);
      return;
    }
    if (closed) {
      waiter = null;
      reject(makeSocksError("SOCKS proxy closed connection during handshake", "SOCKS_TUNNEL_CLOSED"));
    }
  };

  const onData = (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    wake();
  };

  const onError = (err) => {
    pendingError = err;
    wake();
  };

  const onClose = () => {
    closed = true;
    wake();
  };

  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);

  return {
    readAtLeast(minBytes) {
      if (buf.length >= minBytes) return Promise.resolve(buf);
      if (pendingError) return Promise.reject(pendingError);
      if (closed) {
        return Promise.reject(makeSocksError("SOCKS proxy closed connection during handshake", "SOCKS_TUNNEL_CLOSED"));
      }
      return new Promise((resolve, reject) => {
        waiter = { minBytes, resolve, reject };
      });
    },
    consume(n) {
      const slice = buf.subarray(0, n);
      buf = buf.subarray(n);
      return slice;
    },
    abort(err) {
      pendingError = err;
      wake();
    },
    detach() {
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      const leftover = buf;
      buf = Buffer.alloc(0);
      return leftover;
    },
  };
}

async function performSocks5Handshake(socket, reader, proxy, targetHost, targetPort) {
  const hasAuth = Boolean(proxy.username || proxy.password);
  const methods = hasAuth
    ? [SOCKS5_AUTH_USERPASS, SOCKS5_AUTH_NO_AUTH]
    : [SOCKS5_AUTH_NO_AUTH];

  socket.write(Buffer.from([SOCKS5_VERSION, methods.length, ...methods]));

  await reader.readAtLeast(2);
  const greetingReply = reader.consume(2);
  if (greetingReply[0] !== SOCKS5_VERSION) {
    throw makeSocksError(`Invalid SOCKS5 version in greeting reply: ${greetingReply[0]}`, "SOCKS5_VERSION");
  }

  const chosenMethod = greetingReply[1];
  if (chosenMethod === SOCKS5_AUTH_NO_ACCEPTABLE) {
    throw makeSocksError("SOCKS5 proxy rejected all authentication methods", "SOCKS5_AUTH_REJECTED");
  }

  if (chosenMethod === SOCKS5_AUTH_USERPASS) {
    const userBuf = Buffer.from(proxy.username || "", "utf8");
    const passBuf = Buffer.from(proxy.password || "", "utf8");
    if (userBuf.length > 255 || passBuf.length > 255) {
      throw makeSocksError("SOCKS5 username or password exceeds 255 bytes", "UND_ERR_INVALID_ARG");
    }

    const authPacket = Buffer.allocUnsafe(3 + userBuf.length + passBuf.length);
    authPacket[0] = 0x01; // RFC 1929 sub-negotiation version
    authPacket[1] = userBuf.length;
    userBuf.copy(authPacket, 2);
    authPacket[2 + userBuf.length] = passBuf.length;
    passBuf.copy(authPacket, 3 + userBuf.length);
    socket.write(authPacket);

    await reader.readAtLeast(2);
    const authReply = reader.consume(2);
    if (authReply[0] !== 0x01) {
      throw makeSocksError(`Invalid SOCKS5 auth sub-negotiation version: ${authReply[0]}`, "SOCKS5_VERSION");
    }
    if (authReply[1] !== 0x00) {
      throw makeSocksError("SOCKS5 username/password authentication failed", "SOCKS5_AUTH_FAILED");
    }
  } else if (chosenMethod !== SOCKS5_AUTH_NO_AUTH) {
    throw makeSocksError(`Unsupported SOCKS5 authentication method: ${chosenMethod}`, "SOCKS5_AUTH_METHOD");
  }

  socket.write(buildSocks5ConnectPacket(targetHost, targetPort));

  const headerBuf = await reader.readAtLeast(4);
  if (headerBuf[0] !== SOCKS5_VERSION) {
    throw makeSocksError(`Invalid SOCKS5 version in connect reply: ${headerBuf[0]}`, "SOCKS5_VERSION");
  }

  const replyCode = headerBuf[1];
  const atyp = headerBuf[3];
  let replyLen = 4;

  if (atyp === SOCKS5_ATYP_IPV4) {
    replyLen += 4 + 2;
  } else if (atyp === SOCKS5_ATYP_DOMAIN) {
    const domainLenBuf = await reader.readAtLeast(5);
    replyLen += 1 + domainLenBuf[4] + 2;
  } else if (atyp === SOCKS5_ATYP_IPV6) {
    replyLen += 16 + 2;
  } else {
    throw makeSocksError(`Invalid SOCKS5 address type in reply: ${atyp}`, "SOCKS5_VERSION");
  }

  await reader.readAtLeast(replyLen);
  reader.consume(replyLen);

  if (replyCode !== 0x00) {
    const detail = SOCKS5_REPLY_MESSAGES[replyCode] || `Unknown reply code ${replyCode}`;
    throw makeSocksError(`SOCKS5 connect failed: ${detail}`, `SOCKS5_REPLY_${replyCode}`);
  }
}

async function performSocks4Handshake(socket, reader, proxy, targetHost, targetPort) {
  let ipBuf;
  let domainBytes = null;

  if (net.isIPv4(targetHost)) {
    ipBuf = encodeIpv4(targetHost);
  } else if (!proxy.remoteDns) {
    const resolved = await dns.promises.lookup(targetHost, { family: 4 });
    ipBuf = encodeIpv4(resolved.address);
  } else {
    // SOCKS4a: magic IP 0.0.0.1 + trailing NUL-terminated domain
    ipBuf = Buffer.from([0x00, 0x00, 0x00, 0x01]);
    domainBytes = Buffer.from(targetHost, "utf8");
  }

  const userBuf = Buffer.from(proxy.username || "", "utf8");
  const extraLen = domainBytes ? domainBytes.length + 1 : 0;
  const packet = Buffer.allocUnsafe(8 + userBuf.length + 1 + extraLen);
  packet[0] = SOCKS4_VERSION;
  packet[1] = SOCKS_CMD_CONNECT;
  packet.writeUInt16BE(targetPort, 2);
  ipBuf.copy(packet, 4);
  userBuf.copy(packet, 8);
  packet[8 + userBuf.length] = 0x00;
  if (domainBytes) {
    domainBytes.copy(packet, 9 + userBuf.length);
    packet[9 + userBuf.length + domainBytes.length] = 0x00;
  }

  socket.write(packet);

  await reader.readAtLeast(8);
  const reply = reader.consume(8);
  if (reply[0] !== 0x00 || reply[1] !== SOCKS4_REPLY_GRANTED) {
    const detail = SOCKS4_REPLY_MESSAGES[reply[1]] || `SOCKS4 reply code 0x${reply[1].toString(16)}`;
    throw makeSocksError(`SOCKS4 connect failed: ${detail}`, "SOCKS4_REJECTED");
  }
}

/**
 * Create an undici-compatible `connect(opts, callback)` function that tunnels
 * HTTP/HTTPS through a SOCKS4/4a/5/5h proxy with aggressive TCP keep-alive,
 * proper ALPN/ECDH TLS upgrade, percent-decoded auth, and leak-free timeouts.
 */
export function createSocksConnector(proxyUrl, {
  requestTls = {},
  tcpKeepAliveMs = PROXY_TCP_KEEPALIVE_MS,
  connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
  eyeballsConnect = { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 },
} = {}) {
  const proxy = parseSocksProxyUrl(proxyUrl);
  const effectiveTimeoutMs = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0
    ? connectTimeoutMs
    : PROXY_CONNECT_TIMEOUT_MS;
  const effectiveTcpKeepAliveMs = Number.isFinite(tcpKeepAliveMs) && tcpKeepAliveMs > 0
    ? tcpKeepAliveMs
    : PROXY_TCP_KEEPALIVE_MS;

  return function connect({ hostname, host, protocol, port, servername }, callback) {
    const targetHost = stripIpv6Brackets(hostname || host || "");
    const targetPort = Number(port) || (protocol === "https:" ? 443 : 80);

    let settled = false;
    let rawSocket = null;
    let tlsSocket = null;
    let reader = null;
    let timer = null;

    const cleanupOnError = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try { reader?.detach(); } catch { /* ignore */ }
      if (tlsSocket && !tlsSocket.destroyed) {
        tlsSocket.on("error", noop);
        tlsSocket.destroy();
      }
      if (rawSocket && !rawSocket.destroyed) {
        rawSocket.on("error", noop);
        rawSocket.destroy();
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupOnError();
      callback(err);
    };

    const succeed = (socket) => {
      if (settled) {
        socket.on("error", noop);
        socket.destroy();
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      callback(null, socket);
    };

    timer = setTimeout(() => {
      const timeoutErr = makeSocksError(
        `SOCKS proxy connect timed out after ${effectiveTimeoutMs}ms`,
        "SOCKS_TIMEOUT"
      );
      reader?.abort(timeoutErr);
      fail(timeoutErr);
    }, effectiveTimeoutMs);

    (async () => {
      rawSocket = net.connect({
        ...eyeballsConnect,
        host: proxy.host,
        port: proxy.port,
        highWaterMark: 64 * 1024,
      });

      rawSocket.setNoDelay(true);
      rawSocket.setKeepAlive(true, effectiveTcpKeepAliveMs);

      await new Promise((resolve, reject) => {
        const onConnect = () => {
          rawSocket.removeListener("error", onErr);
          rawSocket.removeListener("close", onClose);
          resolve();
        };
        const onErr = (err) => {
          rawSocket.removeListener("connect", onConnect);
          rawSocket.removeListener("close", onClose);
          reject(err);
        };
        const onClose = () => {
          rawSocket.removeListener("connect", onConnect);
          rawSocket.removeListener("error", onErr);
          reject(makeSocksError("SOCKS proxy closed connection before handshake", "SOCKS_TUNNEL_CLOSED"));
        };
        rawSocket.once("connect", onConnect);
        rawSocket.once("error", onErr);
        rawSocket.once("close", onClose);
      });

      if (settled) return;

      reader = createHandshakeReader(rawSocket);
      if (proxy.version === 5) {
        await performSocks5Handshake(rawSocket, reader, proxy, targetHost, targetPort);
      } else {
        await performSocks4Handshake(rawSocket, reader, proxy, targetHost, targetPort);
      }

      if (settled) return;

      const leftover = reader.detach();
      reader = null;
      rawSocket.pause();
      if (leftover.length > 0) {
        rawSocket.unshift(leftover);
      }
      // Ensure low-latency & keepalive probes stay active across long SSE streams
      rawSocket.setNoDelay(true);
      rawSocket.setKeepAlive(true, effectiveTcpKeepAliveMs);

      if (protocol !== "https:") {
        succeed(rawSocket);
        return;
      }

      const { servername: reqTlsServername, ...safeRequestTls } = requestTls || {};
      const rawSni = servername || reqTlsServername || (!net.isIP(targetHost) ? targetHost : undefined);
      const sni = rawSni && !net.isIP(rawSni) ? rawSni : undefined;

      tlsSocket = tls.connect({
        highWaterMark: 16384,
        ...safeRequestTls,
        socket: rawSocket,
        ...(sni ? { servername: sni } : {}),
        ALPNProtocols: ["http/1.1"],
      });
      tlsSocket.setNoDelay(true);

      await new Promise((resolve, reject) => {
        const onSecure = () => {
          tlsSocket.removeListener("error", onErr);
          tlsSocket.removeListener("close", onClose);
          resolve();
        };
        const onErr = (err) => {
          tlsSocket.removeListener("secureConnect", onSecure);
          tlsSocket.removeListener("close", onClose);
          reject(err);
        };
        const onClose = () => {
          tlsSocket.removeListener("secureConnect", onSecure);
          tlsSocket.removeListener("error", onErr);
          reject(makeSocksError("TLS connection closed before handshake completed", "SOCKS_TUNNEL_CLOSED"));
        };
        tlsSocket.once("secureConnect", onSecure);
        tlsSocket.once("error", onErr);
        tlsSocket.once("close", onClose);
      });

      if (settled) return;
      succeed(tlsSocket);
    })().catch(fail);
  };
}

/**
 * Create an undici Agent backed by our native SOCKS connector.
 * Unlike undici's experimental Socks5ProxyAgent, this honors keepAliveTimeout,
 * keepAliveMaxTimeout, bodyTimeout, headersTimeout, ALPN, ECDH curves, TCP
 * keepalive probes, socks5h/socks4/socks4a, and percent-encoded credentials.
 */
export async function createSocksDispatcher(proxyUrl, {
  requestTls = {},
  keepAliveTimeout,
  keepAliveMaxTimeout,
  bodyTimeout = PROXY_BODY_TIMEOUT_MS,
  headersTimeout,
  tcpKeepAliveMs = PROXY_TCP_KEEPALIVE_MS,
  connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
  eyeballsConnect,
} = {}) {
  const { Agent } = await import("undici");
  const connect = createSocksConnector(proxyUrl, {
    requestTls,
    tcpKeepAliveMs,
    connectTimeoutMs,
    eyeballsConnect,
  });

  return new Agent({
    connect,
    ...(keepAliveTimeout != null ? { keepAliveTimeout } : {}),
    ...(keepAliveMaxTimeout != null ? { keepAliveMaxTimeout } : {}),
    ...(bodyTimeout != null ? { bodyTimeout } : {}),
    ...(headersTimeout != null ? { headersTimeout } : {}),
  });
}
