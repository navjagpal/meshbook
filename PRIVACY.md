# Privacy Policy — MeshBook

MeshBook is a local-first, open-source ChromeOS VPN extension.

* **No analytics or telemetry:** MeshBook collects zero analytics, crash reports, usage metrics, or browsing history. Tailscale's `logtail` remote log uploader is intentionally not wired into MeshBook; diagnostic logs stay strictly in memory inside your browser.
* **Local-only key storage:** Tailscale/Headscale machine keys, node keys, settings, and remembered per-peer ports are stored exclusively in `chrome.storage.local` on your Chromebook and can be wiped at any time via **Settings → Reset Keys** or **Logout**.
* **Network connections:** MeshBook only connects to:
  1. Your configured coordination server and DERP relays (by default `*.tailscale.com`, or your custom Headscale URL if configured).
  2. Your configured DNS-over-HTTPS fallback server (by default `https://1.1.1.1/dns-query` and `https://8.8.8.8/dns-query`) to resolve public domain names while ChromeOS routes system DNS through `100.100.100.100`.
  3. Peers on your own tailnet over end-to-end encrypted WireGuard tunnels.
* **No third-party servers operated by MeshBook:** The MeshBook authors run no backend servers and never receive your credentials, keys, DNS queries, or traffic.
