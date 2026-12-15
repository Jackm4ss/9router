import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { hasActiveHostEntry } = require("../../src/mitm/dns/dnsConfig.js");

describe("MITM hosts-entry guard", () => {
  it("treats an active 127.0.0.1 entry as active, case-insensitively", () => {
    const content = "127.0.0.1 DAILY-CLOUDCODE-PA.GOOGLEAPIS.COM\r\n";
    expect(hasActiveHostEntry(content, "daily-cloudcode-pa.googleapis.com")).toBe(true);
  });

  it("treats a commented-out entry as inactive", () => {
    const content = "# 127.0.0.1 daily-cloudcode-pa.googleapis.com\r\n";
    expect(hasActiveHostEntry(content, "daily-cloudcode-pa.googleapis.com")).toBe(false);
  });

  it("accepts ::1 entries and ignores inline comments after the host", () => {
    const content = "::1 cloudcode-pa.googleapis.com # mitm entry\r\n";
    expect(hasActiveHostEntry(content, "cloudcode-pa.googleapis.com")).toBe(true);
  });

  it("ignores unrelated hosts and non-loopback addresses", () => {
    const content = "10.0.0.1 daily-cloudcode-pa.googleapis.com\r\n127.0.0.1 example.com\r\n";
    expect(hasActiveHostEntry(content, "daily-cloudcode-pa.googleapis.com")).toBe(false);
    expect(hasActiveHostEntry(content, "example.com")).toBe(true);
  });

  it("returns false for empty content", () => {
    expect(hasActiveHostEntry("", "daily-cloudcode-pa.googleapis.com")).toBe(false);
    expect(hasActiveHostEntry(null, "daily-cloudcode-pa.googleapis.com")).toBe(false);
  });
});

describe("MITM DNS watchdog (checkAndRestoreMitmDns)", () => {
  let mod;
  let getSettingsMock;
  let getMitmStatusMock;
  let restoreToolDNSMock;
  let hasDnsPrivilegeMock;

  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@/lib/localDb", () => ({
      cleanupProviderConnections: vi.fn(async () => {}),
      getSettings: (...args) => getSettingsMock(...args),
      updateSettings: vi.fn(async () => {}),
      getApiKeys: vi.fn(async () => [{ key: "sk-test", isActive: true }]),
    }));
    vi.doMock("@/lib/tunnel", () => ({
      enableTunnel: vi.fn(async () => {}),
      enableTailscale: vi.fn(async () => {}),
      isTunnelManuallyDisabled: vi.fn(() => false),
      isTunnelReconnecting: vi.fn(() => false),
      isTailscaleReconnecting: vi.fn(() => false),
      getTunnelService: vi.fn(() => ({ cancelToken: { cancelled: false }, spawnInProgress: false, lastRestartAt: 0 })),
      getTailscaleService: vi.fn(() => ({ cancelToken: { cancelled: false }, spawnInProgress: false, lastRestartAt: 0 })),
      setTunnelUnexpectedExitCallback: vi.fn(() => {}),
      killCloudflared: vi.fn(() => {}),
      isCloudflaredRunning: vi.fn(() => false),
      ensureCloudflared: vi.fn(async () => {}),
      isTailscaleRunning: vi.fn(() => false),
      isTailscaleRunningStrict: vi.fn(async () => false),
      isDaemonAlive: vi.fn(() => false),
      startFunnel: vi.fn(async () => {}),
      checkInternet: vi.fn(async () => true),
      RESTART_COOLDOWN_MS: 60000,
      NETWORK_SETTLE_MS: 0,
      WATCHDOG_INTERVAL_MS: 60000,
      NETWORK_CHECK_INTERVAL_MS: 60000,
      VIRTUAL_IFACE_REGEX: /virtual/i,
    }));
    vi.doMock("@/mitm/manager", async () => {
      // Keep the real checkAllDNSStatus so dnsStatus shapes stay honest.
      const actual = await vi.importActual("../../src/mitm/manager.js");
      return {
        ...actual,
        getMitmStatus: (...args) => getMitmStatusMock(...args),
        restoreToolDNS: (...args) => restoreToolDNSMock(...args),
        hasDnsPrivilege: (...args) => hasDnsPrivilegeMock(...args),
      };
    });
    vi.doMock("@/lib/mitmAliasCache", () => ({ syncToJson: vi.fn(async () => {}) }));
    vi.doMock("@/lib/mcp/stdioSseBridge", () => ({ killAllBridges: vi.fn(() => {}) }));

    getSettingsMock = vi.fn(async () => ({
      mitmEnabled: true,
      dnsToolEnabled: { antigravity: true },
      mitmSudoEncrypted: null,
    }));
    getMitmStatusMock = vi.fn(async () => ({
      running: true,
      pid: 4242,
      dnsStatus: { antigravity: false, copilot: false, kiro: false, cursor: false },
    }));
    restoreToolDNSMock = vi.fn(async () => {});
    hasDnsPrivilegeMock = vi.fn(async () => true);
  });

  afterEach(() => {
    vi.doUnmock("@/lib/localDb");
    vi.doUnmock("@/lib/tunnel");
    vi.doUnmock("@/mitm/manager");
    vi.doUnmock("@/lib/mitmAliasCache");
    vi.doUnmock("@/lib/mcp/stdioSseBridge");
  });

  async function loadWatchdog() {
    mod = await import("../../src/shared/services/initializeApp.js");
    return mod;
  }

  it("restores dropped DNS when server runs, tool enabled, and privileged", async () => {
    const { checkAndRestoreMitmDns } = await loadWatchdog();
    getMitmStatusMock
      .mockResolvedValueOnce({
        running: true,
        dnsStatus: { antigravity: false, copilot: false, kiro: false, cursor: false },
      })
      .mockResolvedValueOnce({
        running: true,
        dnsStatus: { antigravity: true, copilot: false, kiro: false, cursor: false },
      });

    const result = await checkAndRestoreMitmDns();
    expect(result).toEqual({ checked: true, missing: ["antigravity"], restored: ["antigravity"] });
    expect(restoreToolDNSMock).toHaveBeenCalledTimes(1);
    expect(hasDnsPrivilegeMock).toHaveBeenCalledTimes(1);
  });

  it("never writes hosts while the MITM server is down", async () => {
    const { checkAndRestoreMitmDns } = await loadWatchdog();
    getMitmStatusMock.mockResolvedValueOnce({
      running: false,
      dnsStatus: { antigravity: false, copilot: false, kiro: false, cursor: false },
    });

    const result = await checkAndRestoreMitmDns();
    expect(result).toEqual({ checked: true, restored: [] });
    expect(restoreToolDNSMock).not.toHaveBeenCalled();
    expect(hasDnsPrivilegeMock).not.toHaveBeenCalled();
  });

  it("does not restore (no UAC/sudo prompt) when unprivileged", async () => {
    const { checkAndRestoreMitmDns } = await loadWatchdog();
    hasDnsPrivilegeMock.mockResolvedValueOnce(false);

    const result = await checkAndRestoreMitmDns();
    expect(result).toEqual({ checked: true, missing: ["antigravity"], restored: [] });
    expect(restoreToolDNSMock).not.toHaveBeenCalled();
  });

  it("is a no-op when DNS is already active", async () => {
    const { checkAndRestoreMitmDns } = await loadWatchdog();
    getMitmStatusMock.mockResolvedValueOnce({
      running: true,
      dnsStatus: { antigravity: true, copilot: false, kiro: false, cursor: false },
    });

    const result = await checkAndRestoreMitmDns();
    expect(result).toEqual({ checked: true, restored: [] });
    expect(restoreToolDNSMock).not.toHaveBeenCalled();
    expect(hasDnsPrivilegeMock).not.toHaveBeenCalled();
  });

  it("is a no-op when MITM is disabled in settings", async () => {
    const { checkAndRestoreMitmDns } = await loadWatchdog();
    getSettingsMock.mockResolvedValueOnce({
      mitmEnabled: false,
      dnsToolEnabled: { antigravity: true },
    });

    const result = await checkAndRestoreMitmDns();
    expect(result).toEqual({ checked: true, restored: [] });
    expect(getMitmStatusMock).not.toHaveBeenCalled();
    expect(restoreToolDNSMock).not.toHaveBeenCalled();
  });
});
