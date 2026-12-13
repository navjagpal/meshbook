import {
  KEEPALIVE_PORT_NAME,
  PACKET_CHANNEL_NAME,
  type OffscreenToSwMessage,
  type PacketChannelMessage,
  type PopupToSwMessage,
  type SwToOffscreenMessage,
} from "../shared/protocol.ts";
import {
  IPN_STATE_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  VPN_CONFIG_ID_KEY,
  buildDoHList,
  normalizeSettings,
} from "../shared/settings.ts";
import type {
  ChromeOSVpnParameters,
  ExtensionSettings,
  IPNState,
  TunnelStats,
} from "../shared/types.ts";
import {
  VpnController,
  type ActionIndicator,
  type PersistenceAdapter,
  type VpnProviderAdapter,
  type WasmHostAdapter,
} from "./vpn-controller.ts";

const OFFSCREEN_URL = "offscreen.html";

const packetChannel = new BroadcastChannel(PACKET_CHANNEL_NAME);

async function ensureOffscreenDocument(): Promise<void> {
  const existing = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (existing.length > 0) {
    return;
  }
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: [chrome.offscreen.Reason.WORKERS],
    justification:
      "Host the persistent Tailscale Go WebAssembly runtime and DERP WebSocket transport while VPN is active.",
  });
}

async function sendToOffscreen<T = unknown>(
  msg: SwToOffscreenMessage
): Promise<T> {
  await ensureOffscreenDocument();
  return (await chrome.runtime.sendMessage(msg)) as T;
}

function chromeCallback<T>(
  label: string,
  invoke: (cb: (result: T) => void) => void,
  timeoutMs = 10_000
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    try {
      invoke((result: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message || `${label} failed`));
        } else {
          resolve(result);
        }
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

// @types/chrome has a historical typo (`dnsServer` instead of Chromium's real `dnsServers`
// from chrome.vpnProvider.Parameters) and callback-only signatures. Wrap via callbacks
// so both TypeScript and all ChromeOS versions work cleanly.
const vpnAdapter: VpnProviderAdapter = {
  isSupported(): boolean {
    return typeof chrome.vpnProvider !== "undefined";
  },
  createConfig(name: string): Promise<string> {
    return chromeCallback<string>("vpnProvider.createConfig", (cb) =>
      chrome.vpnProvider.createConfig(name, cb)
    );
  },
  destroyConfig(id: string): Promise<void> {
    return chromeCallback<void>("vpnProvider.destroyConfig", (cb) =>
      chrome.vpnProvider.destroyConfig(id, () => cb(undefined))
    );
  },
  setParameters(params: ChromeOSVpnParameters): Promise<void> {
    return chromeCallback<void>("vpnProvider.setParameters", (cb) =>
      chrome.vpnProvider.setParameters(
        params as unknown as chrome.vpnProvider.VpnSessionParameters,
        () => cb(undefined)
      )
    );
  },
  notifyConnectionStateChanged(
    state: "connected" | "failure"
  ): Promise<void> {
    return chromeCallback<void>(
      "vpnProvider.notifyConnectionStateChanged",
      (cb) =>
        chrome.vpnProvider.notifyConnectionStateChanged(state, () =>
          cb(undefined)
        )
    );
  },
  sendPacket(data: ArrayBuffer): Promise<void> {
    return chromeCallback<void>("vpnProvider.sendPacket", (cb) =>
      chrome.vpnProvider.sendPacket(data, () => cb(undefined))
    );
  },
};

const wasmAdapter: WasmHostAdapter = {
  async startNode(
    settings: ExtensionSettings,
    persistedState: Record<string, string>
  ): Promise<void> {
    await sendToOffscreen({
      target: "offscreen",
      type: "wasm-start",
      config: {
        controlURL: settings.controlURL,
        hostname: settings.hostname,
        authKey: settings.authKey,
        ephemeral: settings.ephemeral,
        enableMagicDNS: settings.enableMagicDNS,
        acceptSubnetRoutes: settings.acceptSubnetRoutes,
        dohURLs: buildDoHList(settings.dohURL),
      },
      persistedState,
    });
  },
  async stopNode(): Promise<void> {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (existing.length > 0) {
      try {
        await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "wasm-stop",
        } satisfies SwToOffscreenMessage);
      } catch {
        // Ignore if offscreen already closed.
      }
      await chrome.offscreen.closeDocument();
    }
  },
  async login(): Promise<void> {
    await sendToOffscreen({ target: "offscreen", type: "wasm-login" });
  },
  async logout(): Promise<void> {
    await sendToOffscreen({ target: "offscreen", type: "wasm-logout" });
  },
  async setTunnelActive(active: boolean): Promise<void> {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (existing.length === 0) return;
    await sendToOffscreen({
      target: "offscreen",
      type: "wasm-set-tunnel-active",
      active,
    });
  },
  async getVpnParams(): Promise<ChromeOSVpnParameters | null> {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (existing.length === 0) return null;
    const json = await sendToOffscreen<string>({
      target: "offscreen",
      type: "wasm-get-vpn-params",
    });
    if (!json || typeof json !== "string") return null;
    return JSON.parse(json) as ChromeOSVpnParameters;
  },
  sendPacketToWasm(packet: Uint8Array): void {
    packetChannel.postMessage({
      dir: "os-to-wasm",
      packet,
    } satisfies PacketChannelMessage);
  },
  async getStats(): Promise<TunnelStats | null> {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (existing.length === 0) {
      return null;
    }
    return await sendToOffscreen<TunnelStats | null>({
      target: "offscreen",
      type: "wasm-stats",
    });
  },
};

// Serialize IPN state writes so concurrent WriteState() calls from Go WASM
// during login never clobber each other via overlapping get/set calls.
let ipnStateCache: Record<string, string> | null = null;
let ipnStateWriteChain: Promise<void> = Promise.resolve();

const persistenceAdapter: PersistenceAdapter = {
  async loadSettings(): Promise<ExtensionSettings> {
    const res = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    return normalizeSettings(
      res[SETTINGS_STORAGE_KEY] as Partial<ExtensionSettings> | undefined
    );
  },
  async saveSettings(settings: ExtensionSettings): Promise<void> {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: settings });
  },
  async loadIpnState(): Promise<Record<string, string>> {
    await ipnStateWriteChain;
    if (!ipnStateCache) {
      const res = await chrome.storage.local.get(IPN_STATE_STORAGE_KEY);
      const val = res[IPN_STATE_STORAGE_KEY];
      ipnStateCache =
        val && typeof val === "object"
          ? { ...(val as Record<string, string>) }
          : {};
    }
    return { ...ipnStateCache };
  },
  async saveIpnStateEntry(key: string, value: string): Promise<void> {
    ipnStateWriteChain = ipnStateWriteChain.then(async () => {
      if (!ipnStateCache) {
        const res = await chrome.storage.local.get(IPN_STATE_STORAGE_KEY);
        const val = res[IPN_STATE_STORAGE_KEY];
        ipnStateCache =
          val && typeof val === "object"
            ? { ...(val as Record<string, string>) }
            : {};
      }
      ipnStateCache[key] = value;
      await chrome.storage.local.set({
        [IPN_STATE_STORAGE_KEY]: { ...ipnStateCache },
      });
    });
    await ipnStateWriteChain;
  },
  async clearIpnState(): Promise<void> {
    ipnStateWriteChain = ipnStateWriteChain.then(async () => {
      ipnStateCache = {};
      await chrome.storage.local.remove(IPN_STATE_STORAGE_KEY);
    });
    await ipnStateWriteChain;
  },
  async loadVpnConfigId(): Promise<string | null> {
    const res = await chrome.storage.local.get(VPN_CONFIG_ID_KEY);
    return typeof res[VPN_CONFIG_ID_KEY] === "string"
      ? (res[VPN_CONFIG_ID_KEY] as string)
      : null;
  },
  async saveVpnConfigId(id: string | null): Promise<void> {
    if (id === null) {
      await chrome.storage.local.remove(VPN_CONFIG_ID_KEY);
    } else {
      await chrome.storage.local.set({ [VPN_CONFIG_ID_KEY]: id });
    }
  },
  async openTab(url: string): Promise<void> {
    await chrome.tabs.create({ url });
  },
};

function applyActionIndicator(ind: ActionIndicator): void {
  const iconPaths =
    ind.variant === "ready"
      ? { 16: "icons/icon16.png", 48: "icons/icon48.png" }
      : {
          16: `icons/icon-${ind.variant}-16.png`,
          48: `icons/icon-${ind.variant}-48.png`,
        };
  void chrome.action.setIcon({ path: iconPaths }).catch(() => {});
  void chrome.action.setBadgeText({ text: ind.badgeText }).catch(() => {});
  void chrome.action
    .setBadgeBackgroundColor({ color: ind.badgeColor })
    .catch(() => {});
  void chrome.action.setTitle({ title: ind.title }).catch(() => {});
}

const controller = new VpnController(
  vpnAdapter,
  wasmAdapter,
  persistenceAdapter,
  applyActionIndicator
);
const initPromise = controller.init();

// Zero-JSON structured-clone packet return path: Offscreen WASM -> Service Worker -> ChromeOS VPN.
packetChannel.onmessage = (ev: MessageEvent<PacketChannelMessage>) => {
  const msg = ev.data;
  if (msg && msg.dir === "wasm-to-os" && msg.packet instanceof Uint8Array) {
    void controller.handleWasmOutboundPacket(msg.packet);
  }
};

// Keepalive port opened by offscreen document while the VPN is active so the
// MV3 service worker stays warm for chrome.vpnProvider.onPacketReceived.
chrome.runtime.onConnect.addListener((port) => {
  if (
    port.sender?.id !== chrome.runtime.id ||
    port.name !== KEEPALIVE_PORT_NAME
  ) {
    port.disconnect();
    return;
  }
  port.onMessage.addListener(() => {
    // Heartbeat received; resets MV3 idle timer.
  });
});

// Register ChromeOS vpnProvider listeners synchronously at top-level (MV3 requirement).
if (typeof chrome.vpnProvider !== "undefined") {
  chrome.vpnProvider.onPlatformMessage.addListener((id, message, error) => {
    void initPromise.then(() =>
      controller.handlePlatformMessage(id, message, error)
    );
  });

  chrome.vpnProvider.onPacketReceived.addListener((data) => {
    controller.handleOsPacket(data);
  });

  chrome.vpnProvider.onConfigCreated.addListener((id, name) => {
    void initPromise.then(() => controller.handleConfigCreated(id, name));
  });

  chrome.vpnProvider.onConfigRemoved.addListener((id) => {
    void initPromise.then(() => controller.handleConfigRemoved(id));
  });

  chrome.vpnProvider.onUIEvent.addListener((event) => {
    if (event === "showAddDialog") {
      void initPromise.then(async () => {
        try {
          await controller.createVpnProfile();
        } catch (err) {
          controller.addLog(`onUIEvent(showAddDialog) createConfig failed: ${String(err)}`);
        }
        await chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") });
      });
    } else if (event === "showConfigureDialog") {
      void chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") });
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void initPromise.then(async () => {
    if (vpnAdapter.isSupported()) {
      const existingId = await persistenceAdapter.loadVpnConfigId();
      if (!existingId) {
        try {
          await controller.createVpnProfile();
        } catch (err) {
          controller.addLog(`Auto-create VPN profile skipped: ${String(err)}`);
        }
      }
    }
  });
});

chrome.runtime.onMessage.addListener(
  (
    rawMsg: PopupToSwMessage | OffscreenToSwMessage,
    sender,
    sendResponse
  ): boolean => {
    if (
      sender.id !== chrome.runtime.id ||
      !rawMsg ||
      rawMsg.target !== "sw"
    ) {
      return false;
    }

    void initPromise
      .then(async () => {
        switch (rawMsg.type) {
          case "get-status":
            return await controller.getStatus();
          case "start-node":
            await controller.startNode();
            return await controller.getStatus();
          case "stop-node":
            await controller.stopNode();
            return await controller.getStatus();
          case "login":
            await controller.triggerLogin();
            return await controller.getStatus();
          case "logout":
            await controller.triggerLogout();
            return await controller.getStatus();
          case "create-vpn-profile":
            await controller.createVpnProfile();
            return await controller.getStatus();
          case "save-settings":
            await controller.saveSettings(rawMsg.settings);
            return await controller.getStatus();
          case "clear-state":
            await controller.clearPersistedState();
            return await controller.getStatus();
          case "diag-dns":
            return await sendToOffscreen({
              target: "offscreen",
              type: "wasm-diag-dns",
              host: rawMsg.host,
            });
          case "diag-fetch":
            return await sendToOffscreen({
              target: "offscreen",
              type: "wasm-diag-fetch",
              url: rawMsg.url,
            });

          // Offscreen -> SW notifications
          case "wasm-ready":
            controller.handleWasmReady();
            return { ok: true };
          case "wasm-state":
            await controller.handleWasmState(rawMsg.state as IPNState);
            return { ok: true };
          case "wasm-netmap":
            controller.handleWasmNetMap(rawMsg.json);
            return { ok: true };
          case "wasm-browse-url":
            await controller.handleWasmBrowseToURL(rawMsg.url);
            return { ok: true };
          case "wasm-vpn-params":
            await controller.handleWasmVpnParams(rawMsg.json);
            return { ok: true };
          case "wasm-log":
            controller.addLog(rawMsg.line);
            return { ok: true };
          case "wasm-error":
            controller.handleWasmError(rawMsg.error);
            return { ok: true };
          case "wasm-persist-state":
            await controller.handleWasmPersistState(rawMsg.key, rawMsg.value);
            return { ok: true };
        }
      })
      .then((res) => sendResponse({ ok: true, data: res }))
      .catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      );

    return true;
  }
);
