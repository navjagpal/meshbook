# MeshBook

**Unofficial ChromeOS Manifest V3 VPN client for Tailscale & Headscale — powered by WebAssembly and `chrome.vpnProvider`, with no Android app and no Linux (Crostini) container required.**

🌐 **Website:** https://navjagpal.github.io/meshbook/
🧩 **Chrome Web Store:** [Install MeshBook on ChromeOS](https://chromewebstore.google.com/detail/ddnfmgoeippkpecaldnfhkpcdndnahmb)

> **Disclaimer:** MeshBook is an independent, unofficial open-source project. It is not affiliated with, maintained by, or endorsed by Tailscale Inc.

## Screenshots

| Peers & Port Launcher | Settings (Tailscale / Headscale) | Live Diagnostics |
| :---: | :---: | :---: |
| ![MeshBook Peers](docs/screenshots/peers.png) | ![MeshBook Settings](docs/screenshots/settings.png) | ![MeshBook Diagnostics](docs/screenshots/diagnostics.png) |

## Why MeshBook?

On Chromebooks without the Google Play Store (ChromeOS Flex, managed devices, or users who prefer not to enable ARC++/Android or Crostini Linux), there has been no native browser-extension way to reach a Tailscale or Headscale network.

Unlike desktop Chrome, **ChromeOS** exposes the OS-only [`chrome.vpnProvider`](https://developer.chrome.com/docs/extensions/reference/api/vpnProvider) API to Manifest V3 extensions. MeshBook compiles Tailscale's Go client + WireGuard to WebAssembly (`GOOS=js GOARCH=wasm`) and bridges raw IPv4 packets directly into ChromeOS's native network stack — so normal Chrome tabs, PWAs, and ChromeOS's built-in Terminal SSH reach your tailnet seamlessly.

## How it works

```
Chrome Tab / ChromeOS Terminal SSH
  │
  ▼
ChromeOS Network Stack (shill / patchpanel)
  ├─ DNS queries  ──► 100.100.100.100:53 (UDP/IPv4)
  ├─ Tailnet traffic ─► 100.64.0.0/10 (+ optional IPv4 subnet routes)
  ▼
chrome.vpnProvider (MV3 Service Worker)
  │  Zero-JSON structured-clone Uint8Array via BroadcastChannel
  ▼
MV3 Offscreen Document (Go WebAssembly: tailscale.wasm)
  ├─ 100.100.100.100:53 ─► MagicDNS (Tailscale dns.Manager)
  │                        └─ public domains ─► IP-literal DoH (https://1.1.1.1/dns-query)
  └─ Peer IPv4 packets  ─► Custom vpntun.Device ─► WireGuard (WASM)
                           ─► DERP over WebSocket (wss://) ─► Tailnet peers
```

1. **ChromeOS `chrome.vpnProvider` (MV3 Service Worker)** registers a native **MeshBook** VPN profile in ChromeOS Settings, sets IPv4 split-tunnel routes (`100.64.0.0/10` + optional IPv4 subnet routes) and DNS (`100.100.100.100`), and exchanges raw Layer-3 IPv4 packets with ChromeOS.
2. **Tailscale Go client in WebAssembly (`GOOS=js GOARCH=wasm`)** runs end-to-end WireGuard encryption, `ipnlocal`, and DERP-over-WebSocket (`wss://`) transport inside an MV3 Offscreen Document.
3. **Custom `vpntun.Device`** implements `wireguard-go`'s slab-based `tun.Device` interface directly over a zero-JSON `BroadcastChannel` (`Uint8Array` structured clone).
4. **MagicDNS + IP-literal DoH fallback (`100.100.100.100:53`)** answers tailnet MagicDNS names locally via Tailscale's `dns.Manager`, and forwards public internet lookups via browser `fetch()` DNS-over-HTTPS to `https://1.1.1.1/dns-query` / `https://8.8.8.8/dns-query` (IP literals avoid circular DNS deadlocks when ChromeOS routes system DNS to `100.100.100.100`).

## Installing on a Chromebook

> **ChromeOS primary-profile requirement:** Chromium's `VpnServiceFactory` restricts `chrome.vpnProvider` to the **primary (first signed-in) ChromeOS user profile** (non-incognito). Secondary multi-sign-in profiles and Guest sessions receive `"Invalid profile."` from ChromeOS.

### Option A: Chrome Web Store (Recommended)

1. Install **[MeshBook from the Chrome Web Store](https://chromewebstore.google.com/detail/ddnfmgoeippkpecaldnfhkpcdndnahmb)** on your Chromebook.
2. Click the **MeshBook** toolbar icon:
   * Click **Start WASM Node** and **Sign in to Tailscale** (or configure a Headscale Control URL / Pre-Auth Key in **Settings**).
   * Confirm the **MeshBook** profile is registered (created automatically on install, or via **Settings → Register ChromeOS VPN**).
3. Open **ChromeOS Quick Settings → VPN → MeshBook** (or click **Open ChromeOS VPN Settings** inside the popup) and toggle it **On**.
   * The toolbar icon turns **green (`ON`)** when ChromeOS VPN routing is active, and shows **`OFF`** if you're signed in while the OS VPN is still off.
4. Visit `http://<peer>.<your-tailnet>.ts.net:<port>` or `http://100.x.y.z:<port>` from any Chrome tab, or use the **Peers** tab's inline **Open** bar (remembers per-peer `http`/`https` + port).

### Option B: Manual install from GitHub Releases (unpacked)

1. Download the latest `meshbook-v*.zip` from **GitHub Releases** (or build from source below) and unzip it on your Chromebook.
   * **Updating later without re-logging in:** Extract newer builds over the **same** folder and click **Reload (↻)** in `chrome://extensions` so Chrome keeps the same extension ID and `chrome.storage.local` node keys.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the unzipped folder, then follow steps 2–4 above.

### SSH on ChromeOS (without Linux / Crostini)

Because `chrome.vpnProvider` operates at the ChromeOS OS network layer, ChromeOS's built-in **Terminal** app's native **SSH** tab works over MeshBook without enabling Linux:
1. Open the ChromeOS **Terminal** app → **SSH** → **+ Add SSH**.
2. Connect to `user@<peer>.<your-tailnet>.ts.net` (if you enable `sudo tailscale set --ssh` on your Linux peer, Tailscale SSH authenticates using your tailnet identity without needing SSH keys in ChromeOS).

## Permissions

MeshBook requests minimal permissions (no browsing history access, no default access to arbitrary websites):

* **API permissions:**
  * `vpnProvider` — ChromeOS-only API for registering the VPN profile and exchanging IPv4 tunnel packets.
  * `offscreen` — keeps the Go WebAssembly runtime and DERP WebSockets alive while connected.
  * `storage` — stores settings, Tailscale node keys, and remembered peer ports locally in `chrome.storage.local`.
* **Default `host_permissions`:**
  * `https://*.tailscale.com/*` — Tailscale control plane, DERP relays, and HTTP netcheck.
  * `https://1.1.1.1/*` & `https://8.8.8.8/*` — IP-literal DNS-over-HTTPS fallback for public domains.
* **`optional_host_permissions` (`https://*/*`):**
  * Requested on-demand only for the specific HTTPS origin you enter when configuring a custom Headscale control server or custom DoH URL in **Settings**.

See [PRIVACY.md](PRIVACY.md) and [SECURITY.md](SECURITY.md) for details.

## Known limitations & trade-offs

* **DERP-relayed transport only:** Browser extensions cannot open raw UDP sockets, so direct peer-to-peer UDP hole-punching is unavailable. Traffic remains end-to-end WireGuard-encrypted inside WASM and travels over DERP WebSocket relays (`wss://`). Latency is slightly higher and peak throughput is lower than native UDP — ideal for web apps, homelab dashboards, dev servers, APIs, and SSH, not multi-gigabit transfers.
* **IPv4 tunnel routing:** ChromeOS `chrome.vpnProvider` only supports IPv4 addresses and routes.
* **Split-tunnel focus (no automatic exit node):** `0.0.0.0/0` routes are skipped so DERP/control-plane WebSockets stay outside the VPN tunnel.
* **ChromeOS-only OS VPN:** On Windows/macOS/Linux Chrome, `chrome.vpnProvider` is unavailable; MeshBook automatically runs in **Desktop Diagnostics Mode** (login, peer list, MagicDNS/DoH test, and tailnet HTTP fetch).
* **WASM bundle size:** The self-hosted Go + Tailscale WebAssembly binary is ~33 MB uncompressed (~7.8 MB zipped).

## Build from source

Prerequisites:
* Node.js 22+
* Either **Go 1.27+** locally OR **Docker** (`npm run build:wasm` automatically falls back to Docker `golang:latest`).

```bash
npm install
npm run build        # Generates icons, compiles tailscale.wasm + wasm_exec.js, bundles dist/
npm test             # Runs extension unit tests (Node) + Go WASM package tests
npm run test:smoke   # Boots compiled tailscale.wasm in V8 and verifies packet injection
npm run zip          # Packages dist/ into build/meshbook-v<version>.zip (POSIX paths)
```

## Publishing to the Chrome Web Store

GitHub Releases are built automatically on every `v*` tag, and optional Chrome Web Store API auto-publishing is pre-wired in `.github/workflows/release.yml`. See [docs/PUBLISHING.md](docs/PUBLISHING.md) for the one-time CWS setup.

## License & third-party notices

Licensed under the [BSD-3-Clause License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for upstream Go dependencies (`tailscale.com`, `wireguard-go`, `gVisor`).
