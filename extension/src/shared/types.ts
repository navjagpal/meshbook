// Shared types between the MV3 service worker, offscreen WASM host, and popup UI.

export type IPNState =
  | "Stopped"
  | "NoState"
  | "InUseOtherUser"
  | "NeedsLogin"
  | "NeedsMachineAuth"
  | "Starting"
  | "Running";

export type VpnTunnelState =
  | "unsupported" // Not ChromeOS (chrome.vpnProvider unavailable)
  | "unconfigured" // No ChromeOS VPN profile created yet
  | "disconnected" // Profile created, waiting for ChromeOS Connect
  | "connecting" // ChromeOS requested connect, waiting for IPN/params
  | "connected" // setParameters + notifyConnectionStateChanged("connected") succeeded
  | "error";

export interface NetMapNode {
  name: string;
  addresses: string[];
  machineKey: string;
  nodeKey: string;
}

export interface NetMapSelf extends NetMapNode {
  machineStatus: string;
}

export interface NetMapPeer extends NetMapNode {
  online?: boolean;
  os?: string;
  tailscaleSSHEnabled: boolean;
  primaryRoutes?: string[];
}

export interface NetMapSnapshot {
  domain: string;
  self: NetMapSelf;
  peers: NetMapPeer[];
  lockedOut: boolean;
}

export interface ChromeOSVpnParameters {
  address: string;
  mtu: string;
  inclusionList: string[];
  exclusionList: string[];
  dnsServers: string[];
  domainSearch?: string[];
  reconnect: string;
}

export interface TunnelStats {
  rxPackets: number;
  rxBytes: number;
  txPackets: number;
  txBytes: number;
  droppedRx: number;
  interceptedDns: number;
}

export interface ExtensionSettings {
  controlURL: string;
  hostname: string;
  authKey: string;
  ephemeral: boolean;
  enableMagicDNS: boolean;
  acceptSubnetRoutes: boolean;
  dohURL: string;
  vpnConfigName: string;
}

export interface StatusSnapshot {
  isChromeOS: boolean;
  vpnConfigId: string | null;
  vpnConfigName: string;
  vpnState: VpnTunnelState;
  ipnState: IPNState;
  wasmLoaded: boolean;
  browseToURL: string | null;
  netMap: NetMapSnapshot | null;
  vpnParams: ChromeOSVpnParameters | null;
  stats: TunnelStats;
  lastError: string | null;
  logs: string[];
  hasAuthKey: boolean;
  settings: ExtensionSettings;
}

export interface DnsTestResult {
  host: string;
  rcode: number;
  ips: string[] | null;
}

export interface FetchTestResult {
  status: number;
  statusText: string;
  preview: string;
}
