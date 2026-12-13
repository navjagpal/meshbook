// Message protocol constants for Service Worker <-> Offscreen <-> Popup.

export const PACKET_CHANNEL_NAME = "ts-wasm-vpn-packets-v1";
export const KEEPALIVE_PORT_NAME = "ts-wasm-keepalive";

export type PacketChannelMessage =
  | { dir: "os-to-wasm"; packet: Uint8Array }
  | { dir: "wasm-to-os"; packet: Uint8Array };

// Runtime messages from Popup -> Service Worker
export type PopupToSwMessage =
  | { target: "sw"; type: "get-status" }
  | { target: "sw"; type: "start-node" }
  | { target: "sw"; type: "stop-node" }
  | { target: "sw"; type: "login" }
  | { target: "sw"; type: "logout" }
  | { target: "sw"; type: "create-vpn-profile" }
  | { target: "sw"; type: "save-settings"; settings: Record<string, unknown> }
  | { target: "sw"; type: "clear-state" }
  | { target: "sw"; type: "diag-dns"; host: string }
  | { target: "sw"; type: "diag-fetch"; url: string };

// Runtime messages from Service Worker -> Offscreen
export type SwToOffscreenMessage =
  | {
      target: "offscreen";
      type: "wasm-start";
      config: {
        controlURL: string;
        hostname: string;
        authKey: string;
        ephemeral: boolean;
        enableMagicDNS: boolean;
        acceptSubnetRoutes: boolean;
        dohURLs: string[];
      };
      persistedState: Record<string, string>;
    }
  | { target: "offscreen"; type: "wasm-login" }
  | { target: "offscreen"; type: "wasm-logout" }
  | { target: "offscreen"; type: "wasm-stop" }
  | { target: "offscreen"; type: "wasm-set-tunnel-active"; active: boolean }
  | { target: "offscreen"; type: "wasm-get-vpn-params" }
  | { target: "offscreen"; type: "wasm-stats" }
  | { target: "offscreen"; type: "wasm-diag-dns"; host: string }
  | { target: "offscreen"; type: "wasm-diag-fetch"; url: string };

// Runtime messages from Offscreen -> Service Worker
export type OffscreenToSwMessage =
  | { target: "sw"; type: "wasm-ready" }
  | { target: "sw"; type: "wasm-state"; state: string }
  | { target: "sw"; type: "wasm-netmap"; json: string }
  | { target: "sw"; type: "wasm-browse-url"; url: string }
  | { target: "sw"; type: "wasm-vpn-params"; json: string }
  | { target: "sw"; type: "wasm-log"; line: string }
  | { target: "sw"; type: "wasm-error"; error: string }
  | { target: "sw"; type: "wasm-persist-state"; key: string; value: string };
