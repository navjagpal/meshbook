import type { ExtensionSettings } from "./types.ts";

export const SETTINGS_STORAGE_KEY = "ts_wasm_settings_v1";
export const IPN_STATE_STORAGE_KEY = "ts_wasm_ipn_state_v1";
export const VPN_CONFIG_ID_KEY = "ts_wasm_vpn_config_id_v1";

export const DEFAULT_CONTROL_URL = "https://controlplane.tailscale.com";
export const DEFAULT_DOH_URL = "https://1.1.1.1/dns-query";
export const FALLBACK_DOH_URL = "https://8.8.8.8/dns-query";

export const DEFAULT_SETTINGS: ExtensionSettings = {
  controlURL: DEFAULT_CONTROL_URL,
  hostname: "",
  authKey: "",
  ephemeral: false,
  enableMagicDNS: true,
  acceptSubnetRoutes: true,
  dohURL: DEFAULT_DOH_URL,
  vpnConfigName: "MeshBook",
};

export function sanitizeHostname(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

export function validateHttpsUrl(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:") {
    throw new Error(`Only https:// URLs are allowed (got ${parsed.protocol})`);
  }
  if (!parsed.hostname) {
    throw new Error("URL must include a hostname");
  }
  return parsed.toString().replace(/\/$/, "");
}

/**
 * Validates interactive authentication URLs returned by the coordination server.
 * Only https:// URLs with a valid hostname are permitted to open in a browser tab.
 */
export function validateAuthBrowseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new Error(
      `Blocked non-HTTPS authentication URL (${parsed.protocol})`
    );
  }
  return parsed.toString();
}

const SAFE_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;

/**
 * Builds a validated http:// or https:// URL for a tailnet peer, preventing
 * authority/path injection from untrusted peer names on shared tailnets.
 */
export function buildSafePeerUrl(
  scheme: string,
  host: string,
  portRaw: string
): string {
  if (scheme !== "http" && scheme !== "https") {
    throw new Error(`Unsupported scheme: ${scheme}`);
  }
  const cleanHost = host.trim().replace(/\.$/, "");
  if (!SAFE_HOST_RE.test(cleanHost) || cleanHost.includes("..")) {
    throw new Error(`Unsafe peer hostname: ${host}`);
  }
  const cleanPort = portRaw.trim();
  let portPart = "";
  if (cleanPort !== "") {
    if (!/^\d{1,5}$/.test(cleanPort)) {
      throw new Error(`Invalid port: ${portRaw}`);
    }
    const portNum = Number(cleanPort);
    if (portNum < 1 || portNum > 65535) {
      throw new Error(`Port out of range (1-65535): ${portNum}`);
    }
    portPart = `:${portNum}`;
  }
  return `${scheme}://${cleanHost}${portPart}/`;
}

export function normalizeSettings(
  input: Partial<ExtensionSettings> | Record<string, unknown> | undefined
): ExtensionSettings {
  const src = (input ?? {}) as Partial<ExtensionSettings>;
  const controlURL = validateHttpsUrl(
    typeof src.controlURL === "string" ? src.controlURL : "",
    DEFAULT_CONTROL_URL
  );
  const dohURL = validateHttpsUrl(
    typeof src.dohURL === "string" ? src.dohURL : "",
    DEFAULT_DOH_URL
  );
  const hostname =
    typeof src.hostname === "string" ? sanitizeHostname(src.hostname) : "";
  const authKey = typeof src.authKey === "string" ? src.authKey.trim() : "";
  const vpnConfigName =
    typeof src.vpnConfigName === "string" && src.vpnConfigName.trim()
      ? src.vpnConfigName.trim().slice(0, 48)
      : DEFAULT_SETTINGS.vpnConfigName;

  return {
    controlURL,
    hostname,
    authKey,
    ephemeral: Boolean(src.ephemeral ?? DEFAULT_SETTINGS.ephemeral),
    enableMagicDNS: Boolean(
      src.enableMagicDNS ?? DEFAULT_SETTINGS.enableMagicDNS
    ),
    acceptSubnetRoutes: Boolean(
      src.acceptSubnetRoutes ?? DEFAULT_SETTINGS.acceptSubnetRoutes
    ),
    dohURL,
    vpnConfigName,
  };
}

export function buildDoHList(primary: string): string[] {
  const urls = [primary];
  if (!urls.includes(DEFAULT_DOH_URL)) {
    urls.push(DEFAULT_DOH_URL);
  }
  if (!urls.includes(FALLBACK_DOH_URL)) {
    urls.push(FALLBACK_DOH_URL);
  }
  return urls;
}

function isDefaultPermittedHost(parsed: URL): boolean {
  if (parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return (
    host === "1.1.1.1" ||
    host === "8.8.8.8" ||
    host === "tailscale.com" ||
    host.endsWith(".tailscale.com")
  );
}

/**
 * Returns deduplicated Chrome host match patterns (without ports) required via
 * optional_host_permissions for custom Headscale control URLs or custom DoH servers.
 */
export function requiredOptionalOrigins(
  settings: Pick<ExtensionSettings, "controlURL" | "dohURL">
): string[] {
  const origins: string[] = [];
  for (const raw of [settings.controlURL, settings.dohURL]) {
    if (!raw) continue;
    const parsed = new URL(raw);
    if (isDefaultPermittedHost(parsed)) {
      continue;
    }
    // Chrome match patterns forbid port numbers in origins.
    const pattern = `${parsed.protocol}//${parsed.hostname}/*`;
    if (!origins.includes(pattern)) {
      origins.push(pattern);
    }
  }
  return origins;
}
