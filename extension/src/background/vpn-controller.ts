import type {
  ChromeOSVpnParameters,
  ExtensionSettings,
  IPNState,
  NetMapSnapshot,
  StatusSnapshot,
  TunnelStats,
  VpnTunnelState,
} from "../shared/types.ts";
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  validateAuthBrowseUrl,
} from "../shared/settings.ts";

const MAX_LOG_LINES = 200;

export interface VpnProviderAdapter {
  isSupported(): boolean;
  createConfig(name: string): Promise<string>;
  destroyConfig(id: string): Promise<void>;
  setParameters(params: ChromeOSVpnParameters): Promise<void>;
  notifyConnectionStateChanged(state: "connected" | "failure"): Promise<void>;
  sendPacket(data: ArrayBuffer): Promise<void>;
}

export interface WasmHostAdapter {
  startNode(
    settings: ExtensionSettings,
    persistedState: Record<string, string>
  ): Promise<void>;
  stopNode(): Promise<void>;
  login(): Promise<void>;
  logout(): Promise<void>;
  setTunnelActive(active: boolean): Promise<void>;
  getVpnParams(): Promise<ChromeOSVpnParameters | null>;
  sendPacketToWasm(packet: Uint8Array): void;
  getStats(): Promise<TunnelStats | null>;
}

export interface PersistenceAdapter {
  loadSettings(): Promise<ExtensionSettings>;
  saveSettings(settings: ExtensionSettings): Promise<void>;
  loadIpnState(): Promise<Record<string, string>>;
  saveIpnStateEntry(key: string, value: string): Promise<void>;
  clearIpnState(): Promise<void>;
  loadVpnConfigId(): Promise<string | null>;
  saveVpnConfigId(id: string | null): Promise<void>;
  openTab(url: string): Promise<void>;
}

const EMPTY_STATS: TunnelStats = {
  rxPackets: 0,
  rxBytes: 0,
  txPackets: 0,
  txBytes: 0,
  droppedRx: 0,
  interceptedDns: 0,
};

export interface ActionIndicator {
  variant: "off" | "ready" | "warn" | "ok" | "err";
  badgeText: string;
  badgeColor: string;
  title: string;
}

export function computeActionIndicator(
  st: Pick<
    StatusSnapshot,
    "isChromeOS" | "vpnState" | "ipnState" | "wasmLoaded" | "vpnParams" | "lastError"
  >
): ActionIndicator {
  if (st.vpnState === "connected") {
    const ip = st.vpnParams?.address?.replace(/\/\d+$/, "") ?? "";
    return {
      variant: "ok",
      badgeText: "ON",
      badgeColor: "#1f9d55",
      title: ip
        ? `MeshBook — VPN Connected (${ip})`
        : "MeshBook — VPN Connected",
    };
  }
  if (st.vpnState === "error") {
    return {
      variant: "err",
      badgeText: "ERR",
      badgeColor: "#d93848",
      title: st.lastError
        ? `MeshBook — Error: ${st.lastError}`
        : "MeshBook — VPN Error",
    };
  }
  if (st.ipnState === "NeedsLogin" || st.ipnState === "NeedsMachineAuth") {
    return {
      variant: "warn",
      badgeText: "!",
      badgeColor: "#d98a12",
      title:
        st.ipnState === "NeedsLogin"
          ? "MeshBook — Sign in required"
          : "MeshBook — Machine approval required",
    };
  }
  if (st.vpnState === "connecting" || st.ipnState === "Starting") {
    return {
      variant: "warn",
      badgeText: "...",
      badgeColor: "#d98a12",
      title: "MeshBook — Connecting...",
    };
  }
  if (st.ipnState === "Running" && st.wasmLoaded) {
    return {
      variant: "ready",
      badgeText: st.isChromeOS ? "OFF" : "WASM",
      badgeColor: "#3b7cf0",
      title: st.isChromeOS
        ? "MeshBook — Signed in, ChromeOS VPN is OFF (toggle ON in Quick Settings → VPN)"
        : "MeshBook — Running (Desktop Diagnostics Mode)",
    };
  }
  return {
    variant: "off",
    badgeText: "",
    badgeColor: "#5c6a82",
    title: "MeshBook — Disconnected",
  };
}

/**
 * Pure, testable controller for ChromeOS chrome.vpnProvider + Tailscale WASM lifecycle.
 */
export class VpnController {
  private readonly vpn: VpnProviderAdapter;
  private readonly wasm: WasmHostAdapter;
  private readonly store: PersistenceAdapter;
  private readonly onIndicatorChange?: (indicator: ActionIndicator) => void;

  private settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  private vpnConfigId: string | null = null;
  private activePlatformConfigId: string | null = null;
  private vpnState: VpnTunnelState = "unconfigured";
  private ipnState: IPNState = "NoState";
  private wasmLoaded = false;
  private tunnelEstablished = false;
  private applyingParams = false;
  private browseToURL: string | null = null;
  private lastOpenedAuthURL: string | null = null;
  private netMap: NetMapSnapshot | null = null;
  private vpnParams: ChromeOSVpnParameters | null = null;
  private stats: TunnelStats = { ...EMPTY_STATS };
  private lastError: string | null = null;
  private logs: string[] = [];

  constructor(
    vpn: VpnProviderAdapter,
    wasm: WasmHostAdapter,
    store: PersistenceAdapter,
    onIndicatorChange?: (indicator: ActionIndicator) => void
  ) {
    this.vpn = vpn;
    this.wasm = wasm;
    this.store = store;
    this.onIndicatorChange = onIndicatorChange;
    this.vpnState = vpn.isSupported() ? "unconfigured" : "unsupported";
  }

  private emitIndicator(): void {
    if (!this.onIndicatorChange) return;
    this.onIndicatorChange(
      computeActionIndicator({
        isChromeOS: this.vpn.isSupported(),
        vpnState: this.vpnState,
        ipnState: this.ipnState,
        wasmLoaded: this.wasmLoaded,
        vpnParams: this.vpnParams,
        lastError: this.lastError,
      })
    );
  }

  async init(): Promise<void> {
    this.settings = normalizeSettings(await this.store.loadSettings());
    this.vpnConfigId = await this.store.loadVpnConfigId();

    if (!this.vpn.isSupported()) {
      this.vpnState = "unsupported";
      this.addLog(
        "chrome.vpnProvider not available (not ChromeOS); running in desktop diagnostics mode."
      );
      return;
    }

    if (this.vpnConfigId) {
      this.vpnState = "disconnected";
    } else {
      this.vpnState = "unconfigured";
    }
    this.emitIndicator();
  }

  async createVpnProfile(): Promise<string> {
    if (!this.vpn.isSupported()) {
      const msg = "chrome.vpnProvider is only available on ChromeOS.";
      this.lastError = msg;
      this.addLog(msg);
      throw new Error(msg);
    }
    const name = this.settings.vpnConfigName || "MeshBook";
    this.addLog(`Requesting ChromeOS VPN profile "${name}"...`);

    if (this.vpnConfigId) {
      try {
        await this.vpn.destroyConfig(this.vpnConfigId);
      } catch (err) {
        this.addLog(`destroyConfig(${this.vpnConfigId}) ignored: ${String(err)}`);
      }
    }

    try {
      const id = await this.vpn.createConfig(name);
      if (!id) {
        throw new Error(
          "chrome.vpnProvider.createConfig returned an empty config ID."
        );
      }
      this.vpnConfigId = id;
      await this.store.saveVpnConfigId(id);
      if (this.vpnState === "unconfigured" || this.vpnState === "error") {
        this.vpnState = "disconnected";
      }
      this.lastError = null;
      this.addLog(`Created ChromeOS VPN profile "${name}" (id=${id}).`);
      return id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.addLog(`chrome.vpnProvider.createConfig("${name}") failed: ${msg}`);

      // ChromeOS Shill persists VPN configs across extension reloads and uses `name`
      // as the config ID. If it already exists, adopt it so the user can connect.
      if (/already\s+exists|not\s+unique|exists/i.test(msg)) {
        this.vpnConfigId = name;
        await this.store.saveVpnConfigId(name);
        if (this.vpnState === "unconfigured" || this.vpnState === "error") {
          this.vpnState = "disconnected";
        }
        this.lastError = null;
        this.addLog(`Adopted existing ChromeOS VPN profile "${name}".`);
        return name;
      }

      if (/invalid\s+profile/i.test(msg)) {
        this.lastError =
          "Create ChromeOS VPN failed: Invalid profile. ChromeOS restricts chrome.vpnProvider to the primary (first signed-in) user profile (not multi-sign-in secondary accounts or Guest/Incognito).";
        throw new Error(this.lastError);
      }

      this.lastError = `Create ChromeOS VPN failed: ${msg}`;
      throw new Error(this.lastError);
    }
  }

  async startNode(): Promise<void> {
    this.lastError = null;
    const persisted = await this.store.loadIpnState();
    this.addLog(`Starting Tailscale WASM node (${this.settings.controlURL})...`);
    await this.wasm.startNode(this.settings, persisted);
  }

  async stopNode(): Promise<void> {
    this.tunnelEstablished = false;
    this.wasmLoaded = false;
    this.ipnState = "Stopped";
    if (this.vpn.isSupported() && this.vpnState !== "unconfigured") {
      this.vpnState = "disconnected";
    }
    await this.wasm.stopNode();
    this.addLog("Stopped Tailscale WASM node.");
    this.emitIndicator();
  }

  async triggerLogin(): Promise<void> {
    if (!this.wasmLoaded) {
      await this.startNode();
    }
    if (this.browseToURL) {
      await this.store.openTab(this.browseToURL);
      return;
    }
    await this.wasm.login();
  }

  async triggerLogout(): Promise<void> {
    this.tunnelEstablished = false;
    this.browseToURL = null;
    this.netMap = null;
    this.vpnParams = null;
    if (this.wasmLoaded) {
      await this.wasm.logout();
    }
    await this.store.clearIpnState();
    this.addLog("Logged out and cleared local Tailscale node state.");
  }

  async saveSettings(raw: Record<string, unknown>): Promise<ExtensionSettings> {
    const prevName = this.settings.vpnConfigName;
    const merged = { ...this.settings, ...raw };
    // Preserve an existing authKey if the form submitted an empty placeholder field.
    if (
      typeof raw.authKey === "string" &&
      raw.authKey.trim() === "" &&
      this.settings.authKey
    ) {
      merged.authKey = this.settings.authKey;
    }
    this.settings = normalizeSettings(merged);
    await this.store.saveSettings(this.settings);
    this.addLog("Saved settings.");

    if (
      this.vpn.isSupported() &&
      this.vpnConfigId &&
      prevName !== this.settings.vpnConfigName &&
      !this.tunnelEstablished
    ) {
      await this.createVpnProfile();
    }
    return this.settings;
  }

  async clearPersistedState(): Promise<void> {
    await this.store.clearIpnState();
    this.netMap = null;
    this.vpnParams = null;
    this.browseToURL = null;
    this.addLog("Cleared saved Tailscale key/state from chrome.storage.local.");
  }

  // --- ChromeOS vpnProvider event handlers ---

  async handlePlatformMessage(
    configId: string,
    message: string,
    error?: string
  ): Promise<void> {
    this.addLog(
      `ChromeOS vpnProvider event: message=${message} id=${configId}${
        error ? ` error=${error}` : ""
      }`
    );

    if (message === "connected") {
      // ChromeOS is asking us to establish the tunnel now.
      this.activePlatformConfigId = configId;
      this.vpnConfigId = configId;
      await this.store.saveVpnConfigId(configId);
      this.vpnState = "connecting";
      this.tunnelEstablished = false;
      this.lastError = null;
      this.emitIndicator();

      if (!this.wasmLoaded) {
        await this.startNode();
      } else {
        if (!this.vpnParams) {
          this.vpnParams = await this.wasm.getVpnParams();
        }
        if (this.vpnParams && this.ipnState === "Running") {
          await this.applyVpnParametersAndNotify();
        } else if (this.ipnState === "NeedsLogin") {
          if (this.browseToURL) {
            await this.openAuthURLOnce(this.browseToURL);
          } else {
            await this.wasm.login();
          }
        }
      }
      return;
    }

    if (message === "disconnected" || message === "error") {
      this.tunnelEstablished = false;
      this.activePlatformConfigId = null;
      this.vpnState = message === "error" ? "error" : "disconnected";
      this.lastError = error || (message === "error" ? "ChromeOS VPN error" : null);
      if (this.wasmLoaded) {
        await this.wasm.setTunnelActive(false).catch(() => {});
      }
      this.emitIndicator();
      return;
    }

    if (message === "linkDown") {
      this.addLog("Underlying ChromeOS network link went down.");
    } else if (message === "linkUp" || message === "linkChanged" || message === "resume") {
      this.addLog(`Network transition (${message}); keeping WASM tunnel active.`);
      if (this.vpnState === "connecting" && this.vpnParams && this.ipnState === "Running") {
        await this.applyVpnParametersAndNotify();
      }
    }
  }

  async handleConfigCreated(id: string, name: string): Promise<void> {
    this.vpnConfigId = id || name;
    await this.store.saveVpnConfigId(this.vpnConfigId);
    if (this.vpnState === "unconfigured") {
      this.vpnState = "disconnected";
    }
    this.addLog(`ChromeOS reported VPN profile "${name}" (id=${this.vpnConfigId}).`);
  }

  async handleConfigRemoved(id: string): Promise<void> {
    if (this.vpnConfigId === id) {
      this.vpnConfigId = null;
      this.activePlatformConfigId = null;
      this.tunnelEstablished = false;
      this.vpnState = this.vpn.isSupported() ? "unconfigured" : "unsupported";
      await this.store.saveVpnConfigId(null);
      this.addLog(`ChromeOS VPN profile removed (${id}).`);
    }
  }

  handleOsPacket(data: ArrayBuffer): void {
    if (!this.wasmLoaded) {
      return;
    }
    this.wasm.sendPacketToWasm(new Uint8Array(data));
  }

  // --- WASM offscreen callbacks ---

  handleWasmReady(): void {
    this.wasmLoaded = true;
    this.addLog("Tailscale WASM runtime ready.");
    this.emitIndicator();
  }

  async handleWasmState(state: IPNState): Promise<void> {
    this.ipnState = state;
    this.addLog(`Tailscale IPN state -> ${state}`);
    this.emitIndicator();

    if (state === "NeedsLogin" && this.vpnState === "connecting" && !this.browseToURL) {
      await this.wasm.login();
      return;
    }

    if (state === "Running") {
      this.browseToURL = null;
      this.lastOpenedAuthURL = null;
      // Clear any one-time/pre-auth key from local storage once authenticated;
      // persistent node keys in ts_wasm_ipn_state_v1 handle future reconnects.
      if (this.settings.authKey) {
        this.settings = { ...this.settings, authKey: "" };
        await this.store.saveSettings(this.settings);
        this.addLog("Cleared pre-auth key after successful node authentication.");
      }
      if (this.vpnState === "connecting") {
        if (!this.vpnParams) {
          this.vpnParams = await this.wasm.getVpnParams();
        }
        if (this.vpnParams) {
          await this.applyVpnParametersAndNotify();
        }
      }
    }
  }

  handleWasmNetMap(json: string): void {
    try {
      this.netMap = JSON.parse(json) as NetMapSnapshot;
    } catch (err) {
      this.addLog(`Failed to parse netmap JSON: ${String(err)}`);
    }
  }

  async handleWasmBrowseToURL(url: string): Promise<void> {
    let safeUrl: string;
    try {
      safeUrl = validateAuthBrowseUrl(url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.addLog(`Rejected unsafe auth URL: ${msg}`);
      return;
    }
    this.browseToURL = safeUrl;
    const origin = new URL(safeUrl).origin;
    this.addLog(`Authentication required at ${origin} (token redacted).`);
    // Automatically open the login tab if ChromeOS is actively waiting to connect.
    if (this.vpnState === "connecting") {
      await this.openAuthURLOnce(safeUrl);
    }
  }

  async handleWasmVpnParams(json: string): Promise<void> {
    try {
      this.vpnParams = JSON.parse(json) as ChromeOSVpnParameters;
      this.addLog(
        `VPN params ready: addr=${this.vpnParams.address} routes=[${this.vpnParams.inclusionList.join(
          ", "
        )}] dns=[${this.vpnParams.dnsServers.join(", ")}]`
      );
      if (
        this.vpn.isSupported() &&
        (this.vpnState === "connecting" || this.vpnState === "connected")
      ) {
        await this.applyVpnParametersAndNotify();
      }
    } catch (err) {
      this.addLog(`Failed to parse VPN params JSON: ${String(err)}`);
    }
  }

  async handleWasmOutboundPacket(packet: Uint8Array): Promise<void> {
    if (!this.tunnelEstablished || !this.vpn.isSupported()) {
      return;
    }
    const buf =
      packet.byteOffset === 0 && packet.byteLength === packet.buffer.byteLength
        ? (packet.buffer as ArrayBuffer)
        : (packet.buffer.slice(
            packet.byteOffset,
            packet.byteOffset + packet.byteLength
          ) as ArrayBuffer);
    try {
      await this.vpn.sendPacket(buf);
    } catch (err) {
      this.addLog(`vpnProvider.sendPacket failed: ${String(err)}`);
    }
  }

  async handleWasmPersistState(key: string, value: string): Promise<void> {
    await this.store.saveIpnStateEntry(key, value);
  }

  handleWasmError(error: string): void {
    this.lastError = error;
    this.addLog(`WASM error: ${error}`);
    if (this.vpnState === "connecting" && this.vpn.isSupported()) {
      this.vpnState = "error";
      void this.vpn.notifyConnectionStateChanged("failure").catch(() => {});
    }
    this.emitIndicator();
  }

  addLog(line: string): void {
    const ts = new Date().toISOString().slice(11, 19);
    this.logs.push(`[${ts}] ${line}`);
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
  }

  async getStatus(): Promise<StatusSnapshot> {
    if (this.wasmLoaded) {
      try {
        const latest = await this.wasm.getStats();
        if (latest) {
          this.stats = latest;
        }
      } catch {
        // Keep last known stats if offscreen document is restarting.
      }
    }

    return {
      isChromeOS: this.vpn.isSupported(),
      vpnConfigId: this.vpnConfigId,
      vpnConfigName: this.settings.vpnConfigName,
      vpnState: this.vpnState,
      ipnState: this.ipnState,
      wasmLoaded: this.wasmLoaded,
      browseToURL: this.browseToURL,
      netMap: this.netMap,
      vpnParams: this.vpnParams,
      stats: { ...this.stats },
      lastError: this.lastError,
      logs: [...this.logs],
      hasAuthKey: Boolean(this.settings.authKey),
      // Never echo raw pre-auth keys back to the popup UI.
      settings: { ...this.settings, authKey: "" },
    };
  }

  private async openAuthURLOnce(url: string): Promise<void> {
    const safeUrl = validateAuthBrowseUrl(url);
    if (this.lastOpenedAuthURL === safeUrl) {
      return;
    }
    this.lastOpenedAuthURL = safeUrl;
    await this.store.openTab(safeUrl);
  }

  private async applyVpnParametersAndNotify(): Promise<void> {
    if (!this.vpnParams || !this.vpn.isSupported() || this.applyingParams) {
      return;
    }
    this.applyingParams = true;
    try {
      await this.vpn.setParameters(this.vpnParams);
      if (!this.tunnelEstablished) {
        await this.vpn.notifyConnectionStateChanged("connected");
        this.tunnelEstablished = true;
      }
      await this.wasm.setTunnelActive(true);
      this.vpnState = "connected";
      this.lastError = null;
      this.emitIndicator();
      this.addLog(
        `ChromeOS VPN tunnel connected (${this.vpnParams.address}).`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = `Failed to configure ChromeOS VPN: ${msg}`;
      this.vpnState = "error";
      this.tunnelEstablished = false;
      this.emitIndicator();
      this.addLog(this.lastError);
      try {
        await this.vpn.notifyConnectionStateChanged("failure");
      } catch {
        // Ignore secondary failure notification error.
      }
    } finally {
      this.applyingParams = false;
    }
  }
}
