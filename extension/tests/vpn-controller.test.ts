import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  VpnController,
  computeActionIndicator,
  type PersistenceAdapter,
  type VpnProviderAdapter,
  type WasmHostAdapter,
} from "../src/background/vpn-controller.ts";
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts";
import type { ChromeOSVpnParameters, ExtensionSettings } from "../src/shared/types.ts";

function createHarness(chromeOSSupported = true) {
  const createdConfigs: string[] = [];
  const appliedParams: ChromeOSVpnParameters[] = [];
  const stateNotifications: Array<"connected" | "failure"> = [];
  const packetsToOS: Uint8Array[] = [];
  const packetsToWasm: Uint8Array[] = [];
  const openedTabs: string[] = [];
  let startCalls = 0;

  let storedSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  let storedConfigId: string | null = null;
  const ipnState: Record<string, string> = {};

  const vpn: VpnProviderAdapter = {
    isSupported: () => chromeOSSupported,
    async createConfig(name: string) {
      createdConfigs.push(name);
      return `cfg-${createdConfigs.length}`;
    },
    async destroyConfig() {},
    async setParameters(params) {
      appliedParams.push(params);
    },
    async notifyConnectionStateChanged(state) {
      stateNotifications.push(state);
    },
    async sendPacket(buf) {
      packetsToOS.push(new Uint8Array(buf));
    },
  };

  const wasm: WasmHostAdapter = {
    async startNode() {
      startCalls++;
    },
    async stopNode() {},
    async login() {},
    async logout() {},
    async setTunnelActive() {},
    async getVpnParams() {
      return null;
    },
    sendPacketToWasm(pkt) {
      packetsToWasm.push(pkt);
    },
    async getStats() {
      return {
        rxPackets: packetsToWasm.length,
        rxBytes: packetsToWasm.reduce((a, b) => a + b.byteLength, 0),
        txPackets: packetsToOS.length,
        txBytes: packetsToOS.reduce((a, b) => a + b.byteLength, 0),
        droppedRx: 0,
        interceptedDns: 0,
      };
    },
  };

  const store: PersistenceAdapter = {
    async loadSettings() {
      return { ...storedSettings };
    },
    async saveSettings(s) {
      storedSettings = { ...s };
    },
    async loadIpnState() {
      return { ...ipnState };
    },
    async saveIpnStateEntry(k, v) {
      ipnState[k] = v;
    },
    async clearIpnState() {
      for (const k of Object.keys(ipnState)) delete ipnState[k];
    },
    async loadVpnConfigId() {
      return storedConfigId;
    },
    async saveVpnConfigId(id) {
      storedConfigId = id;
    },
    async openTab(url) {
      openedTabs.push(url);
    },
  };

  const controller = new VpnController(vpn, wasm, store);
  return {
    controller,
    createdConfigs,
    appliedParams,
    stateNotifications,
    packetsToOS,
    packetsToWasm,
    openedTabs,
    getStartCalls: () => startCalls,
  };
}

describe("VpnController ChromeOS lifecycle", () => {
  it("completes full ChromeOS connect -> auth -> setParameters -> packet roundtrip", async () => {
    const h = createHarness(true);
    await h.controller.init();

    const cfgId = await h.controller.createVpnProfile();
    assert.equal(cfgId, "cfg-1");
    assert.deepEqual(h.createdConfigs, ["MeshBook"]);

    // ChromeOS Quick Settings user clicks Connect
    await h.controller.handlePlatformMessage(cfgId, "connected");
    assert.equal(h.getStartCalls(), 1);
    assert.equal((await h.controller.getStatus()).vpnState, "connecting");

    // WASM boots and needs interactive login
    h.controller.handleWasmReady();
    await h.controller.handleWasmState("NeedsLogin");
    await h.controller.handleWasmBrowseToURL("https://login.tailscale.com/a/test");
    assert.deepEqual(h.openedTabs, ["https://login.tailscale.com/a/test"]);

    // Packets arriving from WASM before tunnel is established must be ignored safely
    await h.controller.handleWasmOutboundPacket(new Uint8Array([0x45, 0x00]));
    assert.equal(h.packetsToOS.length, 0);

    // Auth finishes -> Tailscale emits ChromeOS VPN params and enters Running
    const sampleParams: ChromeOSVpnParameters = {
      address: "100.64.1.2/32",
      mtu: "1280",
      inclusionList: ["100.64.0.0/10"],
      exclusionList: ["127.0.0.1/32"],
      dnsServers: ["100.100.100.100"],
      domainSearch: ["tail1234.ts.net"],
      reconnect: "true",
    };
    await h.controller.handleWasmVpnParams(JSON.stringify(sampleParams));
    await h.controller.handleWasmState("Running");

    assert.equal(h.appliedParams.length, 1);
    assert.equal(h.appliedParams[0].address, "100.64.1.2/32");
    assert.deepEqual(h.stateNotifications, ["connected"]);
    assert.equal((await h.controller.getStatus()).vpnState, "connected");

    // Bidirectional packet exchange (including sliced Uint8Array view)
    const osPkt = new Uint8Array([0x45, 0x00, 0x00, 0x20]).buffer;
    h.controller.handleOsPacket(osPkt);
    assert.equal(h.packetsToWasm.length, 1);
    assert.deepEqual([...h.packetsToWasm[0]], [0x45, 0x00, 0x00, 0x20]);

    const backing = new Uint8Array([0xff, 0x45, 0x00, 0x01, 0x02, 0xff]);
    const subview = backing.subarray(1, 5);
    await h.controller.handleWasmOutboundPacket(subview);
    assert.equal(h.packetsToOS.length, 1);
    assert.deepEqual([...h.packetsToOS[0]], [0x45, 0x00, 0x01, 0x02]);

    // Disconnect from ChromeOS Quick Settings
    await h.controller.handlePlatformMessage(cfgId, "disconnected");
    assert.equal((await h.controller.getStatus()).vpnState, "disconnected");
  });

  it("gracefully reports desktop diagnostics mode when vpnProvider is absent", async () => {
    const h = createHarness(false);
    await h.controller.init();
    const st = await h.controller.getStatus();
    assert.equal(st.isChromeOS, false);
    assert.equal(st.vpnState, "unsupported");
    await assert.rejects(() => h.controller.createVpnProfile());
  });

  it("computes distinct toolbar icon/badge states for every mode", () => {
    assert.equal(
      computeActionIndicator({
        isChromeOS: true,
        vpnState: "disconnected",
        ipnState: "Stopped",
        wasmLoaded: false,
        vpnParams: null,
        lastError: null,
      }).variant,
      "off"
    );

    const rdy = computeActionIndicator({
      isChromeOS: true,
      vpnState: "disconnected",
      ipnState: "Running",
      wasmLoaded: true,
      vpnParams: null,
      lastError: null,
    });
    assert.equal(rdy.variant, "ready");
    assert.equal(rdy.badgeText, "OFF");

    const login = computeActionIndicator({
      isChromeOS: true,
      vpnState: "connecting",
      ipnState: "NeedsLogin",
      wasmLoaded: true,
      vpnParams: null,
      lastError: null,
    });
    assert.equal(login.variant, "warn");
    assert.equal(login.badgeText, "!");

    const on = computeActionIndicator({
      isChromeOS: true,
      vpnState: "connected",
      ipnState: "Running",
      wasmLoaded: true,
      vpnParams: {
        address: "100.64.1.2/32",
        mtu: "1280",
        inclusionList: ["100.64.0.0/10"],
        exclusionList: ["127.0.0.1/32"],
        dnsServers: ["100.100.100.100"],
        reconnect: "true",
      },
      lastError: null,
    });
    assert.equal(on.variant, "ok");
    assert.equal(on.badgeText, "ON");
    assert.match(on.title, /100\.64\.1\.2/);

    const err = computeActionIndicator({
      isChromeOS: true,
      vpnState: "error",
      ipnState: "Stopped",
      wasmLoaded: false,
      vpnParams: null,
      lastError: "boom",
    });
    assert.equal(err.variant, "err");
    assert.equal(err.badgeText, "ERR");
  });

  it("enforces security invariants: rejects non-HTTPS auth URLs, redacts logs, and wipes authKey on Running", async () => {
    const h = createHarness(true);
    await h.controller.init();

    await h.controller.saveSettings({ authKey: "tskey-auth-secret-123" });
    const beforeRun = await h.controller.getStatus();
    assert.equal(beforeRun.hasAuthKey, true);
    assert.equal(beforeRun.settings.authKey, "");

    // Non-HTTPS BrowseToURL from a rogue control server must be rejected and never opened
    await h.controller.handlePlatformMessage("MeshBook", "connected");
    await h.controller.handleWasmBrowseToURL("javascript:alert(1)");
    await h.controller.handleWasmBrowseToURL("file:///etc/passwd");
    assert.deepEqual(h.openedTabs, []);

    // Valid HTTPS auth URL opens, but token path is redacted from logs
    await h.controller.handleWasmBrowseToURL("https://login.tailscale.com/a/supersecrettoken");
    assert.deepEqual(h.openedTabs, ["https://login.tailscale.com/a/supersecrettoken"]);
    const afterAuthPrompt = await h.controller.getStatus();
    assert.equal(
      afterAuthPrompt.logs.some((l) => l.includes("supersecrettoken")),
      false
    );

    // Reaching Running automatically wipes the pre-auth key from storage
    await h.controller.handleWasmState("Running");
    const afterRun = await h.controller.getStatus();
    assert.equal(afterRun.hasAuthKey, false);
    assert.equal(afterRun.settings.authKey, "");
  });
});
