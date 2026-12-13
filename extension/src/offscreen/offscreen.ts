import {
  KEEPALIVE_PORT_NAME,
  PACKET_CHANNEL_NAME,
  type OffscreenToSwMessage,
  type PacketChannelMessage,
  type SwToOffscreenMessage,
} from "../shared/protocol.ts";
import type { DnsTestResult, FetchTestResult, TunnelStats } from "../shared/types.ts";

interface GoWasmConstructor {
  new (): {
    importObject: WebAssembly.Imports;
    run(instance: WebAssembly.Instance): Promise<void>;
  };
}

interface TailscaleVpnHandle {
  run(callbacks: {
    notifyState(state: string): void;
    notifyNetMap(json: string): void;
    notifyBrowseToURL(url: string): void;
    notifyVPNParams(json: string): void;
    notifyLog(line: string): void;
    notifyPanicRecover(err: string): void;
  }): void;
  injectPacket(pkt: Uint8Array): boolean;
  login(): void;
  logout(): void;
  setWantRunning(want: boolean): void;
  setTunnelActive(active: boolean): void;
  getVPNParams(): string;
  getStats(): string;
  resolveDNS(host: string): Promise<string>;
  testFetch(url: string): Promise<string>;
}

declare global {
  // Provided by Go's wasm_exec.js loaded in offscreen.html
  // eslint-disable-next-line no-var
  var Go: GoWasmConstructor | undefined;
  // Registered by our Go WASM main()
  // eslint-disable-next-line no-var
  var createTailscaleVPN:
    | ((config: {
        controlURL: string;
        hostname: string;
        authKey: string;
        ephemeral: boolean;
        enableMagicDNS: boolean;
        acceptSubnetRoutes: boolean;
        dohURLs: string[];
        stateStorage: {
          getState(key: string): string;
          setState(key: string, val: string): void;
        };
        onPacketOut(pkt: Uint8Array): void;
      }) => TailscaleVpnHandle)
    | undefined;
}

const packetChannel = new BroadcastChannel(PACKET_CHANNEL_NAME);
let wasmBooted = false;
let vpnHandle: TailscaleVpnHandle | null = null;
const stateCache = new Map<string, string>();
let keepalivePort: chrome.runtime.Port | null = null;
let keepaliveTimer: number | null = null;

function notifySw(msg: OffscreenToSwMessage): void {
  void chrome.runtime.sendMessage(msg).catch(() => {
    // Service worker may momentarily restart; next message will wake it.
  });
}

function startKeepalive(): void {
  if (keepaliveTimer !== null) {
    return;
  }
  const connect = () => {
    try {
      keepalivePort = chrome.runtime.connect({ name: KEEPALIVE_PORT_NAME });
      keepalivePort.onDisconnect.addListener(() => {
        keepalivePort = null;
      });
    } catch {
      keepalivePort = null;
    }
  };
  connect();
  keepaliveTimer = window.setInterval(() => {
    if (!keepalivePort) {
      connect();
    }
    try {
      keepalivePort?.postMessage({ ping: Date.now() });
    } catch {
      keepalivePort = null;
    }
  }, 20_000);
}

function stopKeepalive(): void {
  if (keepaliveTimer !== null) {
    window.clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  if (keepalivePort) {
    try {
      keepalivePort.disconnect();
    } catch {
      // Ignore
    }
    keepalivePort = null;
  }
}

async function bootGoWasm(): Promise<void> {
  if (wasmBooted && typeof globalThis.createTailscaleVPN === "function") {
    return;
  }
  if (typeof globalThis.Go !== "function") {
    throw new Error("Go wasm_exec.js runtime failed to load.");
  }

  const go = new globalThis.Go();
  const wasmUrl = chrome.runtime.getURL("tailscale.wasm");
  const resp = await fetch(wasmUrl);
  if (!resp.ok) {
    throw new Error(`Failed to fetch tailscale.wasm (HTTP ${resp.status})`);
  }

  let result: WebAssembly.WebAssemblyInstantiatedSource;
  if (typeof WebAssembly.instantiateStreaming === "function") {
    try {
      result = await WebAssembly.instantiateStreaming(resp, go.importObject);
    } catch {
      const buf = await (await fetch(wasmUrl)).arrayBuffer();
      result = await WebAssembly.instantiate(buf, go.importObject);
    }
  } else {
    const buf = await resp.arrayBuffer();
    result = await WebAssembly.instantiate(buf, go.importObject);
  }

  // go.run() resolves only when Go's main() exits (which is never while alive).
  void go.run(result.instance).catch((err) => {
    notifySw({
      target: "sw",
      type: "wasm-error",
      error: `Go WASM runtime exited: ${String(err)}`,
    });
  });

  // Wait briefly for main() to register globalThis.createTailscaleVPN.
  for (let i = 0; i < 100; i++) {
    if (typeof globalThis.createTailscaleVPN === "function") {
      wasmBooted = true;
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for createTailscaleVPN export.");
}

// Receive OS IPv4 packets from the service worker and feed them into Go vpntun.
packetChannel.onmessage = (ev: MessageEvent<PacketChannelMessage>) => {
  const msg = ev.data;
  if (
    vpnHandle &&
    msg &&
    msg.dir === "os-to-wasm" &&
    msg.packet instanceof Uint8Array
  ) {
    vpnHandle.injectPacket(msg.packet);
  }
};

async function handleStart(
  msg: Extract<SwToOffscreenMessage, { type: "wasm-start" }>
): Promise<void> {
  await bootGoWasm();
  startKeepalive();

  stateCache.clear();
  for (const [k, v] of Object.entries(msg.persistedState)) {
    stateCache.set(k, v);
  }

  if (!vpnHandle) {
    vpnHandle = globalThis.createTailscaleVPN!({
      controlURL: msg.config.controlURL,
      hostname: msg.config.hostname,
      authKey: msg.config.authKey,
      ephemeral: msg.config.ephemeral,
      enableMagicDNS: msg.config.enableMagicDNS,
      acceptSubnetRoutes: msg.config.acceptSubnetRoutes,
      dohURLs: msg.config.dohURLs,
      stateStorage: {
        getState(key: string): string {
          return stateCache.get(key) ?? "";
        },
        setState(key: string, val: string): void {
          stateCache.set(key, val);
          notifySw({
            target: "sw",
            type: "wasm-persist-state",
            key,
            value: val,
          });
        },
      },
      onPacketOut(pkt: Uint8Array): void {
        packetChannel.postMessage({
          dir: "wasm-to-os",
          packet: pkt,
        } satisfies PacketChannelMessage);
      },
    });

    notifySw({ target: "sw", type: "wasm-ready" });

    vpnHandle.run({
      notifyState(state: string): void {
        notifySw({ target: "sw", type: "wasm-state", state });
      },
      notifyNetMap(json: string): void {
        notifySw({ target: "sw", type: "wasm-netmap", json });
      },
      notifyBrowseToURL(url: string): void {
        notifySw({ target: "sw", type: "wasm-browse-url", url });
      },
      notifyVPNParams(json: string): void {
        notifySw({ target: "sw", type: "wasm-vpn-params", json });
      },
      notifyLog(line: string): void {
        notifySw({ target: "sw", type: "wasm-log", line });
      },
      notifyPanicRecover(err: string): void {
        notifySw({
          target: "sw",
          type: "wasm-error",
          error: `WASM panic recovered: ${err}`,
        });
      },
    });
  } else {
    vpnHandle.setWantRunning(true);
    notifySw({ target: "sw", type: "wasm-ready" });
  }
}

chrome.runtime.onMessage.addListener(
  (msg: SwToOffscreenMessage, sender, sendResponse): boolean => {
    if (
      sender.id !== chrome.runtime.id ||
      !msg ||
      msg.target !== "offscreen"
    ) {
      return false;
    }

    void (async () => {
      switch (msg.type) {
        case "wasm-start":
          await handleStart(msg);
          return { ok: true };
        case "wasm-login":
          vpnHandle?.login();
          return { ok: true };
        case "wasm-logout":
          vpnHandle?.logout();
          return { ok: true };
        case "wasm-stop":
          vpnHandle?.setTunnelActive(false);
          vpnHandle?.setWantRunning(false);
          stopKeepalive();
          vpnHandle = null;
          return { ok: true };
        case "wasm-set-tunnel-active":
          vpnHandle?.setTunnelActive(msg.active);
          return { ok: true };
        case "wasm-get-vpn-params":
          return vpnHandle ? vpnHandle.getVPNParams() : "";
        case "wasm-stats": {
          if (!vpnHandle) return null;
          return JSON.parse(vpnHandle.getStats()) as TunnelStats;
        }
        case "wasm-diag-dns": {
          if (!vpnHandle) {
            throw new Error("Start the Tailscale WASM node first.");
          }
          const json = await vpnHandle.resolveDNS(msg.host);
          return JSON.parse(json) as DnsTestResult;
        }
        case "wasm-diag-fetch": {
          if (!vpnHandle) {
            throw new Error("Start the Tailscale WASM node first.");
          }
          const json = await vpnHandle.testFetch(msg.url);
          return JSON.parse(json) as FetchTestResult;
        }
      }
    })()
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          error: err instanceof Error ? err.message : String(err),
        })
      );

    return true;
  }
);
