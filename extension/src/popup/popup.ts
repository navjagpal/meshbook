import type { PopupToSwMessage } from "../shared/protocol.ts";
import {
  buildSafePeerUrl,
  normalizeSettings,
  requiredOptionalOrigins,
} from "../shared/settings.ts";
import type {
  DnsTestResult,
  FetchTestResult,
  NetMapPeer,
  StatusSnapshot,
} from "../shared/types.ts";

interface SwResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

async function sendSw<T>(msg: PopupToSwMessage): Promise<T> {
  const res = (await chrome.runtime.sendMessage(msg)) as SwResponse<T>;
  if (!res || !res.ok) {
    throw new Error(res?.error ?? "Extension service worker did not respond.");
  }
  return res.data as T;
}

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
};

const statusDot = el<HTMLDivElement>("status-dot");
const statusSubtitle = el<HTMLDivElement>("status-subtitle");
const vpnPill = el<HTMLSpanElement>("vpn-pill");
const platformBanner = el<HTMLElement>("platform-banner");
const vpnActionBanner = el<HTMLElement>("vpn-action-banner");
const vpnActionText = el<HTMLDivElement>("vpn-action-text");
const btnOpenVpnSettings = el<HTMLButtonElement>("btn-open-vpn-settings");
const errorBanner = el<HTMLElement>("error-banner");
const selfName = el<HTMLDivElement>("self-name");
const copySelfIp = el<HTMLButtonElement>("copy-self-ip");
const btnStart = el<HTMLButtonElement>("btn-start");
const btnLogin = el<HTMLButtonElement>("btn-login");
const btnCreateProfile = el<HTMLButtonElement>("btn-create-profile");
const btnStop = el<HTMLButtonElement>("btn-stop");
const connectHint = el<HTMLParagraphElement>("connect-hint");

const peerCount = el<HTMLSpanElement>("peer-count");
const peerSearch = el<HTMLInputElement>("peer-search");
const peerList = el<HTMLDivElement>("peer-list");

const settingsForm = el<HTMLFormElement>("settings-form");
const setControlUrl = el<HTMLInputElement>("set-control-url");
const setHostname = el<HTMLInputElement>("set-hostname");
const setAuthKey = el<HTMLInputElement>("set-auth-key");
const setVpnName = el<HTMLInputElement>("set-vpn-name");
const setDohUrl = el<HTMLInputElement>("set-doh-url");
const setMagicDns = el<HTMLInputElement>("set-magic-dns");
const setSubnets = el<HTMLInputElement>("set-subnets");
const setEphemeral = el<HTMLInputElement>("set-ephemeral");
const settingsStatus = el<HTMLDivElement>("settings-status");
const btnReregisterVpn = el<HTMLButtonElement>("btn-reregister-vpn");
const btnLogout = el<HTMLButtonElement>("btn-logout");
const btnClearState = el<HTMLButtonElement>("btn-clear-state");

const statRx = el<HTMLDivElement>("stat-rx");
const statTx = el<HTMLDivElement>("stat-tx");
const statDns = el<HTMLDivElement>("stat-dns");
const statDrop = el<HTMLDivElement>("stat-drop");
const diagDnsHost = el<HTMLInputElement>("diag-dns-host");
const btnDiagDns = el<HTMLButtonElement>("btn-diag-dns");
const diagDnsOut = el<HTMLPreElement>("diag-dns-out");
const diagFetchUrl = el<HTMLInputElement>("diag-fetch-url");
const btnDiagFetch = el<HTMLButtonElement>("btn-diag-fetch");
const diagFetchOut = el<HTMLPreElement>("diag-fetch-out");
const diagParams = el<HTMLPreElement>("diag-params");
const diagLogs = el<HTMLPreElement>("diag-logs");

let latestStatus: StatusSnapshot | null = null;
let settingsHydrated = false;
let lastPeersSignature = "";
let expandedPeerKey: string | null = null;
const PEER_PORTS_KEY = "ts_wasm_peer_ports_v1";
const peerPorts: Record<string, { scheme: string; port: string }> = {};

void chrome.storage.local.get(PEER_PORTS_KEY).then((res) => {
  const saved = res[PEER_PORTS_KEY];
  if (saved && typeof saved === "object") {
    Object.assign(peerPorts, saved);
  }
});

function savePeerPort(peerKey: string, scheme: string, port: string): void {
  peerPorts[peerKey] = { scheme, port };
  void chrome.storage.local.set({ [PEER_PORTS_KEY]: peerPorts });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function firstIPv4(addrs: string[]): string | null {
  return addrs.find((a) => a.includes(".")) ?? addrs[0] ?? null;
}

function renderPeers(peers: NetMapPeer[], force = false): void {
  const q = peerSearch.value.trim().toLowerCase();
  const sig = `${q}|${expandedPeerKey ?? ""}|${JSON.stringify(
    peers.map((p) => [p.nodeKey, p.name, p.online, p.addresses[0]])
  )}`;
  if (!force && sig === lastPeersSignature) {
    return;
  }
  lastPeersSignature = sig;

  const filtered = peers.filter((p) => {
    if (!q) return true;
    const hay = `${p.name} ${p.addresses.join(" ")} ${p.os ?? ""}`.toLowerCase();
    return hay.includes(q);
  });

  peerCount.textContent = String(peers.length);

  if (filtered.length === 0) {
    peerList.innerHTML = `<div class="empty">${
      peers.length === 0
        ? "Start the WASM node and sign in to view your tailnet peers."
        : "No peers match your filter."
    }</div>`;
    return;
  }

  peerList.innerHTML = "";
  for (const peer of filtered) {
    const ip = firstIPv4(peer.addresses) ?? "";
    const shortName = peer.name.replace(/\.$/, "");
    const item = document.createElement("div");
    item.className = "peer-item";

    const top = document.createElement("div");
    top.className = "peer-top";

    const nameEl = document.createElement("div");
    nameEl.className = "peer-name";
    const dot = document.createElement("span");
    dot.className = `dot${peer.online ? " online" : ""}`;
    const label = document.createElement("span");
    label.textContent = shortName;
    nameEl.append(dot, label);

    const actions = document.createElement("div");
    actions.className = "peer-actions";

    if (shortName) {
      const copyHostBtn = document.createElement("button");
      copyHostBtn.className = "btn small";
      copyHostBtn.textContent = "Host";
      copyHostBtn.title = `Copy ${shortName}`;
      copyHostBtn.onclick = () => {
        void navigator.clipboard.writeText(shortName);
        copyHostBtn.textContent = "Copied";
        setTimeout(() => (copyHostBtn.textContent = "Host"), 1000);
      };
      actions.append(copyHostBtn);
    }

    if (ip) {
      const copyBtn = document.createElement("button");
      copyBtn.className = "btn small";
      copyBtn.textContent = "IP";
      copyBtn.title = `Copy ${ip}`;
      copyBtn.onclick = () => {
        void navigator.clipboard.writeText(ip);
        copyBtn.textContent = "Copied";
        setTimeout(() => (copyBtn.textContent = "IP"), 1000);
      };
      actions.append(copyBtn);

      const openBtn = document.createElement("button");
      openBtn.className = "btn small";
      openBtn.textContent = expandedPeerKey === peer.nodeKey ? "Close" : "Open";
      openBtn.title = "Open web URL with optional port";
      openBtn.onclick = () => {
        expandedPeerKey = expandedPeerKey === peer.nodeKey ? null : peer.nodeKey;
        renderPeers(latestStatus?.netMap?.peers ?? [], true);
      };
      actions.append(openBtn);
    }

    top.append(nameEl, actions);

    const meta = document.createElement("div");
    meta.className = "peer-meta";
    const ipSpan = document.createElement("span");
    ipSpan.className = "mono";
    ipSpan.textContent = ip || "no address";
    const osSpan = document.createElement("span");
    const routeTag =
      peer.primaryRoutes && peer.primaryRoutes.length > 0
        ? ` · ${peer.primaryRoutes.length} subnet(s)`
        : "";
    osSpan.textContent = `${peer.os || "node"}${routeTag}`;
    meta.append(ipSpan, osSpan);

    item.append(top, meta);

    if (expandedPeerKey === peer.nodeKey && ip) {
      const saved = peerPorts[peer.nodeKey] ?? { scheme: "http", port: "" };
      const openRow = document.createElement("div");
      openRow.className = "peer-open-row";

      const schemeSel = document.createElement("select");
      schemeSel.className = "input mono";
      for (const s of ["http", "https"]) {
        const opt = document.createElement("option");
        opt.value = s;
        opt.textContent = `${s}://`;
        if (saved.scheme === s) opt.selected = true;
        schemeSel.append(opt);
      }

      const portInput = document.createElement("input");
      portInput.type = "text";
      portInput.className = "input mono";
      portInput.placeholder = "Port (optional, e.g. 8080)";
      portInput.value = saved.port;

      const goBtn = document.createElement("button");
      goBtn.className = "btn small primary";
      goBtn.textContent = "Go";

      const launch = () => {
        const cleanPort = portInput.value.replace(/[^0-9]/g, "");
        const host =
          latestStatus?.settings.enableMagicDNS && shortName ? shortName : ip;
        try {
          const safeUrl = buildSafePeerUrl(schemeSel.value, host, cleanPort);
          savePeerPort(peer.nodeKey, schemeSel.value, cleanPort);
          void chrome.tabs.create({ url: safeUrl });
        } catch (err) {
          showError(err);
        }
      };

      goBtn.onclick = launch;
      portInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          launch();
        }
      });

      openRow.append(schemeSel, portInput, goBtn);
      item.append(openRow);
    }

    peerList.append(item);
  }
}

function render(st: StatusSnapshot): void {
  latestStatus = st;

  // Pill & dot state
  statusDot.className = "logo-dot";
  vpnPill.className = "pill";

  if (st.vpnState === "connected") {
    statusDot.classList.add("ok");
    vpnPill.classList.add("ok");
    vpnPill.textContent = "VPN Connected";
  } else if (st.vpnState === "connecting" || st.ipnState === "Starting") {
    statusDot.classList.add("warn");
    vpnPill.classList.add("warn");
    vpnPill.textContent = "Connecting...";
  } else if (st.ipnState === "NeedsLogin" || st.ipnState === "NeedsMachineAuth") {
    statusDot.classList.add("warn");
    vpnPill.classList.add("warn");
    vpnPill.textContent = st.ipnState === "NeedsLogin" ? "Needs Login" : "Needs Approval";
  } else if (st.ipnState === "Running") {
    if (st.isChromeOS) {
      statusDot.classList.add("warn");
      vpnPill.classList.add("warn");
      vpnPill.textContent = "VPN Off (Signed In)";
    } else {
      statusDot.classList.add("ok");
      vpnPill.classList.add("ok");
      vpnPill.textContent = "WASM Running";
    }
  } else if (st.vpnState === "error") {
    statusDot.classList.add("err");
    vpnPill.classList.add("err");
    vpnPill.textContent = "Error";
  } else {
    vpnPill.textContent = st.isChromeOS ? "Disconnected" : "Stopped";
  }

  statusSubtitle.textContent = st.netMap?.domain
    ? `Tailnet: ${st.netMap.domain}`
    : "ChromeOS VPN for Tailscale & Headscale";

  // Platform banner
  if (!st.isChromeOS) {
    platformBanner.classList.remove("hidden");
    platformBanner.textContent =
      "Desktop Chrome detected: chrome.vpnProvider is ChromeOS-only. You can still start the WASM node, sign in, inspect peers, and run Diagnostics here.";
  } else {
    platformBanner.classList.add("hidden");
  }

  // Prominent ChromeOS VPN-off action banner so users know browser routing requires OS VPN toggle
  if (
    st.isChromeOS &&
    st.vpnConfigId &&
    st.vpnState !== "connected" &&
    st.vpnState !== "connecting"
  ) {
    vpnActionBanner.classList.remove("hidden");
    vpnActionText.textContent =
      st.ipnState === "Running"
        ? `Signed in, but the ChromeOS VPN is OFF — browser tabs cannot reach your tailnet yet. Toggle "${st.vpnConfigName}" ON in ChromeOS Quick Settings → VPN (ChromeOS does not let extensions toggle VPNs directly).`
        : `ChromeOS VPN is OFF. Toggle "${st.vpnConfigName}" ON in ChromeOS Quick Settings → VPN to start and route browser traffic.`;
  } else {
    vpnActionBanner.classList.add("hidden");
  }

  // Error banner
  if (st.lastError) {
    errorBanner.classList.remove("hidden");
    errorBanner.textContent = st.lastError;
  } else {
    errorBanner.classList.add("hidden");
  }

  // Self device info
  const myIp = st.netMap ? firstIPv4(st.netMap.self.addresses) : null;
  if (st.netMap?.self.name) {
    selfName.textContent = st.netMap.self.name.replace(/\.$/, "");
  } else {
    selfName.textContent = st.wasmLoaded ? `State: ${st.ipnState}` : "Not started";
  }

  if (myIp) {
    copySelfIp.textContent = myIp;
    copySelfIp.classList.remove("hidden");
    copySelfIp.onclick = () => {
      void navigator.clipboard.writeText(myIp);
      copySelfIp.textContent = "Copied!";
      setTimeout(() => (copySelfIp.textContent = myIp), 1000);
    };
  } else {
    copySelfIp.classList.add("hidden");
  }

  // Action buttons
  btnStart.classList.toggle("hidden", st.wasmLoaded);
  btnStop.classList.toggle("hidden", !st.wasmLoaded);
  btnLogin.classList.toggle(
    "hidden",
    !(st.browseToURL || st.ipnState === "NeedsLogin")
  );
  btnCreateProfile.classList.toggle(
    "hidden",
    !(st.isChromeOS && !st.vpnConfigId)
  );
  btnReregisterVpn.classList.toggle(
    "hidden",
    !(st.isChromeOS && st.vpnState !== "connected")
  );

  // Connect hint
  if (st.isChromeOS) {
    if (!st.vpnConfigId) {
      connectHint.textContent =
        'Step 1: Click "Create ChromeOS VPN" to register the VPN entry in ChromeOS settings.';
    } else if (st.vpnState === "connected") {
      connectHint.textContent = `Routing 100.64.0.0/10 through ChromeOS VPN "${st.vpnConfigName}". Normal browser tabs can now reach your tailnet.`;
    } else if (st.ipnState === "Running") {
      connectHint.textContent = `WASM node is authenticated. Open ChromeOS Quick Settings → VPN → "${st.vpnConfigName}" to enable system routing.`;
    } else if (st.browseToURL || st.ipnState === "NeedsLogin") {
      connectHint.textContent =
        'Click "Sign in to Tailscale" to authenticate this Chromebook in a browser tab.';
    } else {
      connectHint.textContent = `Connect "${st.vpnConfigName}" in ChromeOS Quick Settings → VPN, or start the WASM node here to pre-authenticate.`;
    }
  } else {
    connectHint.textContent =
      "Install this unpacked extension on a Chromebook to route all Chrome tabs natively via chrome.vpnProvider.";
  }

  // Peers
  renderPeers(st.netMap?.peers ?? []);

  // Hydrate settings once
  if (!settingsHydrated) {
    setControlUrl.value = st.settings.controlURL;
    setHostname.value = st.settings.hostname;
    setAuthKey.value = "";
    setVpnName.value = st.settings.vpnConfigName;
    setDohUrl.value = st.settings.dohURL;
    setMagicDns.checked = st.settings.enableMagicDNS;
    setSubnets.checked = st.settings.acceptSubnetRoutes;
    setEphemeral.checked = st.settings.ephemeral;
    settingsHydrated = true;
  }
  setAuthKey.placeholder = st.hasAuthKey
    ? "Saved (auto-clears after sign-in)"
    : "tskey-auth-...";

  // Diagnostics
  statRx.textContent = `${st.stats.rxPackets} pkts / ${formatBytes(st.stats.rxBytes)}`;
  statTx.textContent = `${st.stats.txPackets} pkts / ${formatBytes(st.stats.txBytes)}`;
  statDns.textContent = `${st.stats.interceptedDns} queries`;
  statDrop.textContent = `${st.stats.droppedRx} pkts`;
  diagParams.textContent = st.vpnParams
    ? JSON.stringify(st.vpnParams, null, 2)
    : "Not configured yet";
  diagLogs.textContent = st.logs.slice(-60).join("\n") || "No logs yet.";
}

async function refresh(): Promise<void> {
  try {
    const st = await sendSw<StatusSnapshot>({ target: "sw", type: "get-status" });
    render(st);
  } catch (err) {
    errorBanner.classList.remove("hidden");
    errorBanner.textContent = err instanceof Error ? err.message : String(err);
  }
}

// Tab switching
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((tabBtn) => {
  tabBtn.addEventListener("click", () => {
    const target = tabBtn.dataset.tab;
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    tabBtn.classList.add("active");
    el(`panel-${target}`).classList.add("active");
  });
});

function showError(err: unknown): void {
  errorBanner.classList.remove("hidden");
  errorBanner.textContent = err instanceof Error ? err.message : String(err);
}

async function runAction(
  btn: HTMLButtonElement | null,
  msg: PopupToSwMessage
): Promise<void> {
  if (btn) btn.disabled = true;
  try {
    render(await sendSw<StatusSnapshot>(msg));
  } catch (err) {
    showError(err);
    await refresh();
  } finally {
    if (btn) btn.disabled = false;
  }
}

btnStart.addEventListener("click", () => {
  void runAction(btnStart, { target: "sw", type: "start-node" });
});

btnStop.addEventListener("click", () => {
  void runAction(btnStop, { target: "sw", type: "stop-node" });
});

btnLogin.addEventListener("click", () => {
  void runAction(btnLogin, { target: "sw", type: "login" });
});

btnCreateProfile.addEventListener("click", () => {
  void runAction(btnCreateProfile, {
    target: "sw",
    type: "create-vpn-profile",
  });
});

btnOpenVpnSettings.addEventListener("click", () => {
  void chrome.tabs
    .create({ url: "chrome://os-settings/internet" })
    .catch((err) => showError(err));
});

peerSearch.addEventListener("input", () => {
  renderPeers(latestStatus?.netMap?.peers ?? []);
});

settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  settingsStatus.textContent = "Saving...";
  try {
    const rawSettings = {
      controlURL: setControlUrl.value,
      hostname: setHostname.value,
      authKey: setAuthKey.value,
      vpnConfigName: setVpnName.value,
      dohURL: setDohUrl.value,
      enableMagicDNS: setMagicDns.checked,
      acceptSubnetRoutes: setSubnets.checked,
      ephemeral: setEphemeral.checked,
    };

    const normalized = normalizeSettings(rawSettings);
    const extraOrigins = requiredOptionalOrigins(normalized);
    let permWarning = "";
    if (extraOrigins.length > 0 && typeof chrome.permissions !== "undefined") {
      const alreadyGranted = await chrome.permissions.contains({
        origins: extraOrigins,
      });
      if (!alreadyGranted) {
        const granted = await chrome.permissions.request({
          origins: extraOrigins,
        });
        if (!granted) {
          permWarning = ` (Warning: host permission not granted for ${extraOrigins.join(
            ", "
          )} — Chrome will block connections until granted.)`;
        }
      }
    }

    const st = await sendSw<StatusSnapshot>({
      target: "sw",
      type: "save-settings",
      settings: rawSettings,
    });
    render(st);
    settingsStatus.textContent = `Saved. Restart the WASM node if it is already running to apply changes.${permWarning}`;
  } catch (err) {
    settingsStatus.textContent = `Error: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }
});

btnReregisterVpn.addEventListener("click", async () => {
  settingsStatus.textContent = "Registering ChromeOS VPN profile...";
  btnReregisterVpn.disabled = true;
  try {
    render(
      await sendSw<StatusSnapshot>({
        target: "sw",
        type: "create-vpn-profile",
      })
    );
    settingsStatus.textContent =
      "Registered in ChromeOS Settings → Network → VPN.";
  } catch (err) {
    showError(err);
    settingsStatus.textContent = `Error: ${
      err instanceof Error ? err.message : String(err)
    }`;
  } finally {
    btnReregisterVpn.disabled = false;
  }
});

btnLogout.addEventListener("click", () => {
  void runAction(btnLogout, { target: "sw", type: "logout" }).then(() => {
    settingsStatus.textContent = "Logged out.";
  });
});

btnClearState.addEventListener("click", () => {
  void runAction(btnClearState, { target: "sw", type: "clear-state" }).then(
    () => {
      settingsStatus.textContent = "Local keys and state cleared.";
    }
  );
});

btnDiagDns.addEventListener("click", async () => {
  const host = diagDnsHost.value.trim();
  if (!host) return;
  diagDnsOut.classList.remove("hidden");
  diagDnsOut.textContent = "Resolving...";
  try {
    const res = await sendSw<DnsTestResult | { error: string }>({
      target: "sw",
      type: "diag-dns",
      host,
    });
    diagDnsOut.textContent = JSON.stringify(res, null, 2);
  } catch (err) {
    diagDnsOut.textContent = String(err);
  }
});

btnDiagFetch.addEventListener("click", async () => {
  const url = diagFetchUrl.value.trim();
  if (!url) return;
  diagFetchOut.classList.remove("hidden");
  diagFetchOut.textContent = "Fetching over tailnet...";
  try {
    const res = await sendSw<FetchTestResult | { error: string }>({
      target: "sw",
      type: "diag-fetch",
      url,
    });
    diagFetchOut.textContent = JSON.stringify(res, null, 2);
  } catch (err) {
    diagFetchOut.textContent = String(err);
  }
});

void refresh();
if (!new URLSearchParams(window.location.search).has("snapshot")) {
  window.setInterval(() => void refresh(), 1500);
}
